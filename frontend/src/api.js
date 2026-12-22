import { CognitoUserPool, CognitoUser, AuthenticationDetails } from 'amazon-cognito-identity-js';

// config.json is the ONLY thing that differs between local and AWS (CDK writes it at deploy time).
let cfg, pendingUser, token = sessionStorage.getItem('token');
export const loadConfig = async () => (cfg ||= await (await fetch('/config.json')).json());
export const hasToken = () => !!token;
export function logout() { token = null; sessionStorage.removeItem('token'); }
const save = (t) => { token = t; sessionStorage.setItem('token', t); };

export async function login(email, password, newPassword) {
  const c = await loadConfig();
  if (c.mode === 'local') {
    const r = await fetch(`${c.apiUrl}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    return save(j.token);
  }
  return new Promise((resolve, reject) => {
    const done = (session) => { save(session.getIdToken().getJwtToken()); resolve(); };
    const fail = (e) => reject(new Error(e.message || 'Sign-in failed'));
    if (pendingUser && newPassword) return pendingUser.completeNewPasswordChallenge(newPassword, {}, { onSuccess: done, onFailure: fail });
    const user = new CognitoUser({ Username: email, Pool: new CognitoUserPool({ UserPoolId: c.userPoolId, ClientId: c.clientId }) });
    user.authenticateUser(new AuthenticationDetails({ Username: email, Password: password }), {
      onSuccess: done, onFailure: fail,
      newPasswordRequired: () => { pendingUser = user; reject(Object.assign(new Error('Choose a new password to finish signing in.'), { code: 'NEW_PASSWORD' })); },
    });
  });
}

export async function api(path, { method = 'GET', body } = {}) {
  const c = await loadConfig();
  const r = await fetch(c.apiUrl + path, { method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { logout(); location.reload(); }
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

// Live push over API Gateway WebSocket. Auto-reconnects with backoff (API Gateway drops sockets after 2h / 10min idle).
export function connectLive(onMessage, onStatus) {
  let ws, closed = false, tries = 0, timer;
  const open = async () => {
    const c = await loadConfig();
    if (!c.wsUrl || !token || closed) return onStatus(false);
    ws = new WebSocket(`${c.wsUrl}?token=${encodeURIComponent(token)}`);
    ws.onopen = () => { tries = 0; onStatus(true); };
    ws.onmessage = (e) => { try { onMessage(JSON.parse(e.data)); } catch { /* ignore malformed */ } };
    ws.onclose = () => { onStatus(false); if (!closed) timer = setTimeout(open, Math.min(30000, 1000 * 2 ** tries++)); };
  };
  open();
  return () => { closed = true; clearTimeout(timer); ws?.close(); };
}
