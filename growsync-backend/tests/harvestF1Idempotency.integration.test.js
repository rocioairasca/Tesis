// HAR-F1 — durable idempotency, rollback and SEQUENTIAL retry tests.
// PGlite uses one connection. These tests do not claim real multi-connection
// concurrency coverage. Production serializes tenant/key retries with an advisory
// transaction lock and a unique (company_id,idempotency_key) constraint.

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { PGlite } = require(process.env.HARVEST_TEST_PGLITE || '@electric-sql/pglite');

const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../migrations/20261212_har_f1_lifecycle_whitelist.sql'), 'utf8'
);
const TRACE_MIGRATION = fs.readFileSync(
  path.join(__dirname, '../migrations/20260909_harvest_registration_trace.sql'), 'utf8'
);

async function setupDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE companies(id uuid PRIMARY KEY, name text, inventory_control_start_date date);
    CREATE TABLE users(id uuid PRIMARY KEY, company_id uuid, role integer DEFAULT 0, enabled boolean DEFAULT true);
    CREATE TABLE campaigns(id uuid PRIMARY KEY, company_id uuid NOT NULL, name text NOT NULL,
      start_date date NOT NULL, end_date date, status text NOT NULL DEFAULT 'active');
    CREATE TABLE crops(id uuid PRIMARY KEY, company_id uuid NOT NULL, name text NOT NULL, enabled boolean DEFAULT true);
    CREATE TABLE lots(id uuid PRIMARY KEY, company_id uuid NOT NULL, name text NOT NULL,
      area_ha numeric(12,4), area numeric, geom numeric, enabled boolean DEFAULT true);
    CREATE TABLE lot_layouts(id uuid PRIMARY KEY, company_id uuid NOT NULL, lot_id uuid NOT NULL, status text DEFAULT 'active');
    CREATE TABLE sub_lots(id uuid PRIMARY KEY, company_id uuid NOT NULL, lot_id uuid NOT NULL,
      layout_id uuid, name text NOT NULL, area_ha numeric, geom numeric, enabled boolean DEFAULT true);
    CREATE TABLE historical_imports(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL REFERENCES companies,
      idempotency_key text NOT NULL, imported_by uuid NOT NULL REFERENCES users,
      source text NOT NULL, imported_at timestamptz NOT NULL DEFAULT now(),
      payload jsonb NOT NULL DEFAULT '{}', result jsonb);
    CREATE TABLE crop_assignments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL REFERENCES companies, campaign_id uuid, lot_id uuid, sub_lot_id uuid, crop_id uuid,
      start_date date NOT NULL, end_date date, area_ha numeric(12,2) NOT NULL CHECK(area_ha > 0),
      source_planning_id uuid, harvest_closure_source text,
      inventory_impact_mode text NOT NULL DEFAULT 'NORMAL',
      historical_import_id uuid REFERENCES historical_imports,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      CONSTRAINT crop_assignments_harvest_closure_source_check CHECK (
        end_date IS NULL AND harvest_closure_source IS NULL
        OR end_date IS NOT NULL AND harvest_closure_source IS NOT NULL
           AND harvest_closure_source IN ('automatic','manual','legacy')
      ));
    CREATE TABLE harvest_records(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL REFERENCES companies,
      lot_id uuid, sub_lot_id uuid, crop_id uuid, crop text,
      campaign_id uuid, campaign text NOT NULL CHECK(campaign ~ '^[0-9]{4}-[0-9]{4}$'),
      harvest_date date, production_kg numeric(14,2),
      harvested_area_ha numeric(10,2) CHECK(harvested_area_ha > 0),
      yield_kg_ha numeric(12,2) GENERATED ALWAYS AS(round(production_kg/harvested_area_ha, 2)) STORED,
      notes text, created_by uuid,
      inventory_impact_mode text NOT NULL DEFAULT 'NORMAL',
      historical_import_id uuid, enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE harvest_crop_assignments(
      harvest_id uuid REFERENCES harvest_records ON DELETE RESTRICT,
      crop_assignment_id uuid REFERENCES crop_assignments ON DELETE RESTRICT,
      created_at timestamptz DEFAULT now(), harvested_area_ha numeric(12,2) NOT NULL,
      PRIMARY KEY(harvest_id, crop_assignment_id));
    CREATE INDEX idx_harvest_crop_assignments_assignment ON harvest_crop_assignments(crop_assignment_id);
    CREATE TABLE harvest_cycle_closures(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL, crop_assignment_id uuid UNIQUE NOT NULL,
      finalized_date date NOT NULL, reason text NOT NULL, notes text, created_by uuid NOT NULL,
      total_area_ha numeric(12,2) NOT NULL, harvested_area_ha numeric(12,2) NOT NULL,
      remaining_area_ha numeric(12,2) NOT NULL, created_at timestamptz DEFAULT now());
  `);
  await db.exec(`
    CREATE DOMAIN geography AS numeric;
    CREATE FUNCTION st_makevalid(numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT $1';
    CREATE FUNCTION st_collectionextract(numeric,integer) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT $1';
    CREATE FUNCTION st_intersection(numeric,numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT 100';
    CREATE FUNCTION st_difference(numeric,numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT 0';
    CREATE FUNCTION st_area(numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT $1';
  `);
  await db.exec(TRACE_MIGRATION);
  await db.exec(`
    CREATE SCHEMA history_internal;
    CREATE TABLE history_internal.adoption_permits(
      transaction_id bigint NOT NULL, backend_pid integer NOT NULL,
      entity_table text NOT NULL, entity_id uuid NOT NULL, import_id uuid NOT NULL);
  `);
  await db.exec(MIGRATION);
  await db.exec(`
    CREATE TRIGGER protect_inventory_impact_mode BEFORE UPDATE ON crop_assignments
      FOR EACH ROW EXECUTE FUNCTION protect_inventory_impact_mode();
    CREATE FUNCTION set_crop_assignments_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
    CREATE TRIGGER crop_assignments_set_updated_at BEFORE UPDATE ON crop_assignments
      FOR EACH ROW EXECUTE FUNCTION set_crop_assignments_updated_at();
  `);
  return db;
}

function makePool(db) {
  return { query: (sql, args=[]) => db.query(sql, args),
    connect: async () => ({ query: (sql, args=[]) => db.query(sql, args), release(){} }) };
}

function loadCtrl(pool) {
  const filename = path.join(__dirname, '../controllers/harvestRecords.js');
  const realReq = createRequire(filename);
  const sandbox = { exports: {}, require(name) {
    if (name.includes('supabaseClient')) return { pool };
    if (name.includes('requirePermission')) return () => {};
    return realReq(name);
  }, console, Date };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  return sandbox.exports;
}

async function setupTenant(db) {
  const companyId = randomUUID(), userId = randomUUID(), cropId = randomUUID();
  const lotId = randomUUID(), campaignId = randomUUID(), importId = randomUUID();
  await db.query('INSERT INTO companies(id,name) VALUES($1,$2)', [companyId, 'T']);
  await db.query('INSERT INTO users(id,company_id,role,enabled) VALUES($1,$2,2,true)', [userId, companyId]);
  await db.query("INSERT INTO campaigns(id,company_id,name,start_date,end_date) VALUES($1,$2,'Fina 2026','2025-10-01','2026-05-31')", [campaignId, companyId]);
  await db.query("INSERT INTO crops(id,company_id,name) VALUES($1,$2,'Trigo')", [cropId, companyId]);
  await db.query('INSERT INTO lots(id,company_id,name,area_ha,area,geom,enabled) VALUES($1,$2,$3,$4,$4,100,true)', [lotId, companyId, 'T1', 68.84]);
  await db.query('INSERT INTO historical_imports(id,company_id,idempotency_key,imported_by,source,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [importId, companyId, 'test-import', userId, 'test', '{}']);
  return { companyId, userId, cropId, lotId, campaignId, importId };
}

function req(tenant, body, key) {
  return { body, get: name => name === 'Idempotency-Key' ? key : undefined,
    params: {}, query: body, user: { company_id: tenant.companyId, id: tenant.userId } };
}
function makeRes() {
  let status, json;
  const res = { status(s){status=s;return res;}, json(v){json=v;return v;} };
  return { res, getStatus:()=>status, getBody:()=>json };
}

const BASE_HARVEST = {
  harvest_date: '2026-04-15',
  production_kg: 188310,
  harvested_area_ha: 20,
  registered_retroactively: true,
  retroactive_reason: 'pending_record',
  retroactive_notes: null,
  registration_timezone: 'America/Argentina/Buenos_Aires',
};

// ─── Idempotency tests ───────────────────────────────────────────────────────

async function seedCycle(db, tenant, mode, area = 68.84) {
  return (await db.query(
    `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
     VALUES($1,$2,$3,$4,'2025-11-01',$5,$6,$7) RETURNING *`,
    [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId, area, mode,
      mode === 'NORMAL' ? null : tenant.importId])).rows[0];
}
async function create(ctrl, tenant, body, key) {
  const out = makeRes(); let error;
  await ctrl.createHarvestRecord(req(tenant, body, key), out.res, e => { error = e; });
  if (error) throw error;
  assert.equal(out.getStatus(), 201);
  return JSON.parse(JSON.stringify(out.getBody()));
}
for (const mode of ['NORMAL', 'HISTORICAL_NO_STOCK']) {
  test(`idempotency ${mode}: identical 20ha retry on 68.84ha cycle returns original response and one record`, async () => {
    const db = await setupDb();
    try {
      const tenant = await setupTenant(db), ctrl = loadCtrl(makePool(db));
      await seedCycle(db, tenant, mode);
      const body = { ...BASE_HARVEST, lot_id: tenant.lotId, crop_id: tenant.cropId }, key = randomUUID();
      const first = await create(ctrl, tenant, body, key);
      const before = (await db.query('SELECT * FROM crop_assignments')).rows;
      // Another controller/request: replay uses persistent data, not a memory cache.
      const retry = await create(loadCtrl(makePool(db)), tenant, Object.fromEntries(Object.entries(body).reverse()), key);
      assert.deepEqual(retry, first);
      for (const table of ['harvest_records', 'harvest_crop_assignments', 'harvest_creation_requests']) {
        assert.equal((await db.query('SELECT count(*)::int n FROM '+table)).rows[0].n, 1);
      }
      assert.deepEqual((await db.query('SELECT * FROM crop_assignments')).rows, before);
    } finally { await db.close(); }
  });
  test(`idempotency ${mode}: same key with changed payload returns 409 without changes`, async () => {
    const db = await setupDb();
    try {
      const tenant = await setupTenant(db), ctrl = loadCtrl(makePool(db));
      await seedCycle(db, tenant, mode);
      const body = { ...BASE_HARVEST, lot_id: tenant.lotId, crop_id: tenant.cropId }, key = randomUUID();
      await create(ctrl, tenant, body, key);
      for (const changed of [{production_kg: 1}, {harvested_area_ha: 21}, {notes: 'different'}, {lot_id: randomUUID()}]) {
        await assert.rejects(create(ctrl, tenant, {...body, ...changed}, key), e => e.status === 409);
      }
      assert.equal((await db.query('SELECT count(*)::int n FROM harvest_records')).rows[0].n, 1);
    } finally { await db.close(); }
  });
  test(`idempotency ${mode}: requests without key remain independent`, async () => {
    const db = await setupDb();
    try {
      const tenant = await setupTenant(db), ctrl = loadCtrl(makePool(db));
      await seedCycle(db, tenant, mode);
      const body = { ...BASE_HARVEST, lot_id: tenant.lotId, crop_id: tenant.cropId };
      const a = await create(ctrl, tenant, body), b = await create(ctrl, tenant, body);
      assert.notEqual(a.id, b.id);
      assert.equal((await db.query('SELECT count(*)::int n FROM harvest_records')).rows[0].n, 2);
      assert.equal((await db.query('SELECT count(*)::int n FROM harvest_creation_requests')).rows[0].n, 0);
    } finally { await db.close(); }
  });
}

test('idempotency: response remains original after correction, disable and cycle closure', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db), ctrl = loadCtrl(makePool(db));
    await seedCycle(db, tenant, 'HISTORICAL_NO_STOCK', 20);
    const body = { ...BASE_HARVEST, lot_id: tenant.lotId, crop_id: tenant.cropId }, key = randomUUID();
    const first = await create(ctrl, tenant, body, key);
    assert.deepEqual(await create(ctrl, tenant, body, key), first);
    let error;
    await ctrl.updateHarvestRecord({...req(tenant, {harvested_area_ha: 20, production_kg: 10, notes: 'corrected'}), params: {id: first.id}}, makeRes().res, e => {error=e;});
    if (error) throw error;
    await ctrl.disableHarvestRecord({...req(tenant, {}), params: {id: first.id}}, makeRes().res, e => {error=e;});
    if (error) throw error;
    assert.deepEqual(await create(ctrl, tenant, body, key), first);
    const current = (await db.query('SELECT * FROM harvest_records')).rows[0];
    assert.equal(current.enabled, false);
    assert.equal(Number(current.production_kg), 10);
  } finally { await db.close(); }
});

test('idempotency: failed receipt persistence rolls back harvest, links and closure; key is reusable', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    await seedCycle(db, tenant, 'HISTORICAL_NO_STOCK', 20);
    const pool = makePool(db), body = {...BASE_HARVEST, lot_id: tenant.lotId, crop_id: tenant.cropId}, key=randomUUID();
    const before = (await db.query('SELECT * FROM crop_assignments')).rows;
    const broken = { ...pool, connect: async () => {
      const client = await pool.connect();
      return { ...client, query(sql, args) {
        if (sql.includes('INSERT INTO harvest_creation_requests')) throw new Error('synthetic receipt failure');
        return client.query(sql, args);
      }};
    }};
    await assert.rejects(create(loadCtrl(broken), tenant, body, key), /synthetic receipt failure/);
    for (const table of ['harvest_records','harvest_crop_assignments','harvest_creation_requests']) {
      assert.equal((await db.query('SELECT count(*)::int n FROM '+table)).rows[0].n, 0);
    }
    assert.deepEqual((await db.query('SELECT * FROM crop_assignments')).rows, before);
    await create(loadCtrl(pool), tenant, body, key);
  } finally { await db.close(); }
});

test('idempotency: keys are tenant scoped; invalid keys are rejected', async () => {
  const db = await setupDb();
  try {
    const ctrl=loadCtrl(makePool(db)), key=randomUUID();
    for (let i=0;i<2;i++) {
      const tenant=await setupTenant(db);
      await seedCycle(db,tenant,'NORMAL');
      const body={...BASE_HARVEST,lot_id:tenant.lotId,crop_id:tenant.cropId};
      for (const invalid of ['', ' ', 'k'.repeat(201)]) await assert.rejects(create(ctrl,tenant,body,invalid), e=>e.status===400);
      await create(ctrl,tenant,body,key);
    }
    assert.equal((await db.query('SELECT count(*)::int n FROM harvest_creation_requests')).rows[0].n,2);
  } finally {await db.close();}
});

test('sequential: second harvest on a closed cycle is rejected (not a concurrency test)', async () => {
  // A fully harvested cycle rejects a subsequent independent request. This checks
  // the area guard only; PGlite cannot prove concurrent lock behavior.

  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadCtrl(pool);
    const tenant = await setupTenant(db);

    // Cycle with exactly 40ha
    await db.query(
      `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
       VALUES($1,$2,$3,$4,'2025-11-01',40,'HISTORICAL_NO_STOCK',$5)`,
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId, tenant.importId]
    );

    // First harvest closes the cycle exactly
    const { res: r1, getStatus: s1 } = makeRes();
    let e1;
    await ctrl.createHarvestRecord(req(tenant, {
      ...BASE_HARVEST,
      lot_id: tenant.lotId, crop_id: tenant.cropId,
      harvested_area_ha: 40,
    }), r1, (e) => { e1 = e; });
    if (e1) throw e1;
    assert.equal(s1(), 201);

    const { rows: [cycle] } = await db.query('SELECT end_date, harvest_closure_source FROM crop_assignments');
    assert.ok(cycle.end_date, 'cycle must be closed after first harvest');

    // Second harvest attempt — cycle already closed
    const { res: r2 } = makeRes();
    let e2;
    await ctrl.createHarvestRecord(req(tenant, {
      ...BASE_HARVEST,
      lot_id: tenant.lotId, crop_id: tenant.cropId,
      harvested_area_ha: 1,
    }), r2, (e) => { e2 = e; });

    assert.ok(e2, 'second harvest on closed cycle must be rejected');
    assert.equal(e2.status, 409);

    // Only one harvest_record must exist
    const { rows: [count] } = await db.query('SELECT COUNT(*)::int AS n FROM harvest_records WHERE enabled=true');
    assert.equal(count.n, 1, 'rollback must leave only the first harvest');
  } finally {
    await db.close();
  }
});

test('rollback: failed harvest leaves crop_assignment and harvest_records unchanged', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadCtrl(pool);
    const tenant = await setupTenant(db);

    await db.query(
      `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
       VALUES($1,$2,$3,$4,'2025-11-01',30,'HISTORICAL_NO_STOCK',$5)`,
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId, tenant.importId]
    );

    const beforeCA = (await db.query('SELECT * FROM crop_assignments')).rows[0];

    // Over-harvest → must fail and roll back
    const { res } = makeRes();
    let err;
    await ctrl.createHarvestRecord(req(tenant, {
      ...BASE_HARVEST,
      lot_id: tenant.lotId, crop_id: tenant.cropId,
      harvested_area_ha: 50, // 50 > 30 → rejected
    }), res, (e) => { err = e; });

    assert.ok(err, 'over-harvest must fail');

    // crop_assignment must be byte-identical (no partial update)
    const afterCA = (await db.query('SELECT * FROM crop_assignments')).rows[0];
    assert.deepEqual(afterCA.end_date, beforeCA.end_date);
    assert.deepEqual(afterCA.harvest_closure_source, beforeCA.harvest_closure_source);
    assert.deepEqual(afterCA.inventory_impact_mode, beforeCA.inventory_impact_mode);
    assert.deepEqual(afterCA.historical_import_id, beforeCA.historical_import_id);

    // No harvest_records must remain
    const { rows: [count] } = await db.query('SELECT COUNT(*)::int AS n FROM harvest_records');
    assert.equal(count.n, 0, 'rollback must leave no harvest_records');
    const { rows: [countHca] } = await db.query('SELECT COUNT(*)::int AS n FROM harvest_crop_assignments');
    assert.equal(countHca.n, 0, 'rollback must leave no harvest_crop_assignments');
  } finally {
    await db.close();
  }
});
