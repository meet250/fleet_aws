import test from 'node:test';
import assert from 'node:assert/strict';
import dynalite from 'dynalite';
import { DynamoDBClient, CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { buildApp, createApp, LOCAL_USERS } from '../src/app.js';
import { Memory } from '../src/repo.js';
import { localAuth } from '../src/auth.js';
import { localServices } from '../src/local-services.js';

const KEY = 'k';
async function boot(store) {
  let app, stop = async () => {};
  if (store === 'memory') app = buildApp({ repo: new Memory(), auth: localAuth({ users: LOCAL_USERS.map((u) => ({ ...u })) }), svc: localServices(), deviceKey: KEY });
  else {
    const db = dynalite({ createTableMs: 0 });
    await new Promise((r) => db.listen(4598, r));
    const endpoint = 'http://localhost:4598';
    await new DynamoDBClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } }).send(new CreateTableCommand({
      TableName: 'fleet', BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{ AttributeName: 'PK', AttributeType: 'S' }, { AttributeName: 'SK', AttributeType: 'S' }, { AttributeName: 'GSI1PK', AttributeType: 'S' }, { AttributeName: 'GSI1SK', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
      GlobalSecondaryIndexes: [{ IndexName: 'GSI1', KeySchema: [{ AttributeName: 'GSI1PK', KeyType: 'HASH' }, { AttributeName: 'GSI1SK', KeyType: 'RANGE' }], Projection: { ProjectionType: 'ALL' } }],
    }));
    app = await createApp({ STORE: 'dynamo', TABLE_NAME: 'fleet', DYNAMO_ENDPOINT: endpoint, DEVICE_KEY: KEY });
    stop = () => new Promise((r) => db.close(r));
  }
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://localhost:${srv.address().port}`;
  const call = async (method, path, { token, body, headers } = {}) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const login = async (email, password) => (await call('POST', '/auth/login', { body: { email, password } })).body.token;
  return { call, login, close: async () => { srv.close(); await stop(); } };
}

for (const store of ['memory', 'dynamo']) test(`fleet API end to end [${store}]`, async (t) => {
  const { call, login, close } = await boot(store);
  t.after(close);
  const admin = await login('admin@fleet.test', 'admin123'), acme = await login('acme@fleet.test', 'cust123'), globex = await login('globex@fleet.test', 'cust123');

  await t.test('auth gates', async () => {
    assert.equal((await call('GET', '/shipments')).status, 401);
    assert.equal((await call('GET', '/shipments', { token: 'junk' })).status, 401);
    assert.equal((await call('POST', '/auth/login', { body: { email: 'admin@fleet.test', password: 'x' } })).status, 401);
    assert.equal((await call('GET', '/tenants', { token: acme })).status, 403);
    assert.equal((await call('POST', '/admin/seed', { token: acme })).status, 403);
  });

  await t.test('seed is admin-only and idempotent', async () => {
    assert.equal((await call('POST', '/admin/seed', { token: admin })).body.seeded, true);
    assert.equal((await call('POST', '/admin/seed', { token: admin })).body.seeded, false);
    const d = (await call('GET', '/dashboard', { token: admin })).body;
    assert.deepEqual([d.inTransit, d.requested, d.vehiclesTotal, d.vehiclesBusy, d.customers], [4, 2, 6, 4, 2]);
  });

  await t.test('tenant isolation', async () => {
    const a = (await call('GET', '/shipments', { token: acme })).body, g = (await call('GET', '/shipments', { token: globex })).body;
    assert.ok(a.length === 3 && a.every((s) => s.tenantId === 'acme'));
    assert.ok(g.length === 3 && g.every((s) => s.tenantId === 'globex'));
    assert.equal((await call('GET', '/shipments', { token: admin })).body.length, 6);
    const live = (await call('GET', '/fleet/live', { token: acme })).body;
    assert.deepEqual(live.map((v) => v.id).sort(), ['V1', 'V2']);
    assert.equal(live[0].plate, undefined);
    assert.equal((await call('GET', '/fleet/live', { token: admin })).body.length, 6);
    // body tenantId is ignored for customers; shipment lands in THEIR tenant
    const c = await call('POST', '/shipments', { token: acme, body: { tenantId: 'globex', origin: 'Miami', destination: 'Boston', weightKg: 500, description: 'x' } });
    assert.equal(c.status, 201); assert.equal(c.body.tenantId, 'acme');
    assert.equal((await call('PATCH', `/shipments/acme/${c.body.id}`, { token: acme, body: { status: 'cancelled' } })).status, 403);
  });

  await t.test('validation', async () => {
    const bad = (b) => call('POST', '/shipments', { token: acme, body: b });
    assert.equal((await bad({ origin: 'Narnia', destination: 'Boston', weightKg: 5 })).status, 400);
    assert.equal((await bad({ origin: 'Miami', destination: 'Miami', weightKg: 5 })).status, 400);
    assert.equal((await bad({ origin: 'Miami', destination: 'Boston', weightKg: -1 })).status, 400);
  });

  await t.test('dispatch rules', async () => {
    const reqd = (await call('GET', '/shipments', { token: admin })).body.filter((s) => s.status === 'requested');
    assert.equal((await call('PATCH', `/shipments/${reqd[0].tenantId}/${reqd[0].id}`, { token: admin, body: { vehicleId: 'V1' } })).status, 409); // busy
    const ok = await call('PATCH', `/shipments/${reqd[0].tenantId}/${reqd[0].id}`, { token: admin, body: { vehicleId: 'V5' } });
    assert.equal(ok.body.status, 'in_transit');
    assert.equal((await call('PATCH', `/shipments/${reqd[0].tenantId}/${reqd[0].id}`, { token: admin, body: { vehicleId: 'V6' } })).status, 409); // not 'requested'
    assert.equal((await call('PATCH', '/shipments/acme/S-nope', { token: admin, body: { vehicleId: 'V6' } })).status, 404);
    const cancel = await call('PATCH', `/shipments/${reqd[1].tenantId}/${reqd[1].id}`, { token: admin, body: { status: 'cancelled' } });
    assert.equal(cancel.body.status, 'cancelled');
  });

  await t.test('telemetry moves trucks and auto-delivers', async () => {
    const hdr = { 'x-device-key': KEY };
    assert.equal((await call('POST', '/ingest', { body: { vehicleId: 'V1', lat: 1, lng: 1 }, headers: { 'x-device-key': 'bad' } })).status, 401);
    assert.equal((await call('POST', '/ingest', { headers: hdr, body: { vehicleId: 'V1', lat: 999, lng: 1 } })).status, 400);
    assert.equal((await call('POST', '/ingest', { headers: hdr, body: { vehicleId: 'V1', lat: 38, lng: -100, speedKph: 80 } })).body.delivered, false);
    const mid = (await call('GET', '/shipments', { token: acme })).body.find((s) => s.vehicleId === 'V1');
    assert.ok(mid.remainingKm > 1000);
    // V1 carries Chicago -> Los Angeles; drop it at LA
    assert.equal((await call('POST', '/ingest', { headers: hdr, body: { vehicleId: 'V1', lat: 34.06, lng: -118.25 } })).body.delivered, true);
    const after = (await call('GET', '/shipments', { token: acme })).body.find((s) => s.id === mid.id);
    assert.equal(after.status, 'delivered');
    const ids = (await call('GET', '/fleet/live', { token: acme })).body.map((v) => v.id);
    assert.ok(ids.includes('V2') && !ids.includes('V1'));
  });

  await t.test('admin creates customer and user', async () => {
    assert.equal((await call('POST', '/tenants', { token: admin, body: { name: 'Initech Foods' } })).body.id, 'initech-foods');
    assert.equal((await call('POST', '/tenants', { token: admin, body: { name: 'Initech Foods' } })).status, 409);
    assert.equal((await call('POST', '/tenants/initech-foods/users', { token: admin, body: { email: 'ops@initech.test', password: 'pw123456' } })).status, 201);
    const tok = await login('ops@initech.test', 'pw123456');
    assert.equal((await call('GET', '/me', { token: tok })).body.tenantName, 'Initech Foods');
    assert.equal((await call('GET', '/shipments', { token: tok })).body.length, 0);
    assert.equal((await call('POST', '/tenants/nope/users', { token: admin, body: { email: 'a@b.co' } })).status, 404);
  });
});
