// Tests for inviteUser email behavior: send success (201) and send failure (202).
// DB, email service and Auth0 are all doubled; no real services or .env required.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path'), vm = require('node:vm'), express = require('express');

function load(file, overrides, logs) {
  const filename = path.resolve(__dirname, '..', file), actual = createRequire(filename), module = { exports: {} };
  vm.runInNewContext(readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    process: {
      env: {
        FRONTEND_URL: 'https://frontend.example.invalid',
        AUTH0_DOMAIN: 'auth.example.invalid',
        AUTH0_M2M_CLIENT_ID: 'synthetic',
        AUTH0_M2M_CLIENT_SECRET: 'synthetic',
        RESEND_API_KEY: 'synthetic-key',
        EMAIL_FROM: 'noreply@example.invalid',
      },
    },
    console: { error: (...args) => logs.push(args) },
    require: name => Object.hasOwn(overrides, name) ? overrides[name] : actual(name),
  }, { filename });
  return module.exports;
}

async function fixture(t, { emailFault = false } = {}) {
  const companyId = randomUUID();
  const users = [], invitations = [], logs = [];
  const companiesStore = [{ id: companyId, name: 'Empresa Demo SA' }];
  const faults = { email: emailFault };

  const db = {
    from(table) {
      const stores = { users, invitations, companies: companiesStore };
      assert.ok(Object.hasOwn(stores, table), `Tabla inesperada: ${table}`);
      const store = stores[table];
      const filters = [];
      let inserted, columns;
      const q = {
        select(value) { columns = value; return q; },
        insert(value) { inserted = Array.isArray(value) ? value : [value]; return q; },
        eq(key, value) { filters.push(row => row[key] === value); return q; },
        async execute(single) {
          let result;
          if (inserted) {
            result = inserted.map(row => ({
              id: randomUUID(), ...row,
              ...(row.expires_at ? { expires_at: new Date(row.expires_at).toISOString() } : {}),
              created_at: new Date().toISOString(),
            }));
            store.push(...result);
          } else {
            result = store.filter(row => filters.every(f => f(row)));
          }
          return { data: single ? (result[0] ?? null) : result, error: null };
        },
        single() { return q.execute(true); },
        maybeSingle() { return q.execute(true); },
        then(resolve, reject) { return q.execute(false).then(resolve, reject); },
      };
      return q;
    },
  };

  const emailService = {
    async sendUserInvitationEmail() {
      if (faults.email) {
        const err = new Error('Resend API error (simulated)');
        err.code = 'ResendApiError';
        throw err;
      }
      return { id: 'synthetic-email-id' };
    },
  };

  const overrides = {
    '../../db/supabaseClient': db,
    '../../services/emailService': emailService,
    axios: {
      async post(url, payload) {
        return { data: url.endsWith('/oauth/token') ? { access_token: 'synthetic' } : { user_id: 'auth0|' + randomUUID() } };
      },
    },
    '../../controllers/notifications': { createNotification: async () => {} },
  };

  const invite = load('controllers/auth/inviteUser.js', overrides, logs);

  const jwt = (req, res, next) => {
    const id = req.headers.authorization?.replace(/^Bearer /, '');
    const actor = users.find(row => row.id === id && row.enabled);
    if (!actor) return res.sendStatus(401);
    req.auth = { sub: actor.id }; next();
  };
  const userData = (req, res, next) => { req.user = users.find(row => row.id === req.auth.sub); next(); };
  const unused = () => { throw new Error('Out of scope'); };

  const router = load('routes/userRoutes.js', {
    '../db/supabaseClient': db,
    '../middleware/checkJwt': jwt,
    '../middleware/userData': userData,
    '../controllers/users/updateRole': unused,
    '../controllers/users/updatePermissions': unused,
    '../controllers/auth/inviteUser': invite,
  }, logs);

  const app = express();
  app.use(express.json());
  app.use('/api/users', jwt, userData, require('../middleware/requireTenant'), router);

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const origin = 'http://127.0.0.1:' + server.address().port;

  const addAdmin = () => {
    const user = { id: randomUUID(), company_id: companyId, role: 3, enabled: true };
    users.push(user);
    return user;
  };

  async function request(route, body, user) {
    const res = await fetch(origin + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: 'Bearer ' + user.id } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
  }

  return { users, invitations, logs, addAdmin, request, faults };
}

test('email sends: responds 201, email.sent=true, no inviteLink in body', async t => {
  const f = await fixture(t, { emailFault: false });
  const admin = f.addAdmin();

  const result = await f.request('/api/users/invite', { email: 'new@example.invalid', role: 0 }, admin);

  assert.equal(result.status, 201);
  assert.equal(result.data?.email?.sent, true, 'email.sent must be true');
  assert.equal(result.data?.inviteLink, undefined, 'inviteLink must be absent when email is sent');
  assert.ok(result.data?.invitation?.id, 'invitation record must be in response');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(f.invitations.length, 1, 'invitation must be persisted');
  // token must not appear in logs
  assert.equal(/\b[0-9a-f]{64}\b/.test(JSON.stringify(f.logs)), false, 'token must not appear in logs');
});

test('email fails: invitation preserved, responds 202, inviteLink present', async t => {
  const f = await fixture(t, { emailFault: true });
  const admin = f.addAdmin();

  const result = await f.request('/api/users/invite', { email: 'new@example.invalid', role: 1 }, admin);

  assert.equal(result.status, 202);
  assert.equal(result.data?.email?.sent, false, 'email.sent must be false');
  assert.match(
    result.data?.inviteLink ?? '',
    /^https:\/\/frontend\.example\.invalid\/login\?token=[0-9a-f]{64}$/,
    'inviteLink must be a valid invite URL',
  );
  assert.ok(result.data?.invitation?.id, 'invitation must still be in response');
  assert.equal(f.invitations.length, 1, 'invitation must be persisted despite email failure');
  // token must not appear in logs
  assert.equal(/\b[0-9a-f]{64}\b/.test(JSON.stringify(f.logs)), false, 'token must not appear in logs');
});
