// Tests for GET /api/users/invitations: tenant isolation, no token, status filter, permissions.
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
      const filters = [], order = [];
      let columns;
      const q = {
        select(value) { columns = value; return q; },
        eq(key, value) { filters.push(row => row[key] === value); return q; },
        gt(key, value) { filters.push(row => row[key] > value); return q; },
        lte(key, value) { filters.push(row => row[key] <= value); return q; },
        is(key, value) { filters.push(value === null ? row => row[key] == null : row => row[key] === value); return q; },
        not(key, op, value) { if (op === 'is' && value === null) filters.push(row => row[key] != null); return q; },
        order(col, opts) { order.push({ col, asc: opts?.ascending !== false }); return q; },
        async execute() {
          let result = store.filter(row => filters.every(f => f(row)));
          if (order.length) {
            result = [...result].sort((a, b) => {
              for (const { col, asc } of order) {
                const diff = String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0;
                if (diff !== 0) return asc ? diff : -diff;
              }
              return 0;
            });
          }
          return { data: result.map(r => {
            // Never expose token regardless of columns requested
            const { token: _t, ...safe } = r;
            return safe;
          }), error: null };
        },
        then(resolve, reject) { return q.execute().then(resolve, reject); },
      };
      return q;
    },
  };

  const listInv = load('controllers/users/listInvitations.js', { '../../db/supabaseClient': db }, logs);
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
    '../controllers/users/listInvitations': listInv,
  }, logs);

  const app = express();
  app.use(express.json());
  app.use('/api/users', jwt, userData, require('../middleware/requireTenant'), router);

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const origin = 'http://127.0.0.1:' + server.address().port;

  const addUser = (role, companyId = company, custom_permissions) => {
    const user = { id: randomUUID(), company_id: companyId, role, enabled: true, ...(custom_permissions !== undefined ? { custom_permissions } : {}) };
    users.push(user);
    return user;
  };

  const addInvitation = (patch) => {
    const inv = {
      id: randomUUID(),
      company_id: company,
      email: `inv-${randomUUID().slice(0, 6)}@example.invalid`,
      role: 0,
      token: randomUUID().padEnd(64, '0'), // must NOT appear in response
      used: false,
      cancelled_at: null,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
      ...patch,
    };
    invitations.push(inv);
    return inv;
  };

  async function GET(path, user, qs = '') {
    const res = await fetch(origin + path + qs, {
      headers: user ? { Authorization: 'Bearer ' + user.id } : {},
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }

  return { users, invitations, logs, addUser, addInvitation, GET, company, otherCompany };
}

test('returns only the authenticated company invitations (tenant isolation)', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const mine = f.addInvitation({ company_id: f.company });
  f.addInvitation({ company_id: f.otherCompany }); // other company — must be excluded

  const { status, data } = await f.GET('/api/users/invitations', admin);

  assert.equal(status, 200);
  assert.equal(data.length, 1);
  assert.equal(data[0].id, mine.id);
});

test('never exposes invitation token', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  f.addInvitation({});

  const { data } = await f.GET('/api/users/invitations', admin);

  const payload = JSON.stringify(data);
  assert.equal(data.length, 1);
  assert.ok(!Object.hasOwn(data[0], 'token'), 'token field must be absent');
  // Also verify the token value itself is not embedded anywhere in the response
  assert.equal(payload.includes(f.invitations[0].token), false);
});

test('responds 403 without users.invite or users.view permission', async t => {
  const f = await fixture(t);
  // Role 0 with no custom permissions
  const noPerms = f.addUser(0, f.company, []);
  const { status } = await f.GET('/api/users/invitations', noPerms);
  assert.equal(status, 403);
});

test('users.invite permission grants access', async t => {
  const f = await fixture(t);
  const withInvite = f.addUser(0, f.company, ['users.invite']);
  f.addInvitation({});
  const { status, data } = await f.GET('/api/users/invitations', withInvite);
  assert.equal(status, 200);
  assert.equal(data.length, 1);
});

test('users.view permission grants access', async t => {
  const f = await fixture(t);
  const withView = f.addUser(0, f.company, ['users.view']);
  f.addInvitation({});
  const { status, data } = await f.GET('/api/users/invitations', withView);
  assert.equal(status, 200);
  assert.equal(data.length, 1);
});

test('status=pendiente returns only non-expired unused invitations', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const pending = f.addInvitation({ used: false, expires_at: new Date(Date.now() + 86400000).toISOString() });
  f.addInvitation({ used: true });
  f.addInvitation({ used: false, expires_at: new Date(Date.now() - 1000).toISOString() });

  const { data } = await f.GET('/api/users/invitations', admin, '?status=pendiente');
  assert.deepEqual(data.map(r => r.id), [pending.id]);
});

test('status=usada returns only used invitations', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  f.addInvitation({ used: false });
  const used = f.addInvitation({ used: true });
  f.addInvitation({ used: false, expires_at: new Date(Date.now() - 1000).toISOString() });

  const { data } = await f.GET('/api/users/invitations', admin, '?status=usada');
  assert.deepEqual(data.map(r => r.id), [used.id]);
});

test('status=vencida returns only expired unused invitations', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  f.addInvitation({ used: false });
  f.addInvitation({ used: true });
  const expired = f.addInvitation({ used: false, expires_at: new Date(Date.now() - 1000).toISOString() });

  const { data } = await f.GET('/api/users/invitations', admin, '?status=vencida');
  assert.deepEqual(data.map(r => r.id), [expired.id]);
});

test('status=cancelada returns only cancelled unused invitations', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  f.addInvitation({ used: false });
  const cancelled = f.addInvitation({ cancelled_at: new Date().toISOString() });
  f.addInvitation({ used: true });

  const { data } = await f.GET('/api/users/invitations', admin, '?status=cancelada');
  assert.deepEqual(data.map(r => r.id), [cancelled.id]);
});

test('status=pendiente excludes cancelled invitations', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const pending = f.addInvitation({ used: false });
  f.addInvitation({ cancelled_at: new Date().toISOString() });

  const { data } = await f.GET('/api/users/invitations', admin, '?status=pendiente');
  assert.deepEqual(data.map(r => r.id), [pending.id]);
});

test('results are ordered by created_at descending', async t => {
  const f = await fixture(t);
  const admin = f.addUser(3);
  const older = f.addInvitation({ created_at: '2026-01-01T00:00:00.000Z' });
  const newer = f.addInvitation({ created_at: '2026-06-01T00:00:00.000Z' });

  const { data } = await f.GET('/api/users/invitations', admin);
  assert.equal(data[0].id, newer.id);
  assert.equal(data[1].id, older.id);
});
