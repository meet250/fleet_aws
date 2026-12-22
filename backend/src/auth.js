import jwt from 'jsonwebtoken';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { CognitoIdentityProviderClient, AdminCreateUserCommand, AdminAddUserToGroupCommand } from '@aws-sdk/client-cognito-identity-provider';
import { HttpError } from './errors.js';

// One place that turns verified claims into an app user (used by REST and WebSocket $connect).
export function userFromClaims(c) {
  const g = c['cognito:groups'] || [];
  const role = g.includes('admin') ? 'admin' : g.includes('customer') ? 'customer' : null;
  if (!role) throw new HttpError(403, 'No role assigned');
  if (role === 'customer' && !c['custom:tenantId']) throw new HttpError(403, 'No customer assigned');
  return { sub: c.sub, email: c.email, role, tenantId: c['custom:tenantId'] };
}

// Both providers yield the SAME claim shape as a Cognito ID token:
//   sub, email, cognito:groups[], custom:tenantId
// so the app has exactly one authorization code path.

export function localAuth({ secret = 'dev-only-secret', users }) {
  const db = new Map(users.map((u) => [u.email, u]));
  return {
    login(email, password) {
      const u = db.get(email);
      if (!u || u.password !== password) return null;
      return jwt.sign({ sub: u.email, email: u.email, 'cognito:groups': [u.role],
        ...(u.tenantId && { 'custom:tenantId': u.tenantId }) }, secret, { expiresIn: '8h' });
    },
    verify: async (token) => jwt.verify(token, secret),
    async createUser({ email, password, tenantId }) {
      if (db.has(email)) throw new HttpError(409, 'User already exists');
      db.set(email, { email, password: password || 'welcome123', role: 'customer', tenantId });
    },
  };
}

export function cognitoAuth({ userPoolId, clientId }) {
  const verifier = CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: 'id' });
  const idp = new CognitoIdentityProviderClient({});
  return {
    verify: (token) => verifier.verify(token),
    async createUser({ email, tenantId }) {
      try {
        await idp.send(new AdminCreateUserCommand({
          UserPoolId: userPoolId, Username: email, DesiredDeliveryMediums: ['EMAIL'],
          UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' },
            { Name: 'custom:tenantId', Value: tenantId }],
        }));
      } catch (e) {
        if (e.name === 'UsernameExistsException') throw new HttpError(409, 'User already exists');
        throw e;
      }
      await idp.send(new AdminAddUserToGroupCommand({ UserPoolId: userPoolId, Username: email, GroupName: 'customer' }));
    },
  };
}
