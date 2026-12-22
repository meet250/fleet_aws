# Waybill: an AWS-native fleet platform

An interstate delivery operations product built to explore **what AWS actually adds**, not to be CRUD with a cloud login. Trucks stream GPS over MQTT; AWS ingests, processes, stores, analyses, pushes and alerts on it. Dispatch (admin) and customers get separate portals, each seeing only what they should.

## What each AWS service does here, and why

| Concern | Service | What it does in this project | Why not the simple way |
|---|---|---|---|
| Device identity and ingest | **IoT Core** | Every truck is a Thing with its own X.509 certificate, publishing to `fleet/<id>/telemetry`. A policy pins each cert to its own topics. | A shared API key means one stolen tracker impersonates the whole fleet. |
| Cloud-to-truck commands | **IoT Core** (retained MQTT) | Dispatch publishes the job to `fleet/<id>/command`; a truck that connects later still receives it. | Devices would have to poll. |
| Buffering and fan-out | **Kinesis Data Streams** | IoT rule feeds one stream; partition key is the vehicle id, so each truck's pings stay ordered. Two consumers read it independently. | Writing straight to the database couples ingest rate to DB capacity. |
| Stream processing | **Lambda** (Kinesis event source, DLQ, bisect-on-error) | Idempotent, out-of-order-safe processing; arrival detection; alerts; one conditional write per truck per batch. | At-least-once delivery means naive code double-counts. |
| Live state | **DynamoDB** (single table, TTL, optimistic locking) | Latest position per truck, shipments, live connections. Conditional writes stop dispatch and telemetry from clobbering each other. | History does not belong here. |
| History and analytics | **Firehose, S3, Glue, Athena** | Every ping lands in S3 as date-partitioned gzip JSON. Athena queries it with partition projection: no crawler, no database to run. | A time-series database for a 7-day report is overkill. |
| Live UI | **API Gateway WebSocket** | The processor pushes positions to connected browsers, filtered per connection: customers only receive their own trucks. | Polling wastes calls and lags. |
| Routes and ETA | **Amazon Location Service** (Routes) | Real truck road distance and duration at dispatch. Falls back to an estimate if the call fails or looks wrong. | Straight-line distance is wrong by hundreds of km. |
| Events and notifications | **EventBridge, SNS** | `ShipmentDelivered` and `SpeedAlert` go on a custom bus (30-day replayable archive); a rule emails ops. | New consumers (Slack, billing) become rules, not code changes. |
| Auth | **Cognito** | Admin and customer groups; `custom:tenantId` in the ID token drives tenant isolation. | |
| Web and API | **S3, CloudFront, API Gateway HTTP API, Lambda** | Private bucket behind CloudFront; throttled HTTP API. | |
| Operations | **CloudWatch** | EMF custom metrics, a dashboard, and alarms on consumer lag, processor errors and the dead-letter queue, all routed to SNS. | |

## Architecture

```
Truck (MQTT + X.509) --> IoT Core --rule--> Kinesis ---+--> Lambda "Processor" --> DynamoDB (latest state)
        ^                                              |        |-> EventBridge --> SNS email (+ 30-day archive)
        | retained command                             |        |-> WebSocket push --> browsers (scoped per user)
        +----------- IoT Core <-- API Lambda (dispatch)|        +-> IoT: clear finished job
                                                       +--> Firehose --> S3 lake --> Glue table --> Athena --> /reports
Browser --> CloudFront --> S3 (React)      Browser --> HTTP API --> Lambda (Express) --> DynamoDB / Location / Athena / IoT
```

Local mode swaps each AWS adapter for an in-memory twin behind the same interface (`backend/src/local-services.js` vs `aws.js`), so the business logic runs identically on a laptop and on AWS.

## Project layout

```
backend/src/
  telemetry.js      idempotent stream-processing core (shared by Kinesis and the local shim)
  processor.js      Kinesis Lambda handler          ws.js   WebSocket $connect/$disconnect
  app.js            REST API and domain logic       compose.js   composition root (env picks adapters)
  aws.js            Location, IoT, EventBridge, WebSocket push, Athena adapters
  local-services.js in-memory twins                 repo.js   DynamoDB + in-memory, optimistic locking
backend/scripts/    provision-device.js (certs per truck), simulator.js (HTTP or real MQTT)
backend/test/       34 tests (memory and DynamoDB code paths)
frontend/           React + Leaflet; live over WebSocket with polling fallback
infra/lib/fleet-stack.js   the entire AWS stack (CDK)
```

## Run locally (no AWS account)

```bash
cd backend && npm install && npm test && npm start     # API :3001
cd frontend && npm install && npm run dev              # UI :5173
cd backend && npm run sim                              # fake trucks (HTTP shim)
```
Logins: `admin@fleet.test / admin123`, `acme@fleet.test / cust123`. Click **Load demo data**. Locally the UI polls every 4s; on AWS it is pushed.

## Deploy to AWS

```bash
cd backend && npm install
cd ../frontend && npm install && npm run build         # CDK uploads frontend/dist
cd ../infra && npm install && npx cdk bootstrap
npx cdk deploy -c adminEmail=you@company.com           # confirm the SNS subscription email too
```
1. Open `SiteUrl`, sign in with the emailed temporary password, set a new one, click **Load demo data**.
2. Give the demo trucks identities and start them (uses your AWS credentials; keys stay in `./certs`):
```bash
cd backend
npm run provision -- <DevicePolicyName> V1 V2 V3 V4 V5 V6
TRANSPORT=iot IOT_ENDPOINT=<IotEndpointAddress> npm run sim
```
3. Watch trucks move live in the UI, open the `DashboardUrl` for the pipeline, and after about a minute run **Reports** to query the S3 lake with Athena.

`npx cdk destroy` removes everything (the prototype stack deletes its data). Delete the `certs` folder and the IoT things/certificates you provisioned; those are created by the script, not by CloudFormation. **These services bill per use** (IoT messages, Kinesis stream hours, Firehose volume, Athena scans); check current pricing and destroy the stack when done.

## Security model

- **Trucks:** per-device X.509; `iot:Connect` requires the cert to be attached to the Thing; the vehicle id in the pipeline comes from the topic, not the payload, so a truck cannot report as another.
- **Customers:** tenant comes from the signed token, never the request body; shipments are partitioned by tenant; REST and WebSocket both project customers' trucks down to position only (no plate, depot, tenant).
- **Cognito:** no self-signup; the app client cannot write attributes, so users cannot change their own tenant.
- **Buckets:** private, TLS enforced, S3-managed encryption. **Lambdas:** least-privilege per function.
- **WebSocket token in the query string** is the browser limitation (no custom headers on WebSockets). API access logging is deliberately off for that API.
- Local mode has hard-coded demo credentials and must never be exposed.

## Data model

Single DynamoDB table (`PK`, `SK`, GSI1 `GSI1PK`/`GSI1SK`, TTL attribute `ttl`).

| Entity | PK | SK | Notes |
|---|---|---|---|
| Customer | `TENANT` | `T#<id>` | |
| Truck | `FLEET` | `V#<id>` | latest state only; `version` (optimistic lock), `lastTs` (idempotency), `lastAlertAt` |
| Shipment | `T#<tenantId>` | `S#<id>` | GSI1 `SHIP` / `<createdAt>`; `routeKm`, `etaAt`, `routeSource` |
| Connection | `CONN` | `C#<connectionId>` | role, tenant, `ttl` |

Telemetry history is not in DynamoDB: it is in S3 (`telemetry/dt=YYYY-MM-DD/`), exposed as Glue table `waybill.telemetry`.

## What is verified, and what is not

**Verified in this build**
- 34 automated tests: tenant isolation, auth gates, dispatch conflicts, out-of-order and replayed pings, delivery events, speed-alert cooldown, optimistic-lock retry (including the real DynamoDB `ConditionExpression`), Kinesis decoding with poison records, per-connection push scoping, WebSocket fanout against a fake API Gateway including `410 Gone` cleanup, and `$connect` auth.
- `cdk synth` is clean (81 resources); the generated IoT policy, rule SQL, Firehose and Glue configuration, and per-function IAM were inspected.
- All three Lambda bundles execute in isolation, and every frontend API call matches a backend route.

**Not verified: nothing here has run against a real AWS account**
- IoT mutual TLS and the rule delivering to Kinesis; Firehose delivery and its newline transform; the Athena query over real data.
- Cognito sign-in (including `custom:tenantId` reaching the token), CloudFront SPA routing, the live WebSocket path, and EventBridge to SNS email.
- **Amazon Location Routes:** the response shape was checked against the SDK types, but the distance unit is not stated in them. The code assumes meters and rejects results that are not 0.95x to 2.5x the straight-line distance, falling back to an estimate. Confirm the service is available in your region.
- The first real deploy may need small fixes. Expect them in IAM or service quotas.

## Known limits and next steps

| Limit | Next step |
|---|---|
| Dispatch writes truck then shipment (conditional on the truck, not atomic across both) | `TransactWriteItems` |
| WebSocket fanout scans one `CONN` partition | Per-tenant connection keys or a GSI at scale |
| One Kinesis consumer Lambda does DB writes, push and events | Split into Pipes/Step Functions if it grows |
| Hubs are a fixed list of 12 cities | Amazon Location place search and geofences |
| No WAF, custom domain, or multi-region | CloudFront + WAF, Route 53 |
| Stack deletes data on destroy | `RETAIN` on table, lake and user pool |

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Trucks do not move on AWS | Devices not provisioned, wrong `IOT_ENDPOINT`, or `VEHICLES` does not match the Thing names |
| UI says "Polling" on AWS | WebSocket blocked or token expired; sign in again |
| Reports empty | Firehose buffers about 60s; run the simulator first |
| `cdk deploy` cannot find the frontend asset | Run `npm run build` in `frontend/` first |
| Customer sees 403 "No customer assigned" | User lacks `custom:tenantId`; recreate through **Customers** |
| Alarm emails never arrive | Confirm the SNS subscription link sent to `adminEmail` |
