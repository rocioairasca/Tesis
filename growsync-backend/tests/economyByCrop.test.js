const { test } = require('node:test');
const assert = require('node:assert/strict');
const economy = require('../services/economyDashboard');
const harvest = require('../services/harvestResults');
const { setup, uid, B, CAMPAIGN, OTHER_CAMPAIGN, SOY, CORN, LOT, economicReader, harvestOnly } = require('./economy.fixture');
const run = (pool, options = {}) => economy.byCrop(pool, { user: economicReader, campaignId: CAMPAIGN, cropId: SOY, ...options });

test('byCrop consolida subdivisiones, filtra campaña/cultivo y conserva cálculos FIN-01', async () => {
  const f = await setup();
  try {
    await f.lot(1, 'L1', 40); await f.sub(1, 1, 'S1', 10); await f.sub(2, 1, 'S2', 30);
    await f.cycle(1, 1, { subN: 1, area: 10 }); await f.cycle(2, 1, { subN: 2, area: 30 });
    await f.record(1, 1, { subN: 1, kg: 100000, ha: 10, cycleN: 1 });
    await f.record(2, 1, { subN: 2, kg: 30000, ha: 30, cycleN: 2 });
    await f.lot(2, 'L2', 10); await f.cycle(3, 2, { area: 10 });
    await f.record(3, 2, { kg: 70000, ha: 10, cycleN: 3 });
    await f.cycle(4, 2, { crop: CORN, area: 10 });
    await f.record(4, 2, { crop: CORN, kg: 999999, ha: 10, cycleN: 4 });
    await f.cycle(5, 2, { campaign: OTHER_CAMPAIGN, area: 10 });
    await f.record(5, 2, { campaign: OTHER_CAMPAIGN, kg: 999999, ha: 10, cycleN: 5 });
    await f.snapshot(1, 1, { lines: [{ amount: '25.123456' }], targets: [{ lotN: 1, subN: 1 }] });
    await f.snapshot(2, 2, { lines: [{ amount: '74.876544' }], targets: [{ lotN: 1, subN: 2 }] });
    await f.snapshot(3, 3, { lines: [{ amount: '300' }], targets: [{ lotN: 2 }] });
    const out = await run(f.pool);
    assert.equal(out.lots.length, 2); assert.equal(out.totals.lots, 2);
    assert.equal(out.totals.production_kg, '200000.00'); assert.equal(out.totals.surface_ha, '50.00');
    assert.equal(out.totals.yield_kg_ha, '4000.00'); assert.equal(out.totals.known_cost_usd, '400.000000');
    assert.equal(out.totals.per_ha_usd, '8.000000');
    const first = out.lots.find(row => row.lot.id === LOT(1));
    assert.equal(first.yield_kg_ha, '3250.00'); assert.equal(first.known_cost_usd, '100.000000');
    assert.equal(first.per_ha_usd, '2.500000'); assert.equal(first.production_percent, '65.00');
    assert.equal(first.cost_percent, '25.00'); assert.equal(first.is_minimum, true);
    const original = await harvest.compute(f.pool, { user: economicReader, query: { campaign_id: CAMPAIGN, crop_id: SOY } });
    for (const row of out.lots) {
      const source = original.rows.find(r => r.lot.id === row.lot.id);
      assert.equal(row.production_kg, source.production_kg); assert.equal(row.yield_kg_ha, source.yield_kg_ha);
      assert.equal(row.per_ha_usd, source.costs.per_ha_usd);
    }
  } finally { await f.db.close(); }
});

test('byCrop aplica permisos de lectura de cosechas y no filtra ningún importe sin ambos permisos económicos', async () => {
  const f = await setup();
  try {
    await f.lot(1, 'L1', 10); await f.cycle(1, 1, { area: 10 });
    await f.snapshot(1, 1, { lines: [{ amount: '500' }], targets: [{ lotN: 1 }] });
    for (const extra of [[], ['planning.view'], ['inventory.view']]) {
      const out = await run(f.pool, { user: { ...harvestOnly, custom_permissions: ['harvest.view', ...extra] } });
      assert.equal(out.cost_access, false);
      assert.equal(JSON.stringify(out).includes('usd'), false); assert.equal(JSON.stringify(out).includes('cost_percent'), false);
    }
    assert.equal((await run(f.pool)).lots[0].known_cost_usd, '500.000000');
    for (const user of [{ ...economicReader, custom_permissions: ['planning.view', 'inventory.view'] }, { ...economicReader, enabled: false }]) {
      await assert.rejects(run(f.pool, { user }), { status: 403 });
    }
    for (const options of [{ campaignId: '' }, { cropId: '' }, { campaignId: 'invalid' }, { cropId: ['invalid'] }]) {
      await assert.rejects(run(f.pool, options), { status: 400 });
    }
  } finally { await f.db.close(); }
});

test('byCrop mantiene aislamiento y rechaza campaña o cultivo ajenos', async () => {
  const f = await setup();
  try {
    await f.lot(1, 'Propio', 10); await f.cycle(1, 1, { area: 10 });
    await f.record(1, 1, { kg: 100, ha: 10, cycleN: 1 });
    await f.lot(2, 'Ajeno', 10, B);
    await f.db.query('INSERT INTO harvest_records(id,company_id,lot_id,crop_id,campaign_id,production_kg,harvested_area_ha) VALUES($1,$2,$3,$4,$5,999999,10)', [uid(9999), B, LOT(2), SOY, CAMPAIGN]);
    await f.snapshot(1, 1, { company: B, lines: [{ amount: '999999' }], targets: [{ lotN: 2 }] });
    const out = await run(f.pool, { company_id: B });
    assert.equal(out.totals.production_kg, '100.00'); assert.equal(out.lots.length, 1);
    assert.equal(out.totals.known_cost_usd, null);
    await assert.rejects(run(f.pool, { campaignId: uid(110) }), { status: 404 });
    await assert.rejects(run(f.pool, { cropId: uid(111) }), { status: 404 });
    await assert.rejects(run(f.pool, { user: { ...economicReader, company_id: null } }), { status: 400 });
  } finally { await f.db.close(); }
});

test('byCrop distingue cero, desconocido y cultivo sin resultados; porcentajes no dividen por cero', async () => {
  const f = await setup();
  try {
    const empty = await run(f.pool);
    assert.deepEqual(empty.lots, []); assert.equal(empty.totals.per_ha_usd, null);
    await f.lot(1, 'Cero', 10); await f.cycle(1, 1, { area: 10 });
    await f.record(1, 1, { kg: 0, ha: 5, cycleN: 1 });
    await f.snapshot(1, 1, { lines: [{ amount: '0' }], targets: [{ lotN: 1 }] });
    const out = await run(f.pool);
    assert.equal(out.lots[0].production_kg, '0.00'); assert.equal(out.lots[0].production_percent, null);
    assert.equal(out.lots[0].cost_percent, null); assert.equal(out.totals.per_ha_usd, '0.000000');
    await f.lot(2, 'Pendiente', 30); await f.cycle(2, 2, { area: 30 });
    const pending = (await run(f.pool)).lots.find(row => row.lot.id === LOT(2));
    assert.equal(pending.production_kg, null); assert.equal(pending.production_percent, null);
    assert.equal(pending.known_cost_usd, null); assert.equal(pending.per_ha_usd, null);
  } finally { await f.db.close(); }
});
