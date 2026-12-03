const { test } = require('node:test');
const assert = require('node:assert/strict');
const economy = require('../services/economyDashboard');
const { setup, uid, A, B, CAMPAIGN, OTHER_CAMPAIGN, SOY, CORN, LOT, economicReader, harvestOnly } = require('./economy.fixture');
const run = (pool, user = harvestOnly, query = {}) => economy.summary(pool, { user, query: { campaign_id: CAMPAIGN, ...query } });

test('GET summary exige autenticación y harvest.view, devuelve no-store y propaga errores', async () => {
  const vm = require('node:vm'), fs = require('node:fs');
  const registrations = [], calls = [], pool = {};
  const jwt = () => {}, userData = () => {}, permission = () => {};
  const mocks = {
    express: { Router: () => ({ get: (...args) => registrations.push(args) }) },
    '../db/supabaseClient': { pool }, '../middleware/checkJwt': jwt,
    '../middleware/userData': userData, '../middleware/requirePermission': key => { assert.equal(key, 'harvest.view'); return permission; },
    '../constants/permissions': { PERMISSIONS: { HARVEST_VIEW: 'harvest.view' } },
    '../services/economyDashboard': {
      summary: async (...args) => { calls.push(args); return { totals: {} }; },
      byCrop: async (...args) => { calls.push(args); return { lots: [] }; },
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../routes/economy'), 'utf8'), { require: key => { assert.ok(key in mocks); return mocks[key]; }, module: { exports: {} } });
  const [path, auth, session, guard, handler] = registrations[0];
  assert.equal(path, '/summary'); assert.equal(auth, jwt); assert.equal(session, userData); assert.equal(guard, permission);
  assert.equal(registrations[1][0], '/campaigns');
  for (const registration of registrations) {
    assert.equal(registration[1], jwt); assert.equal(registration[2], userData); assert.equal(registration[3], permission);
  }
  let cache, response;
  const res = { set: (key, value) => { cache = [key, value]; return res; }, json: value => { response = value; } };
  const req = { user: harvestOnly, query: { campaign_id: CAMPAIGN } };
  await handler(req, res, error => { throw error; });
  assert.deepEqual(cache, ['Cache-Control', 'no-store']); assert.equal(response.totals != null, true);
  assert.equal(calls[0][0], pool); assert.equal(calls[0][1].user, harvestOnly); assert.equal(calls[0][1].query, req.query);
  const failure = new Error('database'); let forwarded;
  mocks['../services/economyDashboard'].summary = async () => { throw failure; };
  await handler(req, res, error => { forwarded = error; }); assert.equal(forwarded, failure);
  const cropRoute = registrations.find(route => route[0] === '/by-crop');
  assert.ok(cropRoute);
  await cropRoute[4]({ user: harvestOnly, query: { campaign_id: CAMPAIGN, crop_id: SOY, company_id: B } }, res, error => { throw error; });
  const cropCall = calls.at(-1);
  assert.equal(cropCall[0], pool); assert.equal(cropCall[1].user, harvestOnly);
  assert.equal(cropCall[1].campaignId, CAMPAIGN); assert.equal(cropCall[1].cropId, SOY);
  assert.equal(Object.hasOwn(cropCall[1], 'company_id'), false);
  assert.deepEqual(cache, ['Cache-Control', 'no-store']); assert.deepEqual(response.lots, []);
  mocks['../services/economyDashboard'].byCrop = async () => { throw failure; };
  forwarded = null;
  await cropRoute[4](req, res, error => { forwarded = error; }); assert.equal(forwarded, failure);
});

test('summary agrupa todo por crop_id, pondera rendimiento y no duplica subdivisiones ni pagina', async () => {
  const f = await setup();
  try {
    await f.lot(1, 'L1', 40); await f.sub(1, 1, 'S1', 10); await f.sub(2, 1, 'S2', 30);
    await f.cycle(1, 1, { subN: 1, area: 10 }); await f.cycle(2, 1, { subN: 2, area: 30 });
    await f.record(1, 1, { subN: 1, kg: 100000, ha: 10, cycleN: 1 });
    await f.record(2, 1, { subN: 2, kg: 30000, ha: 30, cycleN: 2 });
    await f.lot(2, 'L2', 20); await f.cycle(3, 2, { crop: CORN, area: 20 });
    await f.record(3, 2, { crop: CORN, kg: 20000, ha: 20, cycleN: 3 });
    await f.snapshot(1, 1, { lines: [{ amount: '0.123456' }], targets: [{ lotN: 1, subN: 1 }] });
    await f.snapshot(2, 2, { lines: [{ amount: '0.000001' }], targets: [{ lotN: 1, subN: 2 }] });
    for (let n = 4; n <= 105; n++) { await f.lot(n, `L${n}`, 1); await f.cycle(n, n, { area: 1 }); }
    const out = await run(f.pool, economicReader, { pageSize: 1, crop_id: CORN });
    assert.equal(out.by_crop.length, 2);
    const soy = out.by_crop.find(row => row.crop_id === SOY);
    assert.equal(soy.production_kg, '130000.00'); assert.equal(soy.harvested_area_ha, '40.00');
    assert.equal(soy.yield_kg_ha, '3250.00'); assert.equal(soy.known_cost_usd, '0.123457');
    assert.equal(out.totals.production_kg, '150000.00'); assert.equal(out.totals.results, 104);
    assert.equal(out.totals.records, 3); assert.equal(out.totals.known_cost_usd, '0.123457');
  } finally { await f.db.close(); }
});

test('permisos: harvest.view obligatorio y ambos permisos economicos para cualquier costo', async () => {
  const f = await setup();
  try {
    await f.lot(1, 'L1', 10); await f.cycle(1, 1, { area: 10 });
    await f.snapshot(1, 1, { lines: [{ amount: '123.456789' }], targets: [{ lotN: 1 }] });
    for (const permissions of [[], ['planning.view', 'inventory.view']]) {
      await assert.rejects(run(f.pool, { ...harvestOnly, custom_permissions: permissions }), { status: 403 });
    }
    for (const extra of [[], ['planning.view'], ['inventory.view']]) {
      const out = await run(f.pool, { ...harvestOnly, custom_permissions: ['harvest.view', ...extra] });
      assert.equal(out.cost_access, false); assert.equal(JSON.stringify(out).includes('usd'), false);
    }
    assert.equal((await run(f.pool, economicReader)).by_crop[0].known_cost_usd, '123.456789');
    await assert.rejects(run(f.pool, { ...economicReader, enabled: false }), { status: 403 });
    await assert.rejects(run(f.pool, harvestOnly, { campaign_id: '' }), { status: 400 });
    await assert.rejects(run(f.pool, harvestOnly, { campaign_id: 'invalid' }), { status: 400 });
  } finally { await f.db.close(); }
});

test('tenant y campaña se toman de sesión: ignora empresa inyectada y rechaza campañas ajenas', async () => {
  const f = await setup();
  try {
    await f.lot(1, 'Propio', 10); await f.cycle(1, 1, { area: 10 });
    await f.record(1, 1, { kg: 100, ha: 10, cycleN: 1 });
    await f.lot(2, 'Ajeno', 99, B);
    await f.db.query('INSERT INTO harvest_records(id,company_id,lot_id,crop_id,campaign_id,production_kg,harvested_area_ha) VALUES($1,$2,$3,$4,$5,999999,99)', [uid(9999), B, LOT(2), SOY, CAMPAIGN]);
    const out = await run(f.pool, harvestOnly, { company_id: B });
    assert.equal(out.totals.production_kg, '100.00'); assert.equal(out.totals.lots, 1);
    await assert.rejects(run(f.pool, harvestOnly, { campaign_id: uid(110) }), { status: 404 });
    const empty = await run(f.pool, harvestOnly, { campaign_id: OTHER_CAMPAIGN });
    assert.deepEqual(empty.by_crop, []); assert.equal(empty.totals.results, 0);
    const campaigns = await economy.campaigns(f.pool, { user: harvestOnly });
    assert.equal(campaigns.length, 2); assert.ok(campaigns.some(c => c.id === OTHER_CAMPAIGN));
    assert.equal(campaigns.some(c => c.id === uid(110)), false);
    await assert.rejects(economy.campaigns(f.pool, { user: { ...harvestOnly, custom_permissions: [] } }), { status: 403 });
    await assert.rejects(economy.campaigns(f.pool, { user: { ...harvestOnly, company_id: null } }), { status: 400 });
    await assert.rejects(run(f.pool, { ...harvestOnly, company_id: null }), { status: 400 });
  } finally { await f.db.close(); }
});
