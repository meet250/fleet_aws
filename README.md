# Waybill: interstate fleet operations (prototype)

Admin (dispatch) and customer portals for interstate deliveries. React + Leaflet UI, Express API, Cognito auth, DynamoDB, all deployed with CDK.

```
Browser -> CloudFront -> S3 (React)            config.json is written by CDK at deploy time
   |
   +- Bearer ID token -> API Gateway (HTTP API) -> Lambda (Express) -> DynamoDB (single table)
                                                       |-> Cognito (invite users)   |-> Secrets Manager (tracker key)
Trackers / simulator -- x-device-key --> POST /ingest -+
```

## Run locally (no AWS account needed)
```bash
cd backend  && npm i && npm test && npm start     # API on :3001 (in-memory store, local JWT auth)
cd frontend && npm i && npm run dev               # UI on :5173, proxies /api to :3001
cd backend  && npm run sim                        # moves trucks that are on a job
```
Sign in as `admin@fleet.test / admin123`, click **Load demo data**, then watch trucks move.
Customer: `acme@fleet.test / cust123`.

## Deploy to AWS
```bash
cd backend && npm i && cd ../frontend && npm i && npm run build
cd ../infra && npm i && npx cdk bootstrap          # once per account/region
npx cdk deploy -c adminEmail=you@company.com       # Cognito emails you a temporary password
```
Open `SiteUrl` from the outputs, sign in, set a new password, click **Load demo data**.
Invite customers under **Customers**. To drive trucks against the cloud API:
```bash
KEY=$(aws secretsmanager get-secret-value --secret-id <DeviceKeySecretArn> --query SecretString --output text)
API_URL=<ApiUrl> DEVICE_KEY=$KEY npm run sim --prefix backend
```
`npx cdk destroy` tears everything down (the prototype stack deletes its data).

## Design decisions
- **One authorization path.** Local and Cognito produce the same claims (`cognito:groups`, `custom:tenantId`); Express enforces them. Adapters are chosen in one composition root (`createApp`).
- **Tenant isolation is a key property.** Shipments live under `PK = T#<tenant>`; a customer's request can only build their own partition key, and a `tenantId` in a customer's body is ignored. Customers see a truck's position only while it carries their shipment.
- **Hot/cold split.** DynamoDB holds latest vehicle state only.

## Known limits
- Dispatch is two writes, not a transaction. Production: `TransactWriteItems` with a condition on vehicle status.
- UI polls every 4s. Production: API Gateway WebSocket or AppSync subscriptions.
- `/ingest` uses one shared device key. Production: per-device X.509 certs via IoT Core, then Kinesis, then Firehose to S3 for history.
- Shipment listing uses one GSI partition (`SHIP`). Fine for a demo; shard it at scale.
- No throttling, WAF, alarms or custom domain yet.
