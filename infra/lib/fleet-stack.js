import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cf from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iot from 'aws-cdk-lib/aws-iot';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cr from 'aws-cdk-lib/custom-resources';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const DESTROY = cdk.RemovalPolicy.DESTROY; // prototype only; use RETAIN for the table, lake and user pool in production

export class FleetStack extends cdk.Stack {
  constructor(scope, id, { adminEmail, ...props }) {
    super(scope, id, props);
    const { region, account } = this;

    // =====================  IDENTITY: Cognito  =====================
    const pool = new cognito.UserPool(this, 'Users', {
      selfSignUpEnabled: false, signInAliases: { email: true }, standardAttributes: { email: { required: true, mutable: false } },
      customAttributes: { tenantId: new cognito.StringAttribute({ mutable: true, minLen: 1, maxLen: 64 }) },
      passwordPolicy: { minLength: 10, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY, removalPolicy: DESTROY });
    const client = pool.addClient('Web', { generateSecret: false, authFlows: { userSrp: true }, preventUserExistenceErrors: true,
      // Without explicit read access the custom:tenantId claim is silently absent from the token.
      readAttributes: new cognito.ClientAttributes().withStandardAttributes({ email: true, emailVerified: true }).withCustomAttributes('tenantId'),
      writeAttributes: new cognito.ClientAttributes() });
    const adminGroup = new cognito.CfnUserPoolGroup(this, 'AdminGroup', { userPoolId: pool.userPoolId, groupName: 'admin' });
    new cognito.CfnUserPoolGroup(this, 'CustomerGroup', { userPoolId: pool.userPoolId, groupName: 'customer' });
    const firstAdmin = new cognito.CfnUserPoolUser(this, 'FirstAdmin', { userPoolId: pool.userPoolId, username: adminEmail,
      userAttributes: [{ name: 'email', value: adminEmail }, { name: 'email_verified', value: 'true' }] });
    const attach = new cognito.CfnUserPoolUserToGroupAttachment(this, 'FirstAdminIsAdmin', { userPoolId: pool.userPoolId, username: adminEmail, groupName: 'admin' });
    attach.node.addDependency(firstAdmin); attach.node.addDependency(adminGroup);

    // =====================  STATE: DynamoDB (latest state + connections)  =====================
    const table = new ddb.Table(this, 'Table', { partitionKey: { name: 'PK', type: ddb.AttributeType.STRING }, sortKey: { name: 'SK', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST, pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'ttl', removalPolicy: DESTROY }); // ttl reaps WebSocket connections that never said goodbye
    table.addGlobalSecondaryIndex({ indexName: 'GSI1', partitionKey: { name: 'GSI1PK', type: ddb.AttributeType.STRING }, sortKey: { name: 'GSI1SK', type: ddb.AttributeType.STRING } });

    // =====================  ALERTING: SNS + EventBridge  =====================
    const alerts = new sns.Topic(this, 'Alerts'); alerts.addSubscription(new subs.EmailSubscription(adminEmail));
    const bus = new events.EventBus(this, 'Bus');
    new events.Archive(this, 'Archive', { sourceEventBus: bus, eventPattern: { source: ['waybill.fleet'] }, retention: cdk.Duration.days(30) }); // replayable audit trail
    new events.Rule(this, 'NotifyOps', { eventBus: bus, eventPattern: { source: ['waybill.fleet'], detailType: ['ShipmentDelivered', 'SpeedAlert'] },
      targets: [new targets.SnsTopic(alerts, { message: events.RuleTargetInput.fromText(
        `Waybill ${events.EventField.detailType}: truck ${events.EventField.fromPath('$.detail.vehicleId')}, shipment ${events.EventField.fromPath('$.detail.shipmentId')}`) })] });

    // =====================  INGEST: IoT Core -> Kinesis  =====================
    const stream = new kinesis.Stream(this, 'Telemetry', { streamMode: kinesis.StreamMode.ON_DEMAND, retentionPeriod: cdk.Duration.hours(24) });
    // Each truck is a Thing with its own X.509 cert (see scripts/provision-device.js). The policy pins a device to ITS OWN topics.
    const me = '${iot:Connection.Thing.ThingName}';
    const arn = (kind, path) => `arn:aws:iot:${region}:${account}:${kind}/${path}`;
    const devicePolicy = new iot.CfnPolicy(this, 'DevicePolicy', { policyDocument: { Version: '2012-10-17', Statement: [
      { Effect: 'Allow', Action: 'iot:Connect', Resource: arn('client', me), Condition: { Bool: { 'iot:Connection.Thing.IsAttached': ['true'] } } },
      { Effect: 'Allow', Action: 'iot:Publish', Resource: arn('topic', `fleet/${me}/telemetry`) },
      { Effect: 'Allow', Action: 'iot:Subscribe', Resource: arn('topicfilter', `fleet/${me}/command`) },
      { Effect: 'Allow', Action: 'iot:Receive', Resource: arn('topic', `fleet/${me}/command`) }] } });
    const ruleErrors = new logs.LogGroup(this, 'IotRuleErrors', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: DESTROY });
    const iotRole = new iam.Role(this, 'IotRuleRole', { assumedBy: new iam.ServicePrincipal('iot.amazonaws.com') });
    stream.grantWrite(iotRole); ruleErrors.grantWrite(iotRole);
    // vehicleId comes from the TOPIC (which the policy pins to the cert's Thing), never from the payload: a truck cannot impersonate another.
    const rule = new iot.CfnTopicRule(this, 'TelemetryRule', { topicRulePayload: { awsIotSqlVersion: '2016-03-23', ruleDisabled: false,
      sql: "SELECT lat, lng, speedKph, ts, topic(2) AS vehicleId, timestamp() AS ingestedAt FROM 'fleet/+/telemetry'",
      actions: [{ kinesis: { streamName: stream.streamName, roleArn: iotRole.roleArn, partitionKey: '${topic(2)}' } }],
      errorAction: { cloudwatchLogs: { logGroupName: ruleErrors.logGroupName, roleArn: iotRole.roleArn } } } });
    rule.node.addDependency(iotRole);
    const iotEndpoint = new cr.AwsCustomResource(this, 'IotEndpoint', { installLatestAwsSdk: false,
      onCreate: { service: 'Iot', action: 'describeEndpoint', parameters: { endpointType: 'iot:Data-ATS' }, physicalResourceId: cr.PhysicalResourceId.of('iot-data-ats') },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE }) });
    const iotHost = iotEndpoint.getResponseField('endpointAddress');

    // =====================  LAKE: Kinesis -> Firehose -> S3 -> Glue/Athena  =====================
    const lake = new s3.Bucket(this, 'Lake', { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [{ transitions: [{ storageClass: s3.StorageClass.INFREQUENT_ACCESS, transitionAfter: cdk.Duration.days(30) }], expiration: cdk.Duration.days(365) }],
      removalPolicy: DESTROY, autoDeleteObjects: true });
    const results = new s3.Bucket(this, 'AthenaResults', { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(7) }], removalPolicy: DESTROY, autoDeleteObjects: true });
    // Firehose writes records back-to-back; Athena needs one JSON object per line. A tiny transform adds the newline.
    const newline = new lambda.Function(this, 'Newline', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.handler', timeout: cdk.Duration.minutes(1),
      code: lambda.Code.fromInline("exports.handler=async(e)=>({records:e.records.map(r=>({recordId:r.recordId,result:'Ok',data:Buffer.from(Buffer.from(r.data,'base64').toString()+'\\n').toString('base64')}))});") });
    const fhRole = new iam.Role(this, 'FirehoseRole', { assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com') });
    stream.grantRead(fhRole); lake.grantReadWrite(fhRole); newline.grantInvoke(fhRole);
    const delivery = new firehose.CfnDeliveryStream(this, 'ToLake', { deliveryStreamType: 'KinesisStreamAsSource',
      kinesisStreamSourceConfiguration: { kinesisStreamArn: stream.streamArn, roleArn: fhRole.roleArn },
      extendedS3DestinationConfiguration: { bucketArn: lake.bucketArn, roleArn: fhRole.roleArn, compressionFormat: 'GZIP',
        prefix: 'telemetry/dt=!{timestamp:yyyy-MM-dd}/', errorOutputPrefix: 'errors/!{firehose:error-output-type}/dt=!{timestamp:yyyy-MM-dd}/',
        bufferingHints: { intervalInSeconds: 60, sizeInMBs: 5 },
        processingConfiguration: { enabled: true, processors: [{ type: 'Lambda', parameters: [{ parameterName: 'LambdaArn', parameterValue: newline.functionArn }] }] } } });
    delivery.node.addDependency(fhRole);
    const db = new glue.CfnDatabase(this, 'Db', { catalogId: account, databaseInput: { name: 'waybill' } });
    const tbl = new glue.CfnTable(this, 'TelemetryTable', { catalogId: account, databaseName: 'waybill', tableInput: { name: 'telemetry', tableType: 'EXTERNAL_TABLE',
      partitionKeys: [{ name: 'dt', type: 'string' }],
      // Partition projection: Athena computes the daily partitions itself, so there is no crawler and no MSCK REPAIR to forget.
      parameters: { classification: 'json', 'projection.enabled': 'true', 'projection.dt.type': 'date', 'projection.dt.format': 'yyyy-MM-dd',
        'projection.dt.range': '2026-01-01,NOW', 'projection.dt.interval': '1', 'projection.dt.interval.unit': 'DAYS',
        'storage.location.template': `s3://${lake.bucketName}/telemetry/dt=\${dt}/` },
      storageDescriptor: { location: `s3://${lake.bucketName}/telemetry/`, inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
        outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat', serdeInfo: { serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe' },
        columns: [['vehicleid', 'string'], ['lat', 'double'], ['lng', 'double'], ['speedkph', 'double'], ['ts', 'bigint'], ['ingestedat', 'bigint']].map(([name, type]) => ({ name, type })) } } });
    tbl.node.addDependency(db);
    const workgroup = new athena.CfnWorkGroup(this, 'Workgroup', { name: 'waybill', recursiveDeleteOption: true, workGroupConfiguration: {
      enforceWorkGroupConfiguration: true, bytesScannedCutoffPerQuery: 1_000_000_000, resultConfiguration: { outputLocation: `s3://${results.bucketName}/` } } });

    // =====================  COMPUTE: Lambdas  =====================
    const common = { AUTH_MODE: 'cognito', STORE: 'dynamo', TABLE_NAME: table.tableName, USER_POOL_ID: pool.userPoolId, CLIENT_ID: client.userPoolClientId,
      EVENT_BUS: bus.eventBusName, IOT_ENDPOINT: iotHost };
    const fn = (name, file, extra = {}, props = {}) => new NodejsFunction(this, name, { entry: here(`../../backend/src/${file}`), handler: 'main',
      runtime: lambda.Runtime.NODEJS_22_X, architecture: lambda.Architecture.ARM_64, memorySize: 512, timeout: cdk.Duration.seconds(15),
      depsLockFilePath: here('../../backend/package-lock.json'), bundling: { externalModules: [] }, // bundle the SDK: do not depend on the runtime's SDK version
      logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: DESTROY }), environment: { ...common, ...extra }, ...props });

    const wsConnect = fn('WsConnect', 'ws.js', {}, { timeout: cdk.Duration.seconds(10) });
    table.grantReadWriteData(wsConnect);
    const wsApi = new apigw.WebSocketApi(this, 'Ws', { connectRouteOptions: { integration: new WebSocketLambdaIntegration('Connect', wsConnect) },
      disconnectRouteOptions: { integration: new WebSocketLambdaIntegration('Disconnect', wsConnect) } });
    const wsStage = new apigw.WebSocketStage(this, 'WsProd', { webSocketApi: wsApi, stageName: 'prod', autoDeploy: true }); // access logging deliberately OFF: tokens ride in the query string

    const dlq = new sqs.Queue(this, 'ProcessorDlq', { retentionPeriod: cdk.Duration.days(14) });
    const processor = fn('Processor', 'processor.js', { WS_ENDPOINT: wsStage.callbackUrl }, { timeout: cdk.Duration.seconds(60) });
    processor.addEventSource(new sources.KinesisEventSource(stream, { startingPosition: lambda.StartingPosition.LATEST, batchSize: 100,
      maxBatchingWindow: cdk.Duration.seconds(1), bisectBatchOnError: true, retryAttempts: 3, onFailure: new sources.SqsDlq(dlq) }));
    table.grantReadWriteData(processor); bus.grantPutEventsTo(processor); wsStage.grantManagementApiAccess(processor);
    processor.addToRolePolicy(new iam.PolicyStatement({ actions: ['iot:Publish', 'iot:RetainPublish'], resources: [arn('topic', 'fleet/*/command')] }));

    const api = fn('Api', 'lambda.js', { ATHENA_WORKGROUP: 'waybill', GLUE_DB: 'waybill', GLUE_TABLE: 'telemetry' });
    table.grantReadWriteData(api); bus.grantPutEventsTo(api); lake.grantRead(api); results.grantReadWrite(api);
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:AdminCreateUser', 'cognito-idp:AdminAddUserToGroup'], resources: [pool.userPoolArn] }));
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['iot:Publish', 'iot:RetainPublish'], resources: [arn('topic', 'fleet/*/command')] }));
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['geo-routes:CalculateRoutes'], resources: ['*'] })); // Routes API has no resource-level scoping
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults', 'athena:GetWorkGroup'],
      resources: [`arn:aws:athena:${region}:${account}:workgroup/waybill`] }));
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartitions'],
      resources: [`arn:aws:glue:${region}:${account}:catalog`, `arn:aws:glue:${region}:${account}:database/waybill`, `arn:aws:glue:${region}:${account}:table/waybill/telemetry`] }));
    api.node.addDependency(workgroup);

    const http = new apigw.HttpApi(this, 'HttpApi', { createDefaultStage: false, defaultIntegration: new HttpLambdaIntegration('ApiIntegration', api),
      corsPreflight: { allowOrigins: ['*'], allowHeaders: ['authorization', 'content-type'], allowMethods: [apigw.CorsHttpMethod.ANY] } });
    new apigw.HttpStage(this, 'HttpDefault', { httpApi: http, autoDeploy: true, throttle: { rateLimit: 50, burstLimit: 100 } });

    // =====================  OBSERVABILITY  =====================
    const lag = new cw.Metric({ namespace: 'Waybill', metricName: 'IngestLagMs', dimensionsMap: { Service: 'processor' }, statistic: 'Average' });
    const iterAge = stream.metricGetRecordsIteratorAgeMilliseconds({ statistic: 'Maximum' });
    const alarm = (id, metric, threshold, desc) => new cw.Alarm(this, id, { metric, threshold, evaluationPeriods: 3, alarmDescription: desc,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cw.TreatMissingData.NOT_BREACHING }).addAlarmAction(new cwActions.SnsAction(alerts));
    alarm('StreamFalling', iterAge, 60_000, 'Telemetry consumers are more than 60s behind the stream');
    alarm('ProcessorErrors', processor.metricErrors({ period: cdk.Duration.minutes(1) }), 0, 'Telemetry processor is throwing');
    alarm('DlqNotEmpty', dlq.metricApproximateNumberOfMessagesVisible(), 0, 'Telemetry batches landed in the dead-letter queue');
    new cw.Dashboard(this, 'Dash', { dashboardName: 'Waybill', widgets: [
      [new cw.GraphWidget({ title: 'Pings per minute (Kinesis)', left: [stream.metricIncomingRecords({ statistic: 'Sum' })], width: 8 }),
       new cw.GraphWidget({ title: 'Consumer lag', left: [iterAge], right: [lag], width: 8 }),
       new cw.GraphWidget({ title: 'Processor errors and DLQ', left: [processor.metricErrors(), dlq.metricApproximateNumberOfMessagesVisible()], width: 8 })],
      [new cw.GraphWidget({ title: 'Accepted vs stale pings', left: ['PingsAccepted', 'PingsStale', 'PingsInvalid'].map((m) => new cw.Metric({ namespace: 'Waybill', metricName: m, dimensionsMap: { Service: 'processor' }, statistic: 'Sum' })), width: 12 }),
       new cw.GraphWidget({ title: 'Deliveries', left: [new cw.Metric({ namespace: 'Waybill', metricName: 'Deliveries', dimensionsMap: { Service: 'processor' }, statistic: 'Sum' })], width: 12 })]] });

    // =====================  WEB: S3 + CloudFront  =====================
    const site = new s3.Bucket(this, 'Site', { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, removalPolicy: DESTROY, autoDeleteObjects: true });
    const cdn = new cf.Distribution(this, 'Cdn', { defaultRootObject: 'index.html',
      defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(site), viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS },
      errorResponses: [403, 404].map((httpStatus) => ({ httpStatus, responseHttpStatus: 200, responsePagePath: '/index.html' })) });
    new s3deploy.BucketDeployment(this, 'Deploy', { destinationBucket: site, distribution: cdn, distributionPaths: ['/*'],
      sources: [s3deploy.Source.asset(here('../../frontend/dist')),
        s3deploy.Source.jsonData('config.json', { mode: 'cognito', apiUrl: http.apiEndpoint, wsUrl: wsStage.url, region, userPoolId: pool.userPoolId, clientId: client.userPoolClientId })] });

    const out = (k, v) => new cdk.CfnOutput(this, k, { value: v });
    out('SiteUrl', `https://${cdn.distributionDomainName}`); out('ApiUrl', http.apiEndpoint); out('WsUrl', wsStage.url);
    out('IotEndpointAddress', iotHost); out('DevicePolicyName', devicePolicy.ref); out('TelemetryStream', stream.streamName);
    out('DashboardUrl', `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#dashboards:name=Waybill`);
  }
}
