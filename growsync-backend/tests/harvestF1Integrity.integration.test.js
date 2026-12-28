// HAR-F1 — Integrity before/after comparison.
// Verifies that a harvest on a historical cycle:
//   - does NOT create stock movements
//   - does NOT touch economic snapshots
//   - does NOT modify historical_import_id or inventory_impact_mode
//   - does NOT alter any other harvest_records
//   - does NOT modify crop_assignments other than lifecycle fields
//   - only inserts one harvest_record and one harvest_crop_assignments row
//   - only changes end_date/harvest_closure_source when the balance requires it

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

// ─── Minimal fixture (same as harvestHistoricalCycle) ────────────────────────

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
    -- Synthetic inventory/economic tables; the lifecycle test seeds existing rows.
    CREATE TABLE products(id uuid PRIMARY KEY, company_id uuid, total_quantity numeric, available_quantity numeric);
    CREATE TABLE stock_batches(id uuid PRIMARY KEY, company_id uuid, product_id uuid,
      quantity numeric, notes text, created_at timestamptz DEFAULT now());
    CREATE TABLE stock_movements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid,
      batch_id uuid, quantity numeric, type text, source_type text, source_id uuid,
      created_at timestamptz DEFAULT now());
    CREATE TABLE economic_snapshots(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid,
      campaign_id uuid, created_at timestamptz DEFAULT now());
    CREATE TABLE economic_snapshot_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      snapshot_id uuid, amount numeric);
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
  await db.query('INSERT INTO companies(id,name) VALUES($1,$2)', [companyId, 'Test']);
  await db.query('INSERT INTO users(id,company_id,role,enabled) VALUES($1,$2,2,true)', [userId, companyId]);
  await db.query("INSERT INTO campaigns(id,company_id,name,start_date,end_date) VALUES($1,$2,'Fina 2026','2025-10-01','2026-05-31')", [campaignId, companyId]);
  await db.query("INSERT INTO crops(id,company_id,name) VALUES($1,$2,'Trigo')", [cropId, companyId]);
  await db.query('INSERT INTO lots(id,company_id,name,area_ha,area,geom,enabled) VALUES($1,$2,$3,$4,$4,100,true)', [lotId, companyId, 'T1', 68.84]);
  await db.query('INSERT INTO historical_imports(id,company_id,idempotency_key,imported_by,source,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [importId, companyId, 'test-import', userId, 'test', '{}']);
  return { companyId, userId, cropId, lotId, campaignId, importId };
}

function req(tenant, body) {
  return { body, params: {}, query: body, user: { company_id: tenant.companyId, id: tenant.userId } };
}
function makeRes() {
  let status, json;
  const res = { status(s){status=s;return res;}, json(v){json=v;return v;} };
  return { res, getStatus:()=>status, getBody:()=>json };
}

async function snapshot(db) {
  const [ca, hr, hca, sm, es] = await Promise.all([
    db.query('SELECT * FROM crop_assignments ORDER BY id'),
    db.query('SELECT id,company_id,harvested_area_ha,inventory_impact_mode,historical_import_id FROM harvest_records ORDER BY id'),
    db.query('SELECT * FROM harvest_crop_assignments ORDER BY harvest_id'),
    db.query('SELECT COUNT(*)::int AS n FROM stock_movements'),
    db.query('SELECT COUNT(*)::int AS n FROM economic_snapshots'),
  ]);
  return { crop_assignments: ca.rows, harvest_records: hr.rows,
    harvest_crop_assignments: hca.rows, stock_movements_count: sm.rows[0].n,
    economic_snapshots_count: es.rows[0].n };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

test('integrity: partial harvest on historical cycle touches only expected rows', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadCtrl(pool);
    const tenant = await setupTenant(db);

    await db.query(
      `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
       VALUES($1,$2,$3,$4,'2025-11-01',68.84,'HISTORICAL_NO_STOCK',$5)`,
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId, tenant.importId]
    );

    const before = await snapshot(db);
    assert.equal(before.crop_assignments.length, 1);
    assert.equal(before.harvest_records.length, 0);
    assert.equal(before.stock_movements_count, 0);
    assert.equal(before.economic_snapshots_count, 0);

    const originalCycle = before.crop_assignments[0];

    const { res, getStatus } = makeRes();
    let err;
    await ctrl.createHarvestRecord(req(tenant, {
      lot_id: tenant.lotId, crop_id: tenant.cropId,
      harvest_date: '2026-04-15', production_kg: 188310, harvested_area_ha: 68,
      registered_retroactively: true, retroactive_reason: 'pending_record',
      retroactive_notes: null, registration_timezone: 'America/Argentina/Buenos_Aires',
    }), res, (e) => { err = e; });
    if (err) throw err;
    assert.equal(getStatus(), 201);

    const after = await snapshot(db);

    // exactly one new harvest_record
    assert.equal(after.harvest_records.length, 1);
    const hr = after.harvest_records[0];
    assert.equal(Number(hr.harvested_area_ha), 68);

    // harvest_record is a NEW record — its inventory_impact_mode defaults to 'NORMAL'.
    // HAR-F1 harvests are forward operational records registered against an adopted cycle,
    // not historical adoptions themselves; they do not propagate HISTORICAL_NO_STOCK.
    assert.equal(hr.inventory_impact_mode, 'NORMAL',
      'harvest_record for a HAR-F1 harvest is a new record, inventory_impact_mode must be NORMAL');

    // exactly one new harvest_crop_assignments row
    assert.equal(after.harvest_crop_assignments.length, 1);

    // stock_movements count unchanged
    assert.equal(after.stock_movements_count, 0, 'historical harvest must NOT create stock movements');

    // economic_snapshots count unchanged
    assert.equal(after.economic_snapshots_count, 0, 'historical harvest must NOT create economic snapshots');

    // crop_assignment count unchanged
    assert.equal(after.crop_assignments.length, 1);
    const cycleAfter = after.crop_assignments[0];

    // historical provenance fields are immutable
    assert.equal(cycleAfter.inventory_impact_mode, originalCycle.inventory_impact_mode,
      'inventory_impact_mode must not change');
    assert.equal(cycleAfter.historical_import_id, originalCycle.historical_import_id,
      'historical_import_id must not change');
    assert.equal(cycleAfter.company_id, originalCycle.company_id);
    assert.equal(cycleAfter.crop_id, originalCycle.crop_id);
    assert.equal(cycleAfter.lot_id, originalCycle.lot_id);
    assert.equal(String(cycleAfter.area_ha), String(originalCycle.area_ha), 'area_ha must not change');
    assert.equal(String(cycleAfter.start_date), String(originalCycle.start_date), 'start_date must not change');

    // lifecycle fields: 68ha on 68.84ha cycle → still open
    assert.equal(cycleAfter.end_date, null, 'end_date must stay NULL (0.84ha remaining)');
    assert.equal(cycleAfter.harvest_closure_source, null);
  } finally {
    await db.close();
  }
});

test('historical lifecycle: ordinary edit/disable/enable preserves populated inventory, economics and base provenance', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db), ctrl = loadCtrl(makePool(db));
    const cycle = (await db.query(`INSERT INTO crop_assignments
      (company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
      VALUES($1,$2,$3,$4,'2025-11-01',20,'HISTORICAL_NO_STOCK',$5) RETURNING *`,
      [tenant.companyId,tenant.campaignId,tenant.lotId,tenant.cropId,tenant.importId])).rows[0];
    const product=randomUUID(), batch=randomUUID(), economic=randomUUID();
    await db.query('INSERT INTO products VALUES($1,$2,120,87.5)',[product,tenant.companyId]);
    await db.query("INSERT INTO stock_batches(id,company_id,product_id,quantity,notes) VALUES($1,$2,$3,87.5,'existing batch')",[batch,tenant.companyId,product]);
    await db.query("INSERT INTO stock_movements(company_id,batch_id,quantity,type,source_type,source_id) VALUES($1,$2,120,'receipt','purchase',$3),($1,$2,-32.5,'consumption','usage',$4)",[tenant.companyId,batch,randomUUID(),randomUUID()]);
    await db.query('INSERT INTO economic_snapshots(id,company_id,campaign_id) VALUES($1,$2,$3)',[economic,tenant.companyId,tenant.campaignId]);
    await db.query('INSERT INTO economic_snapshot_lines(snapshot_id,amount) VALUES($1,1234.56)',[economic]);
    const existing = (await db.query(`INSERT INTO harvest_records(company_id,lot_id,crop_id,campaign_id,campaign,harvest_date,production_kg,harvested_area_ha,inventory_impact_mode,historical_import_id)
      VALUES($1,$2,$3,$4,'2025-2026','2026-03-01',99,2,'HISTORICAL_NO_STOCK',$5) RETURNING *`,
      [tenant.companyId,tenant.lotId,tenant.cropId,tenant.campaignId,tenant.importId])).rows[0];
    const protectedRows = async () => Object.fromEntries(await Promise.all(
      ['products','stock_batches','stock_movements','economic_snapshots','economic_snapshot_lines']
        .map(async table => [table,(await db.query('SELECT * FROM '+table+' ORDER BY id')).rows])));
    const before=await protectedRows();
    const baseFields = row => Object.fromEntries(Object.entries(row).filter(([key]) => !['end_date','harvest_closure_source','updated_at'].includes(key)));
    async function call(method, body={}, id) {
      const out=makeRes(); let error;
      await ctrl[method]({...req(tenant,body),params:id?{id,assignmentId:id}:{}},out.res,e=>{error=e;});
      if(error)throw error;
      assert.deepEqual(await protectedRows(),before);
      assert.deepEqual((await db.query('SELECT * FROM harvest_records WHERE id=$1',[existing.id])).rows[0],existing);
      assert.deepEqual(baseFields((await db.query('SELECT * FROM crop_assignments WHERE id=$1',[cycle.id])).rows[0]),baseFields(cycle));
      return out.getBody();
    }
    const body={lot_id:tenant.lotId,crop_id:tenant.cropId,harvest_date:'2026-04-15',production_kg:100,harvested_area_ha:20,
      registered_retroactively:true,retroactive_reason:'pending_record'};
    const harvest=await call('createHarvestRecord',body);
    const assertCycle=async closed=>{
      const row=(await db.query('SELECT end_date::text,harvest_closure_source FROM crop_assignments WHERE id=$1',[cycle.id])).rows[0];
      assert.equal(row.end_date,closed?'2026-04-15':null);
      assert.equal(row.harvest_closure_source,closed?'automatic':null);
    };
    await assertCycle(true);
    await call('updateHarvestRecord',{harvested_area_ha:15,production_kg:80,notes:'correction'},harvest.id);
    await assertCycle(false);
    await call('updateHarvestRecord',{harvested_area_ha:20,production_kg:110},harvest.id);
    await assertCycle(true);
    await call('disableHarvestRecord',{},harvest.id); await assertCycle(false);
    await call('enableHarvestRecord',{},harvest.id); await assertCycle(true);
    for (const forbidden of [{inventory_impact_mode:'HISTORICAL_NO_STOCK'},{historical_import_id:tenant.importId}]) {
      await assert.rejects(call('updateHarvestRecord',{harvested_area_ha:20,production_kg:110,...forbidden},harvest.id),e=>e.status===400);
    }
    await assert.rejects(call('disableHarvestRecord',{},existing.id),e=>e.status===409);
    await assert.rejects(call('finalizeHarvestCycle',{finalized_date:'2026-04-20',reason:'weather'},cycle.id),e=>e.status===409);
    // A later cycle prevents reopening; the failed disable must roll back fully.
    await db.query(`INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha)
      VALUES($1,$2,$3,$4,'2026-05-01',20)`,[tenant.companyId,tenant.campaignId,tenant.lotId,tenant.cropId]);
    const previous=(await db.query('SELECT * FROM harvest_records WHERE id=$1',[harvest.id])).rows[0];
    await assert.rejects(call('disableHarvestRecord',{},harvest.id),e=>e.status===409 && /superpone/.test(e.message));
    await assert.rejects(call('updateHarvestRecord',{harvested_area_ha:15,production_kg:80},harvest.id),e=>e.status===409 && /superpone/.test(e.message));
    assert.deepEqual((await db.query('SELECT * FROM harvest_records WHERE id=$1',[harvest.id])).rows[0],previous);
    await assertCycle(true);
    assert.deepEqual(await protectedRows(),before);
    const ordinary=(await db.query('SELECT inventory_impact_mode,historical_import_id FROM harvest_records WHERE id=$1',[harvest.id])).rows[0];
    assert.equal(ordinary.inventory_impact_mode,'NORMAL');
    assert.equal(ordinary.historical_import_id,null);
  } finally {await db.close();}
});

test('integrity: closing harvest sets only end_date and harvest_closure_source', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadCtrl(pool);
    const tenant = await setupTenant(db);

    await db.query(
      `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
       VALUES($1,$2,$3,$4,'2025-11-01',68,'HISTORICAL_NO_STOCK',$5)`,
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId, tenant.importId]
    );

    const before = await snapshot(db);
    const originalCycle = before.crop_assignments[0];

    const { res, getStatus } = makeRes();
    let err;
    await ctrl.createHarvestRecord(req(tenant, {
      lot_id: tenant.lotId, crop_id: tenant.cropId,
      harvest_date: '2026-04-15', production_kg: 100, harvested_area_ha: 68,
      registered_retroactively: true, retroactive_reason: 'pending_record',
      retroactive_notes: null, registration_timezone: 'America/Argentina/Buenos_Aires',
    }), res, (e) => { err = e; });
    if (err) throw err;
    assert.equal(getStatus(), 201);

    const after = await snapshot(db);
    const cycleAfter = after.crop_assignments[0];

    // All agronomic fields unchanged
    assert.equal(cycleAfter.inventory_impact_mode, originalCycle.inventory_impact_mode);
    assert.equal(cycleAfter.historical_import_id, originalCycle.historical_import_id);
    assert.equal(cycleAfter.crop_id, originalCycle.crop_id);
    assert.equal(cycleAfter.lot_id, originalCycle.lot_id);
    assert.equal(String(cycleAfter.area_ha), String(originalCycle.area_ha));
    assert.equal(String(cycleAfter.start_date), String(originalCycle.start_date));

    // Only lifecycle fields changed
    assert.equal(cycleAfter.end_date.toISOString().slice(0, 10), '2026-04-15');
    assert.equal(cycleAfter.harvest_closure_source, 'automatic');

    // No stock movements
    assert.equal(after.stock_movements_count, 0);
    assert.equal(after.economic_snapshots_count, 0);
  } finally {
    await db.close();
  }
});

test('integrity: NORMAL cycle harvest does not change inventory_impact_mode on crop_assignment', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadCtrl(pool);
    const tenant = await setupTenant(db);

    await db.query(
      "INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode) VALUES($1,$2,$3,$4,'2025-11-01',68,'NORMAL')",
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId]
    );

    const { res, getStatus } = makeRes();
    let err;
    await ctrl.createHarvestRecord(req(tenant, {
      lot_id: tenant.lotId, crop_id: tenant.cropId,
      harvest_date: '2026-04-15', production_kg: 100, harvested_area_ha: 68,
      registered_retroactively: true, retroactive_reason: 'pending_record',
      retroactive_notes: null, registration_timezone: 'America/Argentina/Buenos_Aires',
    }), res, (e) => { err = e; });
    if (err) throw err;
    assert.equal(getStatus(), 201);

    const { rows: [ca] } = await db.query('SELECT inventory_impact_mode FROM crop_assignments');
    assert.equal(ca.inventory_impact_mode, 'NORMAL', 'NORMAL cycle must stay NORMAL after harvest');

    const { rows: [hr] } = await db.query('SELECT inventory_impact_mode FROM harvest_records');
    assert.equal(hr.inventory_impact_mode, 'NORMAL', 'harvest_record must inherit NORMAL from cycle');
  } finally {
    await db.close();
  }
});

test('integrity: adopted historical data (import_id) is preserved after harvest', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadCtrl(pool);
    const tenant = await setupTenant(db);

    // Use a lot large enough for the cycle (100ha)
    const bigLotId = randomUUID();
    await db.query(
      'INSERT INTO lots(id,company_id,name,area_ha,area,geom,enabled) VALUES($1,$2,$3,100,100,100,true)',
      [bigLotId, tenant.companyId, 'BigLot']
    );

    // historical cycle on its own lot (50ha)
    const cycleId = randomUUID();
    await db.query(
      `INSERT INTO crop_assignments(id,company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
       VALUES($1,$2,$3,$4,$5,'2025-11-01',50,'HISTORICAL_NO_STOCK',$6)`,
      [cycleId, tenant.companyId, tenant.campaignId, bigLotId, tenant.cropId, tenant.importId]
    );

    // Harvest the historical cycle (50ha = exact close)
    const { res, getStatus } = makeRes();
    let err;
    await ctrl.createHarvestRecord(req({ ...tenant, lotId: bigLotId }, {
      lot_id: bigLotId, crop_id: tenant.cropId,
      harvest_date: '2026-04-15', production_kg: 100, harvested_area_ha: 50,
      registered_retroactively: true, retroactive_reason: 'pending_record',
      retroactive_notes: null, registration_timezone: 'America/Argentina/Buenos_Aires',
    }), res, (e) => { err = e; });
    if (err) throw err;
    assert.equal(getStatus(), 201);

    // The historical cycle must still have the same import_id and inventory_impact_mode
    const { rows: [cycleAfter] } = await db.query(
      'SELECT inventory_impact_mode, historical_import_id, end_date::text, harvest_closure_source FROM crop_assignments WHERE id=$1',
      [cycleId]
    );
    assert.equal(cycleAfter.inventory_impact_mode, 'HISTORICAL_NO_STOCK',
      'inventory_impact_mode must not change');
    assert.equal(cycleAfter.historical_import_id, tenant.importId,
      'historical_import_id must not change after harvest');
    // cycle is fully harvested so it closes
    assert.equal(cycleAfter.end_date, '2026-04-15');
    assert.equal(cycleAfter.harvest_closure_source, 'automatic');
  } finally {
    await db.close();
  }
});
