// Fake GPS trackers: asks the API which trucks are on a job, moves each toward its destination, posts telemetry.
import { km } from '../src/cities.js';
const API = process.env.API_URL || 'http://localhost:3001';
const headers = { 'content-type': 'application/json', 'x-device-key': process.env.DEVICE_KEY || 'dev-device-key' };
const STEP_KM = Number(process.env.STEP_KM || 90), EVERY_MS = Number(process.env.EVERY_MS || 3000);

async function tick() {
  const r = await fetch(`${API}/ingest/assignments`, { headers });
  if (!r.ok) return console.error('assignments failed', r.status);
  for (const v of await r.json()) {
    const d = km([v.lat, v.lng], v.dest), f = Math.min(1, STEP_KM / Math.max(d, 1));
    const body = { vehicleId: v.vehicleId, lat: v.lat + (v.dest[0] - v.lat) * f, lng: v.lng + (v.dest[1] - v.lng) * f,
      speedKph: 82 + Math.round(Math.random() * 8) };
    const p = await (await fetch(`${API}/ingest`, { method: 'POST', headers, body: JSON.stringify(body) })).json();
    console.log(v.vehicleId, `${Math.round(d)}km left`, p.delivered ? 'DELIVERED' : '');
  }
}
if (process.argv[1].endsWith('simulator.js')) { setInterval(() => tick().catch(console.error), EVERY_MS); tick().catch(console.error); }
export { tick };
