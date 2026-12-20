import * as cdk from 'aws-cdk-lib';
import { FleetStack } from '../lib/fleet-stack.js';

const app = new cdk.App();
const adminEmail = app.node.tryGetContext('adminEmail');
if (!adminEmail) throw new Error('Pass the first dispatcher login: cdk deploy -c adminEmail=you@company.com');
new FleetStack(app, 'WaybillFleet', { adminEmail });
