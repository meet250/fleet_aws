// Fake trucks. Two transports, same behaviour:
//   TRANSPORT=http (default)  local dev: polls /ingest/assignments, posts /ingest (needs DEVICE_KEY)
//   TRANSPORT=iot             AWS: each truck is an MQTT client with its own X.509 cert, like a real tracker.
//                             Receives its job on fleet/<id>/command, publishes GPS to fleet/<id>/telemetry.
import { readFileSync } from 'node:fs';
import { km } from '../src/cities.js';

const STEP_KM = Number(process.env.STEP_KM || 90), EVERY_MS = Number(process.env.EVERY_MS || 3000);
const move = (pos, dest) => { const d = km(pos, dest), f = Math.min(1, STEP_KM / Math.max(d, 1));
  return { pos: [pos[0] + (dest[0] - pos[0]) * f, pos[1] + (dest[1] - pos[1]) * f], left: d, arrived: d <= STEP_KM }; };
const speed = () => 82 + Math.round(Math.random() * 8);

async function httpTick(API, headers) {
  const r = await fetch(`${API}/ingest/assignments`, { headers });
  if (!r.ok) return console.error('assignments failed', r.status);
  for (const v of await r.json()) {
    const m = move([v.lat, v.lng], v.dest);
    const p = await (await fetch(`${API}/ingest`, { method: 'POST', headers, body: JSON.stringify({ vehicleId: v.vehicleId, lat: m.pos[0], lng: m.pos[1], speedKph: speed() }) })).json();
    console.log(v.vehicleId, `${Math.round(m.left)}km left`, p.delivered ? 'DELIVERED' : '');
  }
}

async function iotMode() {
  const { default: mqtt } = await import('mqtt');
  const dir = process.env.CERT_DIR || './certs', host = process.env.IOT_ENDPOINT;
  if (!host) throw new Error('Set IOT_ENDPOINT (printed by provision-device.js / the IotEndpointAddress stack output)');
  for (const id of (process.env.VEHICLES || 'V1,V2,V3,V4,V5,V6').split(',')) {
    let job = null;
    const c = mqtt.connect(`mqtts://${host}:8883`, { clientId: id, key: readFileSync(`${dir}/${id}.key`), cert: readFileSync(`${dir}/${id}.pem`),
      ca: readFileSync(`${dir}/AmazonRootCA1.pem`), reconnectPeriod: 3000 });
    c.on('connect', () => { console.log(id, 'connected'); c.subscribe(`fleet/${id}/command`, { qos: 1 }); });
    c.on('error', (e) => console.error(id, e.message));
    c.on('message', (_t, payload) => {                // retained: a truck that connects late still gets its current job
      if (!payload.length) { job = null; return; }
      const cmd = JSON.parse(payload.toString());
      if (cmd.type === 'dispatch') { job = { pos: cmd.origin, dest: cmd.destination }; console.log(id, 'job', cmd.shipmentId); }
    });
    setInterval(() => {
      if (!job || !c.connected) return;
      const m = move(job.pos, job.dest); job.pos = m.pos;
      c.publish(`fleet/${id}/telemetry`, JSON.stringify({ lat: m.pos[0], lng: m.pos[1], speedKph: speed(), ts: Date.now() }), { qos: 1 });
      if (m.arrived) job = null;                       // the cloud confirms delivery and clears the retained command
    }, EVERY_MS);
  }
}

if (process.argv[1].endsWith('simulator.js')) {
  if (process.env.TRANSPORT === 'iot') await iotMode();
  else {
    const API = process.env.API_URL || 'http://localhost:3001', headers = { 'content-type': 'application/json', 'x-device-key': process.env.DEVICE_KEY || 'dev-device-key' };
    setInterval(() => httpTick(API, headers).catch(console.error), EVERY_MS); httpTick(API, headers).catch(console.error);
  }
}
