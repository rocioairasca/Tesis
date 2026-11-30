// Tests for PATCH /api/users/invitations/:id/cancel
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path'), vm = require('node:vm'), express = require('express');

function load(file, overrides, logs = []) {
  const filename = path.resolve(__dirname, '..', file), actual = createRequire(filename), module = { exports: {} };
  vm.runInNewContext(readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    process: { env: { FRONTEND_URL: 'https://frontend.example.invalid' } },
    console: { error: (...args) => logs.push(args) },
    require: name => Object.hasOwn(overrides, name) ? overrides[name] : actual(name),
  }, { filename });
  return module.exports;
}

async function fixture(t) {
  const company = randomUUID(), otherCompany = randomUUID();
  const users = [], invitations = [], logs = [];

  const db = {
    from(table) {
      assert.ok(['users', 'invitations'].includes(table), `Unexpected table: ${table}`);
      const store = table === 'users' ? users : invitations;
      let filters = [], updateData = null;
      let isSingle = false, isMaybe = false;

      const q = {
        select(value) { return q; },
        eq(key, value) { filters.push(row => row[key] === value); return q; },
        is(key, value) { filters.push(value === null ? row => row[key] == null : row => row[key] === value); return q; },
        not(key, op, value) { if (op === 'is' && value === null) filters.push(row => row[key] != null); return q; },
        update(data) { updateData = data; filters = []; return q; },
        single() { isSingle = true; return q; },
        maybeSingle() { isMaybe = true; return q; },
        then(resolve) {
          let rows = store.filter(row => filters.every(f => f(row)));
          if (updateData) {
            rows.forEach(row => Object.assign(row, updateData));
          }
          // Strip token from results
          const safe = rows.map(({ token: _t, ...r }) => r);
          if (isSingle || isMaybe) {
            if (safe.length === 0) return resolve({ data: null, error: null });
            if (safe.length > 1 && isSingle) return resolve({ data: null, error: { message: 'Multiple rows' } });
            return resolve({ data: safe[0], error: null });
          }
          return resolve({ data: safe, error: null });
        },
      };
      return q;
    },
  };

  const cancelInv = load('controllers/users/cancelInvitation.js', { '../../db/supabaseClient': db }, logs);
  const unused = () => {};

  const jwt = (req, res, next) => {
    const id = req.headers.authorization?.replace(/^Bearer /, '');
    const actor = users.find(r => r.id === id && r.enabled);
    if (!actor) return res.sendStatus(401);
    req.auth = { sub: actor.id }; next();
  };
  const userData = (req, res, next) => { req.user = users.find(r => r.id === req.auth.sub); next(); };

  const router = load('routes/userRoutes.js', {
    '../db/supabaseClient': db,
    '../middleware/checkJwt': jwt,
    '../middleware/userData': userData,
    '../controllers/users/updateRole': unused,
    '../controllers/users/updatePermissions': unused,
    '../controllers/auth/inviteUser': unused,
    '../controllers/users/listInvitations': unused,
    '../controllers/users/cancelInvitation': cancelInv,
  }, logs);

  const app = express();
  app.use(express.json());
  app.use('/api/users', jwt, userData, require('../middleware/requireTenant'), router);

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const origin = 'http://127.0.0.1:' + server.address().port;

  const addUser = (role, companyId = company, custom_permissions) => {
    const user = {
      id: randomUUID(), company_id: companyId, role, enabled: true,
      ...(custom_permissions !== undefined ? { custom_permissions } : {}),
    };
    users.push(user);
    return user;
  };

  const addInvitation = (patch = {}) => {
    const inv = {
      id: randomUUID(), company_id: company,
      email: `inv-${randomUUID().slice(0, 6)}@example.invalid`,
      role: 0,
      token: randomUUID().padEnd(64, '0'),
      used: false, cancelled_at: null,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
      ...patch,
    };
    invitations.push(inv);
    return inv;
  };

  const PATCH = async (path, user) => {
    const res = await fetch(origin + path, {
      method: 'PATCH',
      headers: user ? { Authorization: 'Bearer ' + user.id } : {},
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  return { users, invitations, logs, addUser, addInvitation, PATCH, company, otherCompany };
}

// ── Tenant isolation ─────────────────────────────────────────────────────────

test('cannot cancel an invitation from another company', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const otherInv = f.addInvitation({ company_id: f.otherCompany });

  const { status } = await f.PATCH(`/api/users/invitations/${otherInv.id}/cancel`, admin);
  assert.equal(status, 404);
  assert.equal(otherInv.cancelled_at, null, 'other-company invitation must not be mutated');
});

// ── Permission ───────────────────────────────────────────────────────────────

test('403 without users.invite permission', async t => {
  const f = await fixture(t);
  const noPerms = f.addUser(0, f.company, []);
  const inv = f.addInvitation();

  const { status } = await f.PATCH(`/api/users/invitations/${inv.id}/cancel`, noPerms);
  assert.equal(status, 403);
});

test('users.invite permission allows cancellation', async t => {
  const f = await fixture(t);
  const actor = f.addUser(0, f.company, ['users.invite']);
  const inv = f.addInvitation();

  const { status, data } = await f.PATCH(`/api/users/invitations/${inv.id}/cancel`, actor);
  assert.equal(status, 200);
  assert.ok(data.invitation?.cancelled_at, 'cancelled_at must be set');
});

// ── State transitions ────────────────────────────────────────────────────────

test('pending invitation → cancelled (200)', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const inv = f.addInvitation();

  const { status, data } = await f.PATCH(`/api/users/invitations/${inv.id}/cancel`, admin);
  assert.equal(status, 200);
  assert.ok(data.invitation?.cancelled_at, 'cancelled_at must be a truthy timestamp');
  assert.ok(!data.invitation?.token, 'token must not appear in response');
});

test('cancelled invitation: token not in response body', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const inv = f.addInvitation();

  const { data } = await f.PATCH(`/api/users/invitations/${inv.id}/cancel`, admin);
  const payload = JSON.stringify(data);
  assert.equal(payload.includes(inv.token), false, 'token must not appear in cancel response');
});

test('cannot cancel a used invitation (409)', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const used = f.addInvitation({ used: true });

  const { status, data } = await f.PATCH(`/api/users/invitations/${used.id}/cancel`, admin);
  assert.equal(status, 409);
  assert.equal(data.error, 'AlreadyUsed');
});

test('cannot cancel an already-cancelled invitation (409)', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const already = f.addInvitation({ cancelled_at: new Date().toISOString() });

  const { status, data } = await f.PATCH(`/api/users/invitations/${already.id}/cancel`, admin);
  assert.equal(status, 409);
  assert.equal(data.error, 'AlreadyCancelled');
});

test('cannot cancel an expired invitation (409)', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const expired = f.addInvitation({ expires_at: new Date(Date.now() - 1000).toISOString() });

  const { status, data } = await f.PATCH(`/api/users/invitations/${expired.id}/cancel`, admin);
  assert.equal(status, 409);
  assert.equal(data.error, 'Expired');
});

test('cancelling a non-existent invitation returns 404', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);

  const { status } = await f.PATCH(`/api/users/invitations/${randomUUID()}/cancel`, admin);
  assert.equal(status, 404);
});
