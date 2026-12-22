import { createApp } from './app.js';
process.env.DEVICE_KEY ||= 'dev-device-key';
const app = await createApp({ AUTH_MODE: 'local', STORE: 'memory', ...process.env });
const port = process.env.PORT || 3001;
app.listen(port, () => console.log(`Fleet API (local, in-memory) on :${port}  admin@fleet.test/admin123  acme@fleet.test/cust123`));
