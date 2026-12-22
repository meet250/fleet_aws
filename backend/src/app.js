import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import { CITIES, km } from './cities.js';
import { HttpError } from './errors.js';
import { strip, publicVehicle } from './util.js';
import { userFromClaims } from './auth.js';
import { processTelemetry } from './telemetry.js';
import { createDeps, LOCAL_USERS } from './compose.js';

export { LOCAL_USERS };
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const nowIso = () => new Date().toISOString();

export function buildApp({ repo, auth, svc, deviceKey }) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));

  // ---------- domain ----------
  const listVehicles = async () => (await repo.query('FLEET', 'V#')).map(strip);
  const getTenant = (id) => repo.get('TENANT', `T#${id}`);
  const getShipment = async (tid, id) => {
    const s = await repo.get(`T#${tid}`, `S#${id}`);
    if (!s) throw new HttpError(404, 'Shipment not found');
    return s;
  };
  async function createShipment(tenantId, b, createdBy) {
    if (!(await getTenant(tenantId))) throw new HttpError(404, 'Customer not found');
    if (!CITIES[b.origin] || !CITIES[b.destination]) throw new HttpError(400, 'Origin and destination must be known hubs');
    if (b.origin === b.destination) throw new HttpError(400, 'Origin and destination must differ');
    const weightKg = Number(b.weightKg);
    if (!(weightKg > 0 && weightKg <= 20000)) throw new HttpError(400, 'weightKg must be between 1 and 20000');
    const createdAt = nowIso(), id = `S-${randomUUID().slice(0, 8)}`;
    const item = { PK: `T#${tenantId}`, SK: `S#${id}`, GSI1PK: 'SHIP', GSI1SK: createdAt, id, tenantId,
      origin: b.origin, destination: b.destination, description: String(b.description || '').slice(0, 200),
      weightKg, status: 'requested', vehicleId: null, createdAt, createdBy };
    await repo.put(item);
    return strip(item);
  }
  // Reserve the truck FIRST with an optimistic-lock write (two dispatchers, or dispatch vs a telemetry write, cannot both win),
  // then flip the shipment. Cross-item atomicity (TransactWriteItems) is the next step; see README.
  async function assign(tid, sid, vehicleId) {
    const s = await getShipment(tid, sid);
    if (s.status !== 'requested') throw new HttpError(409, `Shipment is ${s.status}`);
    const v = await repo.get('FLEET', `V#${vehicleId}`);
    if (!v) throw new HttpError(404, 'Vehicle not found');
    if (v.status !== 'idle') throw new HttpError(409, 'Vehicle is not available');
    const [from, to] = [CITIES[s.origin], CITIES[s.destination]];
    const route = await svc.routing.estimate(from, to);
    await repo.putCond({ ...v, status: 'busy', shipmentId: sid, tenantId: tid, lat: from[0], lng: from[1], speedKph: 0, updatedAt: nowIso() });
    const upd = { ...s, status: 'in_transit', vehicleId, dispatchedAt: nowIso(), routeKm: route.km,
      etaAt: new Date(Date.now() + route.hours * 3600_000).toISOString(), routeSource: route.source };
    await repo.put(upd);
    let deviceNotified = true;
    try { await svc.devices.dispatch(vehicleId, { type: 'dispatch', shipmentId: sid, origin: from, destination: to }); }
    catch (e) { deviceNotified = false; console.error('device command failed', e.message); }
    return { ...strip(upd), deviceNotified };
  }
  async function seed() {
    if ((await repo.query('TENANT')).length) return { seeded: false };
    for (const [id, name] of [['acme', 'Acme Retail'], ['globex', 'Globex Electronics']])
      await repo.put({ PK: 'TENANT', SK: `T#${id}`, id, name, createdAt: nowIso() });
    const depots = ['Chicago', 'Dallas', 'Atlanta', 'Denver', 'Phoenix', 'Boston'];
    for (const [i, depot] of depots.entries()) {
      const [lat, lng] = CITIES[depot];
      await repo.put({ PK: 'FLEET', SK: `V#V${i + 1}`, id: `V${i + 1}`, name: `Truck ${101 + i}`, plate: `FLT-${4100 + i}`,
        depot, status: 'idle', lat, lng, speedKph: 0, shipmentId: null, tenantId: null, updatedAt: nowIso() });
    }
    const plan = [['acme', 'Chicago', 'Los Angeles', 'Kitchen appliances', 4200, 'V1'], ['acme', 'Dallas', 'Miami', 'Apparel pallets', 3100, 'V2'],
      ['globex', 'Atlanta', 'Seattle', 'Laptops', 1800, 'V3'], ['globex', 'Denver', 'New York', 'Servers', 2600, 'V4'],
      ['acme', 'Houston', 'Boston', 'Garden furniture', 5200, null], ['globex', 'Kansas City', 'Phoenix', 'Monitors', 900, null]];
    for (const [t, o, d, desc, w, v] of plan) {
      const s = await createShipment(t, { origin: o, destination: d, description: desc, weightKg: w }, 'seed');
      if (v) await assign(t, s.id, v);
    }
    return { seeded: true };
  }

  // ---------- middleware ----------
  const device = (req, _res, next) =>
    deviceKey && req.get('x-device-key') === deviceKey ? next() : next(new HttpError(deviceKey ? 401 : 404, deviceKey ? 'Bad device key' : 'Not found'));
  const authn = wrap(async (req, _res, next) => {
    const h = req.get('authorization') || '';
    if (!h.startsWith('Bearer ')) throw new HttpError(401, 'Missing token');
    let c;
    try { c = await auth.verify(h.slice(7)); } catch { throw new HttpError(401, 'Invalid or expired token'); }
    req.user = userFromClaims(c);
    next();
  });
  const adminOnly = (req, _res, next) => (req.user.role === 'admin' ? next() : next(new HttpError(403, 'Admin only')));

  // ---------- public ----------
  app.get('/health', (_q, r) => r.json({ ok: true, services: svc.kind }));
  app.get('/cities', (_q, r) => r.json(CITIES));
  if (auth.login) app.post('/auth/login', (req, res, next) => {
    const t = auth.login(req.body?.email, req.body?.password);
    t ? res.json({ token: t }) : next(new HttpError(401, 'Wrong email or password'));
  });

  // ---------- LOCAL-ONLY telemetry shim. On AWS the device key is unset, so these 404: trackers use MQTT -> IoT Core -> Kinesis. ----------
  app.get('/ingest/assignments', device, wrap(async (_q, res) => {
    const out = [];
    for (const v of await listVehicles()) if (v.status === 'busy') {
      const s = await getShipment(v.tenantId, v.shipmentId);
      out.push({ vehicleId: v.id, lat: v.lat, lng: v.lng, dest: CITIES[s.destination] });
    }
    res.json(out);
  }));
  app.post('/ingest', device, wrap(async (req, res) => {
    const { vehicleId, lat, lng, speedKph = 0, ts } = req.body || {};
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && typeof vehicleId === 'string')) throw new HttpError(400, 'Invalid telemetry');
    const s = await processTelemetry({ repo, svc }, [{ vehicleId, lat, lng, speedKph, ts: Number.isFinite(ts) ? ts : Date.now() }]);
    if (s.invalid) throw new HttpError(404, 'Unknown vehicle');
    res.json({ delivered: s.delivered > 0, stale: s.stale > 0 });
  }));

  // ---------- authenticated ----------
  app.use(authn);
  app.get('/me', wrap(async (req, res) => {
    const t = req.user.tenantId && (await getTenant(req.user.tenantId));
    res.json({ ...req.user, tenantName: t?.name ?? null });
  }));

  const visibleShipments = async (u) =>
    (u.role === 'admin' ? await repo.byType('SHIP') : await repo.query(`T#${u.tenantId}`, 'S#')).map(strip);

  app.get('/shipments', wrap(async (req, res) => {
    const [ships, vehicles] = await Promise.all([visibleShipments(req.user), listVehicles()]);
    const byId = Object.fromEntries(vehicles.map((v) => [v.id, v]));
    res.json(ships.map((s) => {
      const v = s.status === 'in_transit' && byId[s.vehicleId];
      return { ...s, vehicleName: v ? v.name : undefined, remainingKm: v ? Math.round(km([v.lat, v.lng], CITIES[s.destination])) : undefined };
    }));
  }));
  app.post('/shipments', wrap(async (req, res) => {
    // Customers can ONLY create for their own tenant; any tenantId in the body is ignored.
    const tid = req.user.role === 'admin' ? req.body?.tenantId : req.user.tenantId;
    if (!tid) throw new HttpError(400, 'tenantId is required');
    res.status(201).json(await createShipment(tid, req.body || {}, req.user.email));
  }));
  app.patch('/shipments/:tid/:id', adminOnly, wrap(async (req, res) => {
    const { vehicleId, status } = req.body || {};
    if (vehicleId) return res.json(await assign(req.params.tid, req.params.id, vehicleId));
    if (status === 'cancelled') {
      const s = await getShipment(req.params.tid, req.params.id);
      if (s.status !== 'requested') throw new HttpError(409, `Cannot cancel a ${s.status} shipment`);
      await repo.put({ ...s, status: 'cancelled' });
      return res.json(strip({ ...s, status: 'cancelled' }));
    }
    throw new HttpError(400, 'Provide vehicleId or status=cancelled');
  }));

  app.get('/fleet/live', wrap(async (req, res) => {
    const vs = await listVehicles();
    if (req.user.role === 'admin') return res.json(vs);
    res.json(vs.filter((v) => v.status === 'busy' && v.tenantId === req.user.tenantId).map(publicVehicle));
  }));
  app.get('/dashboard', wrap(async (req, res) => {
    const ships = await visibleShipments(req.user);
    const count = (st) => ships.filter((s) => s.status === st).length;
    const out = { requested: count('requested'), inTransit: count('in_transit'), delivered: count('delivered') };
    if (req.user.role === 'admin') {
      const vs = await listVehicles();
      Object.assign(out, { vehiclesTotal: vs.length, vehiclesBusy: vs.filter((v) => v.status === 'busy').length, customers: (await repo.query('TENANT')).length });
    }
    res.json(out);
  }));

  // ---------- admin ----------
  app.get('/vehicles', adminOnly, wrap(async (_q, res) => res.json(await listVehicles())));
  app.post('/vehicles', adminOnly, wrap(async (req, res) => {
    const { name, plate, depot } = req.body || {};
    if (!name || !plate || !CITIES[depot]) throw new HttpError(400, 'name, plate and a known depot are required');
    const id = `V${randomUUID().slice(0, 6)}`, [lat, lng] = CITIES[depot];
    const v = { PK: 'FLEET', SK: `V#${id}`, id, name, plate, depot, status: 'idle', lat, lng, speedKph: 0, shipmentId: null, tenantId: null, updatedAt: nowIso() };
    await repo.put(v);
    res.status(201).json(strip(v));
  }));
  app.get('/tenants', adminOnly, wrap(async (_q, res) => res.json((await repo.query('TENANT')).map(strip))));
  app.post('/tenants', adminOnly, wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!id) throw new HttpError(400, 'name is required');
    if (await getTenant(id)) throw new HttpError(409, 'Customer already exists');
    const t = { PK: 'TENANT', SK: `T#${id}`, id, name, createdAt: nowIso() };
    await repo.put(t);
    res.status(201).json(strip(t));
  }));
  app.post('/tenants/:tid/users', adminOnly, wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'A valid email is required');
    if (!(await getTenant(req.params.tid))) throw new HttpError(404, 'Customer not found');
    await auth.createUser({ email, password: req.body?.password, tenantId: req.params.tid });
    res.status(201).json({ email, tenantId: req.params.tid });
  }));
  app.post('/admin/seed', adminOnly, wrap(async (_q, res) => res.json(await seed())));
  // Athena is asynchronous: start returns an id, the client polls. A Lambda should never block on a query.
  app.post('/reports/utilization', adminOnly, wrap(async (_q, res) => res.status(202).json(await svc.reports.start())));
  app.get('/reports/:id', adminOnly, wrap(async (req, res) => res.json(await svc.reports.get(req.params.id))));

  app.use((_q, _r, next) => next(new HttpError(404, 'Not found')));
  app.use((err, _q, res, _n) => {
    if (!(err instanceof HttpError)) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Internal error' });
  });
  return app;
}

export async function createApp(env = process.env) {
  return buildApp(createDeps(env));
}
