import { useCallback, useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { api, hasToken, loadConfig, login, logout } from './api.js';

const LABEL = { requested: 'Requested', in_transit: 'In transit', delivered: 'Delivered', cancelled: 'Cancelled' };
const Pill = ({ s }) => <span className={`pill ${s}`}>{LABEL[s]}</span>;

export default function App() {
  const [me, setMe] = useState(null), [ready, setReady] = useState(false);
  useEffect(() => { (hasToken() ? api('/me').then(setMe).catch(() => {}) : Promise.resolve()).finally(() => setReady(true)); }, []);
  if (!ready) return null;
  return me ? <Shell me={me} /> : <Login onDone={() => api('/me').then(setMe)} />;
}

function Login({ onDone }) {
  const [f, setF] = useState({ email: '', password: '', newPassword: '' }), [err, setErr] = useState(''), [needNew, setNeedNew] = useState(false), [cfg, setCfg] = useState({});
  useEffect(() => { loadConfig().then(setCfg); }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function submit(e) {
    e.preventDefault(); setErr('');
    try { await login(f.email.trim().toLowerCase(), f.password, f.newPassword); await onDone(); }
    catch (x) { setErr(x.message); if (x.code === 'NEW_PASSWORD') setNeedNew(true); }
  }
  return (
    <main className="login">
      <form onSubmit={submit}>
        <h1>Waybill</h1>
        <p className="muted">Interstate delivery operations. Sign in to see where your freight is.</p>
        <label>Email<input type="email" value={f.email} onChange={set('email')} autoFocus required /></label>
        <label>Password<input type="password" value={f.password} onChange={set('password')} required /></label>
        {needNew && <label>New password<input type="password" value={f.newPassword} onChange={set('newPassword')} minLength={8} required /></label>}
        {err && <p className="err" role="alert">{err}</p>}
        <button className="primary">{needNew ? 'Set password and sign in' : 'Sign in'}</button>
        {cfg.mode === 'local' && <p className="hint">Local demo accounts: admin@fleet.test / admin123, acme@fleet.test / cust123</p>}
      </form>
    </main>
  );
}

function useLive() {
  const [d, setD] = useState({ ships: [], live: [], dash: {} }), [err, setErr] = useState('');
  const load = useCallback(async () => {
    try {
      const [ships, live, dash] = await Promise.all([api('/shipments'), api('/fleet/live'), api('/dashboard')]);
      setD({ ships, live, dash }); setErr('');
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, [load]);
  return { ...d, err, reload: load };
}

function Shell({ me }) {
  const admin = me.role === 'admin', data = useLive();
  const [tab, setTab] = useState('ops'), [cities, setCities] = useState({}), [mode, setMode] = useState('local'), [note, setNote] = useState(null);
  useEffect(() => { api('/cities').then(setCities); loadConfig().then((c) => setMode(c.mode)); }, []);
  const act = async (fn, ok) => {
    try { await fn(); setNote({ ok: true, t: ok }); data.reload(); return true; } catch (e) { setNote({ ok: false, t: e.message }); return false; }
  };
  const tabs = admin ? [['ops', 'Operations'], ['new', 'New shipment'], ['fleet', 'Fleet'], ['customers', 'Customers']] : [['ops', 'My shipments'], ['new', 'New shipment']];
  return (
    <div className="shell">
      <aside>
        <h1>Waybill</h1>
        <nav>{tabs.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => { setTab(k); setNote(null); }}>{l}</button>)}</nav>
        <div className="who"><strong>{admin ? 'Dispatch' : me.tenantName}</strong><span>{me.email}</span>
          <button onClick={() => { logout(); location.reload(); }}>Sign out</button></div>
      </aside>
      <main>
        {data.err && <p className="err" role="alert">Can't reach the API: {data.err}</p>}
        {note && <p className={note.ok ? 'ok' : 'err'} role="status">{note.t}</p>}
        {tab === 'ops' && <Ops {...{ admin, data, cities, act }} />}
        {tab === 'new' && <NewShipment {...{ admin, cities, act, setTab }} />}
        {tab === 'fleet' && admin && <Fleet {...{ cities, act, vehicles: data.live }} />}
        {tab === 'customers' && admin && <Customers {...{ act, mode }} />}
      </main>
    </div>
  );
}

function Ops({ admin, data, cities, act }) {
  const { ships, live, dash } = data;
  const stat = (n, l) => <div><b>{n ?? 0}</b><span>{l}</span></div>;
  return (<>
    <header><h2>{admin ? 'Operations' : 'My shipments'}</h2>
      {admin && !ships.length && <button className="primary" onClick={() => act(() => api('/admin/seed', { method: 'POST' }), 'Demo data loaded. Start the simulator to move the trucks.')}>Load demo data</button>}</header>
    <section className="stats">{stat(dash.requested, 'Awaiting dispatch')}{stat(dash.inTransit, 'In transit')}{stat(dash.delivered, 'Delivered')}
      {admin && <>{stat(`${dash.vehiclesBusy ?? 0}/${dash.vehiclesTotal ?? 0}`, 'Trucks on the road')}{stat(dash.customers, 'Customers')}</>}</section>
    <FleetMap live={live} ships={ships} cities={cities} />
    {!ships.length ? <p className="empty">{admin ? 'No shipments yet. Load the demo data or create one under New shipment.' : 'No shipments yet. Request one under New shipment.'}</p>
      : <Shipments {...{ ships, admin, vehicles: live, act }} />}
  </>);
}

function FleetMap({ live, ships, cities }) {
  const el = useRef(), map = useRef(), layer = useRef();
  useEffect(() => {
    map.current = L.map(el.current).setView([38.5, -96], 4);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors', maxZoom: 8 }).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => map.current.remove();
  }, []);
  useEffect(() => {
    const g = layer.current; g.clearLayers();
    ships.filter((s) => s.status === 'in_transit' && cities[s.origin]).forEach((s) =>
      L.polyline([cities[s.origin], cities[s.destination]], { color: '#8794a3', weight: 2, dashArray: '6 6' }).addTo(g));
    live.forEach((v) => L.circleMarker([v.lat, v.lng], { radius: 8, weight: 2, color: '#17202a', fillOpacity: 1,
      fillColor: v.shipmentId ? '#f2a900' : '#9aa7b4' }).bindTooltip(`${v.name}${v.shipmentId ? `, ${v.speedKph} km/h` : ', idle'}`).addTo(g));
  }, [live, ships, cities]);
  return <div ref={el} className="map" aria-label="Live fleet map" />;
}

function Shipments({ ships, admin, vehicles, act }) {
  const [pick, setPick] = useState({});
  const idle = vehicles.filter((v) => v.status === 'idle');
  return (
    <div className="scroll"><table>
      <thead><tr><th>Shipment</th>{admin && <th>Customer</th>}<th>Route</th><th>Load</th><th>Status</th><th>Truck</th>{admin && <th></th>}</tr></thead>
      <tbody>{ships.map((s) => (
        <tr key={s.id}>
          <td>{s.id}</td>{admin && <td>{s.tenantId}</td>}
          <td>{s.origin} to {s.destination}</td>
          <td>{s.description || 'General freight'}, {s.weightKg.toLocaleString()} kg</td>
          <td><Pill s={s.status} /></td>
          <td>{s.vehicleName ? `${s.vehicleName}, ${s.remainingKm?.toLocaleString()} km left` : s.status === 'delivered' ? 'Delivered' : ''}</td>
          {admin && <td className="act">{s.status === 'requested' && <>
            <select aria-label="Choose truck" value={pick[s.id] || ''} onChange={(e) => setPick({ ...pick, [s.id]: e.target.value })}>
              <option value="">Choose truck</option>{idle.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.depot})</option>)}</select>
            <button disabled={!pick[s.id]} onClick={() => act(() => api(`/shipments/${s.tenantId}/${s.id}`, { method: 'PATCH', body: { vehicleId: pick[s.id] } }), `${s.id} dispatched.`)}>Dispatch</button>
            <button onClick={() => act(() => api(`/shipments/${s.tenantId}/${s.id}`, { method: 'PATCH', body: { status: 'cancelled' } }), `${s.id} cancelled.`)}>Cancel</button></>}</td>}
        </tr>))}</tbody>
    </table></div>
  );
}

function NewShipment({ admin, cities, act, setTab }) {
  const names = Object.keys(cities), [tenants, setTenants] = useState([]);
  const [f, setF] = useState({ origin: 'Chicago', destination: 'Dallas', description: '', weightKg: 1000, tenantId: '' });
  useEffect(() => { if (admin) api('/tenants').then((t) => { setTenants(t); setF((x) => ({ ...x, tenantId: t[0]?.id || '' })); }); }, [admin]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const city = (k) => <select value={f[k]} onChange={set(k)}>{names.map((n) => <option key={n}>{n}</option>)}</select>;
  return (<>
    <header><h2>New shipment</h2></header>
    <form className="form" onSubmit={async (e) => { e.preventDefault(); if (await act(() => api('/shipments', { method: 'POST', body: { ...f, weightKg: Number(f.weightKg) } }), 'Shipment requested.')) setTab('ops'); }}>
      {admin && <label>Customer<select value={f.tenantId} onChange={set('tenantId')} required>{tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
      <label>Pick up from{city('origin')}</label><label>Deliver to{city('destination')}</label>
      <label>What is being shipped<input value={f.description} onChange={set('description')} maxLength={200} placeholder="Pallets of canned goods" /></label>
      <label>Weight in kg<input type="number" min="1" max="20000" value={f.weightKg} onChange={set('weightKg')} required /></label>
      <button className="primary">Request shipment</button>
    </form></>);
}

function Fleet({ vehicles, cities, act }) {
  const [f, setF] = useState({ name: '', plate: '', depot: 'Chicago' });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (<>
    <header><h2>Fleet</h2></header>
    <form className="form inline" onSubmit={async (e) => { e.preventDefault(); if (await act(() => api('/vehicles', { method: 'POST', body: f }), 'Truck added.')) setF({ name: '', plate: '', depot: f.depot }); }}>
      <label>Name<input value={f.name} onChange={set('name')} required /></label><label>Plate<input value={f.plate} onChange={set('plate')} required /></label>
      <label>Home depot<select value={f.depot} onChange={set('depot')}>{Object.keys(cities).map((c) => <option key={c}>{c}</option>)}</select></label>
      <button className="primary">Add truck</button></form>
    <div className="scroll"><table><thead><tr><th>Truck</th><th>Plate</th><th>Depot</th><th>Status</th><th>Speed</th></tr></thead>
      <tbody>{vehicles.map((v) => <tr key={v.id}><td>{v.name}</td><td>{v.plate}</td><td>{v.depot}</td><td>{v.status === 'busy' ? `On ${v.shipmentId}` : 'Idle'}</td><td>{v.speedKph} km/h</td></tr>)}</tbody></table></div></>);
}

function Customers({ act, mode }) {
  const [tenants, setTenants] = useState([]), [name, setName] = useState(''), [u, setU] = useState({ tid: '', email: '', password: '' });
  const load = () => api('/tenants').then((t) => { setTenants(t); setU((x) => ({ ...x, tid: x.tid || t[0]?.id || '' })); });
  useEffect(() => { load(); }, []);
  return (<>
    <header><h2>Customers</h2></header>
    <form className="form inline" onSubmit={async (e) => { e.preventDefault(); if (await act(() => api('/tenants', { method: 'POST', body: { name } }), 'Customer created.')) { setName(''); load(); } }}>
      <label>Company name<input value={name} onChange={(e) => setName(e.target.value)} required /></label><button className="primary">Create customer</button></form>
    <form className="form inline" onSubmit={(e) => { e.preventDefault(); act(() => api(`/tenants/${u.tid}/users`, { method: 'POST', body: { email: u.email, password: u.password || undefined } }),
      mode === 'local' ? 'Login created.' : 'Invitation sent. They get a temporary password by email.'); }}>
      <label>Customer<select value={u.tid} onChange={(e) => setU({ ...u, tid: e.target.value })}>{tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      <label>Their email<input type="email" value={u.email} onChange={(e) => setU({ ...u, email: e.target.value })} required /></label>
      {mode === 'local' && <label>Password<input value={u.password} onChange={(e) => setU({ ...u, password: e.target.value })} placeholder="welcome123" /></label>}
      <button className="primary">Invite user</button></form>
    <div className="scroll"><table><thead><tr><th>Customer</th><th>ID</th></tr></thead><tbody>{tenants.map((t) => <tr key={t.id}><td>{t.name}</td><td>{t.id}</td></tr>)}</tbody></table></div></>);
}
