import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cf from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export class FleetStack extends cdk.Stack {
  constructor(scope, id, { adminEmail, ...props }) {
    super(scope, id, props);

    // ---- Identity: one pool, two groups. tenantId is a custom attribute that lands in the ID token. ----
    const pool = new cognito.UserPool(this, 'Users', {
      selfSignUpEnabled: false, // customers are invited by dispatch, never self-registered
      signInAliases: { email: true },
      standardAttributes: { email: { required: true, mutable: false } },
      customAttributes: { tenantId: new cognito.StringAttribute({ mutable: true, minLen: 1, maxLen: 64 }) },
      passwordPolicy: { minLength: 10, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // prototype; use RETAIN in production
    });
    const client = pool.addClient('Web', {
      generateSecret: false, authFlows: { userSrp: true },
      // Without explicit read access the custom:tenantId claim would silently be absent from the token.
      readAttributes: new cognito.ClientAttributes().withStandardAttributes({ email: true, emailVerified: true }).withCustomAttributes('tenantId'),
      writeAttributes: new cognito.ClientAttributes(), // browsers cannot change their own tenant
      preventUserExistenceErrors: true,
    });
    const adminGroup = new cognito.CfnUserPoolGroup(this, 'AdminGroup', { userPoolId: pool.userPoolId, groupName: 'admin' });
    new cognito.CfnUserPoolGroup(this, 'CustomerGroup', { userPoolId: pool.userPoolId, groupName: 'customer' });
    const firstAdmin = new cognito.CfnUserPoolUser(this, 'FirstAdmin', {
      userPoolId: pool.userPoolId, username: adminEmail,
      userAttributes: [{ name: 'email', value: adminEmail }, { name: 'email_verified', value: 'true' }],
    });
    const attach = new cognito.CfnUserPoolUserToGroupAttachment(this, 'FirstAdminIsAdmin', {
      userPoolId: pool.userPoolId, username: adminEmail, groupName: 'admin' });
    attach.addDependency(firstAdmin);
    attach.addDependency(adminGroup);

    // ---- Data: single table, on-demand billing (spiky fleet traffic), point-in-time recovery ----
    const table = new ddb.Table(this, 'Table', {
      partitionKey: { name: 'PK', type: ddb.AttributeType.STRING }, sortKey: { name: 'SK', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST, pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true }, removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    table.addGlobalSecondaryIndex({ indexName: 'GSI1',
      partitionKey: { name: 'GSI1PK', type: ddb.AttributeType.STRING }, sortKey: { name: 'GSI1SK', type: ddb.AttributeType.STRING } });

    // ---- Tracker credential: generated, stored in Secrets Manager, never in code or env vars ----
    const deviceKey = new secrets.Secret(this, 'DeviceKey', { generateSecretString: { passwordLength: 40, excludePunctuation: true } });

    // ---- API: one Lambda running the same Express app that runs locally ----
    const fn = new NodejsFunction(this, 'Api', {
      entry: here('../../backend/src/lambda.js'), handler: 'main', runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 512, timeout: cdk.Duration.seconds(15), architecture: lambda.Architecture.ARM_64,
      depsLockFilePath: here('../../backend/package-lock.json'),
      environment: { AUTH_MODE: 'cognito', STORE: 'dynamo', TABLE_NAME: table.tableName, USER_POOL_ID: pool.userPoolId,
        CLIENT_ID: client.userPoolClientId, DEVICE_KEY_SECRET_ARN: deviceKey.secretArn },
    });
    table.grantReadWriteData(fn);
    deviceKey.grantRead(fn);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:AdminCreateUser', 'cognito-idp:AdminAddUserToGroup'], resources: [pool.userPoolArn] }));

    const api = new apigw.HttpApi(this, 'HttpApi', {
      defaultIntegration: new HttpLambdaIntegration('ApiIntegration', fn),
      corsPreflight: { allowOrigins: ['*'], allowHeaders: ['authorization', 'content-type', 'x-device-key'], allowMethods: [apigw.CorsHttpMethod.ANY] },
    });

    // ---- Web: private bucket behind CloudFront. config.json is generated here, so the build is environment-agnostic. ----
    const site = new s3.Bucket(this, 'Site', { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true });
    const cdn = new cf.Distribution(this, 'Cdn', {
      defaultRootObject: 'index.html',
      defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(site), viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS },
      errorResponses: [403, 404].map((httpStatus) => ({ httpStatus, responseHttpStatus: 200, responsePagePath: '/index.html' })),
    });
    new s3deploy.BucketDeployment(this, 'Deploy', {
      destinationBucket: site, distribution: cdn, distributionPaths: ['/*'],
      sources: [s3deploy.Source.asset(here('../../frontend/dist')), // build the frontend first
        s3deploy.Source.jsonData('config.json', { mode: 'cognito', apiUrl: api.apiEndpoint, region: this.region,
          userPoolId: pool.userPoolId, clientId: client.userPoolClientId })], // later source overrides the local config.json
    });

    new cdk.CfnOutput(this, 'SiteUrl', { value: `https://${cdn.distributionDomainName}` });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'DeviceKeySecretArn', { value: deviceKey.secretArn });
  }
}
