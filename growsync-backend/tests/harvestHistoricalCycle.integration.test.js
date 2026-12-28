// HAR-F1 — Lifecycle updates on historical crop_assignment cycles.
// Tests the new protect_inventory_impact_mode trigger (20261212_har_f1_lifecycle_whitelist.sql)
// together with the full harvest registration flow through harvestRecords.js.
//
// PGlite only. Never connects to Supabase or loads .env.
// PostGIS functions are stubbed with numeric passthroughs.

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

// ─── Fixture helpers ─────────────────────────────────────────────────────────

async function setupDb() {
  const db = new PGlite();

  // Core tables. Geometry columns are numeric so PostGIS stubs work.
  await db.exec(`
    CREATE TABLE companies(id uuid PRIMARY KEY, name text, inventory_control_start_date date);
    CREATE TABLE users(id uuid PRIMARY KEY, company_id uuid, role integer DEFAULT 0, enabled boolean DEFAULT true);
    CREATE TABLE campaigns(
      id uuid PRIMARY KEY, company_id uuid NOT NULL,
      name text NOT NULL, start_date date NOT NULL, end_date date,
      status text NOT NULL DEFAULT 'active'
    );
    CREATE TABLE crops(id uuid PRIMARY KEY, company_id uuid NOT NULL, name text NOT NULL, enabled boolean DEFAULT true);
    CREATE TABLE lots(
      id uuid PRIMARY KEY, company_id uuid NOT NULL, name text NOT NULL,
      area_ha numeric(12,4), area numeric, geom numeric, enabled boolean DEFAULT true
    );
    CREATE TABLE lot_layouts(id uuid PRIMARY KEY, company_id uuid NOT NULL, lot_id uuid NOT NULL, status text DEFAULT 'active');
    CREATE TABLE sub_lots(
      id uuid PRIMARY KEY, company_id uuid NOT NULL, lot_id uuid NOT NULL,
      layout_id uuid, name text NOT NULL, area_ha numeric, geom numeric, enabled boolean DEFAULT true
    );
    CREATE TABLE historical_imports(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL REFERENCES companies,
      idempotency_key text NOT NULL, imported_by uuid NOT NULL REFERENCES users,
      source text NOT NULL, imported_at timestamptz NOT NULL DEFAULT now(),
      payload jsonb NOT NULL DEFAULT '{}', result jsonb
    );
    CREATE TABLE crop_assignments(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL REFERENCES companies,
      campaign_id uuid, lot_id uuid, sub_lot_id uuid, crop_id uuid,
      start_date date NOT NULL, end_date date,
      area_ha numeric(12,2) NOT NULL CHECK(area_ha > 0),
      source_planning_id uuid,
      harvest_closure_source text,
      inventory_impact_mode text NOT NULL DEFAULT 'NORMAL',
      historical_import_id uuid REFERENCES historical_imports,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      CONSTRAINT crop_assignments_harvest_closure_source_check CHECK (
        end_date IS NULL AND harvest_closure_source IS NULL
        OR end_date IS NOT NULL AND harvest_closure_source IS NOT NULL
           AND harvest_closure_source IN ('automatic','manual','legacy')
      )
    );
    CREATE TABLE harvest_records(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL REFERENCES companies,
      lot_id uuid, sub_lot_id uuid, crop_id uuid, crop text,
      campaign_id uuid, campaign text NOT NULL CHECK(campaign ~ '^[0-9]{4}-[0-9]{4}$'),
      harvest_date date, production_kg numeric(14,2),
      harvested_area_ha numeric(10,2) CHECK(harvested_area_ha > 0),
      yield_kg_ha numeric(12,2) GENERATED ALWAYS AS(round(production_kg/harvested_area_ha, 2)) STORED,
      notes text, created_by uuid,
      inventory_impact_mode text NOT NULL DEFAULT 'NORMAL',
      historical_import_id uuid,
      enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE harvest_crop_assignments(
      harvest_id uuid REFERENCES harvest_records ON DELETE RESTRICT,
      crop_assignment_id uuid REFERENCES crop_assignments ON DELETE RESTRICT,
      created_at timestamptz DEFAULT now(),
      harvested_area_ha numeric(12,2) NOT NULL,
      PRIMARY KEY(harvest_id, crop_assignment_id)
    );
    -- Non-unique index: the unique version was dropped by 20260908_add_partial_harvests to allow partials.
    CREATE INDEX idx_harvest_crop_assignments_assignment ON harvest_crop_assignments(crop_assignment_id);
    CREATE TABLE harvest_cycle_closures(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id uuid NOT NULL, crop_assignment_id uuid UNIQUE NOT NULL,
      finalized_date date NOT NULL, reason text NOT NULL, notes text,
      created_by uuid NOT NULL,
      total_area_ha numeric(12,2) NOT NULL, harvested_area_ha numeric(12,2) NOT NULL,
      remaining_area_ha numeric(12,2) NOT NULL,
      created_at timestamptz DEFAULT now()
    );
  `);

  // PostGIS stubs: passthrough geometry, intersection always returns non-zero area.
  await db.exec(`
    CREATE DOMAIN geography AS numeric;
    CREATE FUNCTION st_makevalid(numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT $1';
    CREATE FUNCTION st_collectionextract(numeric,integer) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT $1';
    CREATE FUNCTION st_intersection(numeric,numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT 100';
    CREATE FUNCTION st_difference(numeric,numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT 0';
    CREATE FUNCTION st_area(numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT $1';
  `);

  // Registration trace fields (registered_retroactively, reason, notes, timezone + constraints).
  await db.exec(TRACE_MIGRATION);

  // history_internal schema and adoption_permits table (required by trigger's adoption path check).
  await db.exec(`
    CREATE SCHEMA history_internal;
    CREATE TABLE history_internal.adoption_permits (
      transaction_id bigint NOT NULL,
      backend_pid integer NOT NULL,
      entity_table text NOT NULL,
      entity_id uuid NOT NULL,
      import_id uuid NOT NULL
    );
  `);

  // HAR-F1 trigger function (replaces the original stricter version).
  await db.exec(MIGRATION);

  // Create the trigger that calls the function (normally installed by 20260916_historical_no_stock.sql).
  await db.exec(`
    CREATE TRIGGER protect_inventory_impact_mode BEFORE UPDATE ON crop_assignments
      FOR EACH ROW EXECUTE FUNCTION protect_inventory_impact_mode();
  `);

  // Touch trigger: sets updated_at = now() on every UPDATE.
  // Alphabetically BEFORE protect_inventory_impact_mode (c < p), matching production ordering.
  await db.exec(`
    CREATE FUNCTION set_crop_assignments_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
    CREATE TRIGGER crop_assignments_set_updated_at BEFORE UPDATE ON crop_assignments
      FOR EACH ROW EXECUTE FUNCTION set_crop_assignments_updated_at();
  `);

  return db;
}

function makePool(db) {
  return {
    query: (sql, args = []) => db.query(sql, args),
    connect: async () => ({ query: (sql, args = []) => db.query(sql, args), release() {} }),
  };
}

function loadHarvestController(pool) {
  const filename = path.join(__dirname, '../controllers/harvestRecords.js');
  const realRequire = createRequire(filename);
  const sandbox = {
    exports: {},
    require: (name) => {
      if (name.includes('supabaseClient')) return { pool };
      if (name.includes('requirePermission')) return () => {};
      return realRequire(name);
    },
    console,
    Date,
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  return sandbox.exports;
}

async function setupTenant(db) {
  const companyId = randomUUID();
  const userId = randomUUID();
  const cropId = randomUUID();
  const lotId = randomUUID();
  const campaignId = randomUUID();
  const importId = randomUUID();

  await db.query('INSERT INTO companies(id,name) VALUES($1,$2)', [companyId, 'Test']);
  await db.query('INSERT INTO users(id,company_id,role,enabled) VALUES($1,$2,2,true)', [userId, companyId]);
  await db.query(
    "INSERT INTO campaigns(id,company_id,name,start_date,end_date) VALUES($1,$2,'Fina 2026','2025-10-01','2026-05-31')",
    [campaignId, companyId]
  );
  await db.query(
    "INSERT INTO crops(id,company_id,name) VALUES($1,$2,'Trigo')",
    [cropId, companyId]
  );
  // geom=100 (non-zero numeric, intersection stub returns 100 > 1 ✓)
  await db.query(
    'INSERT INTO lots(id,company_id,name,area_ha,area,geom,enabled) VALUES($1,$2,$3,$4,$4,100,true)',
    [lotId, companyId, 'T1', 68.84]
  );
  await db.query(
    'INSERT INTO historical_imports(id,company_id,idempotency_key,imported_by,source,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [importId, companyId, 'test-import', userId, 'test', '{}']
  );

  return { companyId, userId, cropId, lotId, campaignId, importId };
}

async function addHistoricalCycle(db, { companyId, campaignId, lotId, cropId, importId }, areaHa) {
  const { rows } = await db.query(
    `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode,historical_import_id)
     VALUES($1,$2,$3,$4,'2025-11-01',$5,'HISTORICAL_NO_STOCK',$6) RETURNING *`,
    [companyId, campaignId, lotId, cropId, areaHa, importId]
  );
  return rows[0];
}

test('explicit measurement closure preserves adopted cycle facts and creates no harvest', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 68.84);
    const ctrl = loadHarvestController(makePool(db));
    const request = makeRequest(tenant, {
      finalized_date: '2026-04-15', reason: 'measurement_difference',
      notes: 'Synthetic documented measurement difference.',
      client_timezone: 'America/Argentina/Buenos_Aires',
    });
    request.params.assignmentId = cycle.id;
    const { res, getStatus } = makeResponse();
    let error;
    await ctrl.finalizeHarvestCycle(request, res, e => { error = e; });
    if (error) throw error;
    assert.equal(getStatus(), 201);
    const after = (await db.query('SELECT * FROM crop_assignments WHERE id=$1', [cycle.id])).rows[0];
    for (const key of ['area_ha','start_date','crop_id','lot_id','campaign_id','inventory_impact_mode','historical_import_id'])
      assert.deepEqual(after[key], cycle[key], key);
    assert.equal(after.harvest_closure_source, 'manual');
    assert.equal((await db.query('SELECT count(*)::int n FROM harvest_records')).rows[0].n, 0);
    const closure = (await db.query('SELECT * FROM harvest_cycle_closures')).rows[0];
    assert.equal(Number(closure.remaining_area_ha), 68.84);
  } finally { await db.close(); }
});

function makeRequest(tenant, body) {
  return {
    body,
    params: {},
    query: body,
    user: { company_id: tenant.companyId, id: tenant.userId },
  };
}

test('HTTP real route: adopted closure, lost response replay, permissions, tenant, payload conflict and protected mutations', async () => {
  const db=await setupDb();let server;
  try {
    const express=require('express'),pool=makePool(db),ctrl=loadHarvestController(pool);
    const tenant=await setupTenant(db),cycle=await addHistoricalCycle(db,tenant,44);
    await db.query('UPDATE users SET role=3 WHERE id=$1',[tenant.userId]);
    const filename=path.join(__dirname,'../routes/harvestRecords.js'),actual=createRequire(filename);
    function load(file,overrides){const module={exports:{}};const actualFile=createRequire(file);
      vm.runInNewContext(fs.readFileSync(file,'utf8'),{module,exports:module.exports,console,require:n=>Object.hasOwn(overrides,n)?overrides[n]:actualFile(n)},{filename:file});return module.exports;}
    const historical=load(path.join(__dirname,'../middleware/historicalOperations.js'),{'../db/supabaseClient':{pool}});
    const users={admin:{id:tenant.userId,company_id:tenant.companyId,role:3,enabled:true},
      denied:{id:tenant.userId,company_id:tenant.companyId,role:3,enabled:true,custom_permissions:[]},
      foreign:{id:randomUUID(),company_id:randomUUID(),role:3,enabled:true}};
    const auth=(req,res,next)=>{req.user=users[req.headers.authorization];return req.user?next():res.status(401).json({message:'Unauthorized'});};
    const router=load(filename,{'../controllers/harvestRecords':ctrl,
      '../controllers/harvestResults':new Proxy({}, {get:()=>()=>{throw Error('Unexpected results endpoint');}}),
      '../middleware/checkJwt':auth,'../middleware/userData':(_q,_s,next)=>next(),
      '../middleware/historicalOperations':historical});
    const app=express();app.use(express.json());app.use(router);
    app.use((e,_q,res,_next)=>res.status(e.status||500).json({message:e.message}));
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const base='http://127.0.0.1:'+server.address().port;
    const key=randomUUID(),body={finalized_date:'2026-04-15',reason:'measurement_difference',notes:'Synthetic measured difference',client_timezone:'America/Argentina/Buenos_Aires'};
    const send=async(user='admin',payload=body,k=key,url=`/cycles/${cycle.id}/finalize`,method='POST')=>{
      const r=await fetch(base+url,{method,headers:{'Content-Type':'application/json',Authorization:user,'Idempotency-Key':k},body:JSON.stringify(payload)});
      return {status:r.status,body:await r.json()};};
    assert.equal((await send('missing')).status,401);
    assert.equal((await send('denied')).status,403);
    assert.equal((await send('foreign')).status,404);
    const harvestBody={lot_id:tenant.lotId,crop_id:tenant.cropId,harvest_date:'2026-04-15',production_kg:1234,harvested_area_ha:20,
      registered_retroactively:true,retroactive_reason:'pending_record',registration_timezone:'America/Argentina/Buenos_Aires'};
    const harvestKey=randomUUID(),created=await send('admin',harvestBody,harvestKey,'/');
    assert.equal(created.status,201);assert.deepEqual(await send('admin',harvestBody,harvestKey,'/'),created);
    await db.query("UPDATE harvest_records SET inventory_impact_mode='HISTORICAL_NO_STOCK',historical_import_id=$2 WHERE id=$1",[created.body.id,tenant.importId]);
    const before=(await db.query('SELECT * FROM crop_assignments WHERE id=$1',[cycle.id])).rows[0];
    const first=await send();assert.equal(first.status,201); // Ignore first delivery, then retry after commit.
    assert.deepEqual(await send(),first);
    assert.equal((await send('denied')).status,403); // Replay remains authorized.
    assert.equal((await send('foreign')).status,404);
    assert.equal((await send('admin',{...body,notes:'changed'})).status,409);
    const rejectedKey=randomUUID(),rejected=await send('admin',body,rejectedKey);
    assert.equal(rejected.status,409);assert.equal(rejected.body.intent_outcome,'rejected');
    assert.deepEqual(await send('admin',body,rejectedKey),rejected);
    const invalidKey=randomUUID(),invalid=await send('admin',harvestBody,invalidKey,'/');
    assert.equal(invalid.status,409);assert.equal(invalid.body.intent_outcome,'rejected');
    assert.deepEqual(await send('admin',harvestBody,invalidKey,'/'),invalid);
    const toggle=await send('admin',{},randomUUID(),`/${created.body.id}/disable`,'PATCH');
    assert.equal(toggle.status,409);assert.match(toggle.body.message,/reapertura auditada/);
    assert.equal((await db.query('SELECT enabled FROM harvest_records WHERE id=$1',[created.body.id])).rows[0].enabled,true);
    assert.equal((await send('admin',{...body,inventory_impact_mode:'NORMAL'})).status,400);
    assert.equal((await db.query('SELECT count(*)::int n FROM harvest_cycle_closures')).rows[0].n,1);
    assert.equal((await db.query('SELECT count(*)::int n FROM harvest_closure_requests WHERE closure_id IS NOT NULL')).rows[0].n,1);
    const after=(await db.query('SELECT * FROM crop_assignments WHERE id=$1',[cycle.id])).rows[0];
    for(const field of ['area_ha','start_date','crop_id','lot_id','company_id','campaign_id','inventory_impact_mode','historical_import_id'])assert.deepEqual(after[field],before[field]);
    await assert.rejects(db.query('UPDATE crop_assignments SET area_ha=45 WHERE id=$1',[cycle.id]),/cannot be recalculated/);
    assert.equal((await db.query('SELECT count(*)::int n FROM harvest_records')).rows[0].n,1);
  }finally{if(server)await new Promise(resolve=>server.close(resolve));await db.close();}
});

test('documented closure after partial harvest rejects duplicate and foreign-tenant closure without changing evidence', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 44);
    const ctrl = loadHarvestController(makePool(db));
    const create = makeRequest(tenant, {
      lot_id: tenant.lotId, crop_id: tenant.cropId, harvest_date: '2026-04-15',
      production_kg: 1234, harvested_area_ha: 43,
      registered_retroactively: true, retroactive_reason: 'pending_record',
      retroactive_notes: null, registration_timezone: 'America/Argentina/Buenos_Aires',
    });
    await ctrl.createHarvestRecord(create, makeResponse().res, e => { throw e; });
    const harvestBefore = (await db.query('SELECT * FROM harvest_records')).rows;
    const linksBefore = (await db.query('SELECT * FROM harvest_crop_assignments')).rows;
    const body = { finalized_date:'2026-04-15',reason:'measurement_difference',
      notes:'Synthetic measured residual of 1 ha.',client_timezone:'America/Argentina/Buenos_Aires' };
    const finalize = async companyId => {
      const request = makeRequest({...tenant,companyId},body);
      request.params.assignmentId = cycle.id;
      let error;
      const response = makeResponse();
      await ctrl.finalizeHarvestCycle(request,response.res,e=>{error=e;});
      return {error,...response};
    };
    assert.equal((await finalize(randomUUID())).error.status,404);
    const result = await finalize(tenant.companyId);
    if (result.error) throw result.error;
    assert.equal(result.getStatus(),201);
    assert.equal(Number(result.getBody().harvested_area_ha),43);
    assert.equal(Number(result.getBody().remaining_area_ha),1);
    assert.equal((await finalize(tenant.companyId)).error.status,409);
    assert.equal((await db.query('SELECT count(*)::int n FROM harvest_cycle_closures')).rows[0].n,1);
    assert.deepEqual((await db.query('SELECT * FROM harvest_records')).rows,harvestBefore);
    assert.deepEqual((await db.query('SELECT * FROM harvest_crop_assignments')).rows,linksBefore);
    const after=(await db.query('SELECT * FROM crop_assignments WHERE id=$1',[cycle.id])).rows[0];
    for(const key of ['area_ha','start_date','crop_id','lot_id','campaign_id','inventory_impact_mode','historical_import_id'])
      assert.deepEqual(after[key],cycle[key],key);
  } finally { await db.close(); }
});

function makeResponse() {
  let status, json;
  const res = {
    status(s) { status = s; return res; },
    json(v) { json = v; return v; },
  };
  return { res, getStatus: () => status, getBody: () => json };
}

async function withCycleFlag(db, value, action) {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('growsync.harvest_cycle_write',$1,true)", [value]);
    assert.equal((await db.query("SELECT current_setting('growsync.harvest_cycle_write',true) AS v")).rows[0].v, value);
    const result = await action();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

// T1 exact case: 68.84ha historical cycle, 68ha harvest, 188 310 kg.
// Expected: 201, end_date NULL (remaining 0.84ha), harvest_closure_source NULL, no UPDATE error.
test('T1: harvest on 68.84ha historical cycle with 68ha leaves cycle open', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);
    await addHistoricalCycle(db, tenant, 68.84);

    const { res, getStatus, getBody } = makeResponse();
    let caughtError;
    await ctrl.createHarvestRecord(
      makeRequest(tenant, {
        lot_id: tenant.lotId,
        crop_id: tenant.cropId,
        harvest_date: '2026-04-15',
        production_kg: 188310,
        harvested_area_ha: 68,
        registered_retroactively: true,
        retroactive_reason: 'pending_record',
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { caughtError = e; }
    );

    if (caughtError) throw caughtError;
    assert.equal(getStatus(), 201, `Expected 201, got ${getStatus()}: ${caughtError?.message}`);

    const { rows: [cycle] } = await db.query('SELECT end_date, harvest_closure_source FROM crop_assignments');
    assert.equal(cycle.end_date, null, 'end_date must stay NULL when 0.84ha remains');
    assert.equal(cycle.harvest_closure_source, null, 'harvest_closure_source must stay NULL');

    const { rows: harvests } = await db.query('SELECT * FROM harvest_records WHERE enabled=true');
    assert.equal(harvests.length, 1);
    assert.equal(Number(harvests[0].harvested_area_ha), 68);
    assert.equal(Number(harvests[0].production_kg), 188310);
  } finally {
    await db.close();
  }
});

// Partial harvests: 40ha then 28.84ha close the cycle exactly.
test('partial harvests accumulate and close cycle automatically', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);
    await addHistoricalCycle(db, tenant, 68.84);

    const base = {
      lot_id: tenant.lotId,
      crop_id: tenant.cropId,
      production_kg: 100,
      retroactive_notes: null,
      registration_timezone: 'America/Argentina/Buenos_Aires',
    };

    // First harvest: 40ha
    const { res: r1, getStatus: s1 } = makeResponse();
    let e1;
    await ctrl.createHarvestRecord(makeRequest(tenant, { ...base, harvest_date: '2026-04-10', harvested_area_ha: 40,
      registered_retroactively: true, retroactive_reason: 'pending_record' }), r1, (e) => { e1 = e; });
    if (e1) throw e1;
    assert.equal(s1(), 201);

    const { rows: [after1] } = await db.query('SELECT end_date, harvest_closure_source FROM crop_assignments');
    assert.equal(after1.end_date, null, 'cycle still open after 40ha');

    // Second harvest: 28.84ha — closes cycle exactly (40 + 28.84 = 68.84)
    const { res: r2, getStatus: s2 } = makeResponse();
    let e2;
    await ctrl.createHarvestRecord(makeRequest(tenant, { ...base, harvest_date: '2026-04-20', harvested_area_ha: 28.84,
      registered_retroactively: true, retroactive_reason: 'pending_record' }), r2, (e) => { e2 = e; });
    if (e2) throw e2;
    assert.equal(s2(), 201);

    const { rows: [after2] } = await db.query('SELECT end_date::text, harvest_closure_source FROM crop_assignments');
    assert.equal(after2.end_date, '2026-04-20', 'cycle closed on last harvest date');
    assert.equal(after2.harvest_closure_source, 'automatic');
  } finally {
    await db.close();
  }
});

// Trigger blocks core field changes on HISTORICAL_NO_STOCK cycles (unconditional).
test('trigger blocks immutable field changes on historical cycle regardless of session config', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 68.84);

    // Attempt to change crop_id directly — always blocked.
    await assert.rejects(
      db.query('UPDATE crop_assignments SET crop_id=$1 WHERE id=$2', [randomUUID(), cycle.id]),
      (err) => {
        assert.match(err.message, /Historical productive cycles cannot be recalculated/);
        return true;
      }
    );

    // Even with the config set, changing an immutable field is blocked.
    await assert.rejects(
      withCycleFlag(db, 'on', () => db.query('UPDATE crop_assignments SET area_ha=1 WHERE id=$1', [cycle.id])),
      (err) => {
        assert.match(err.message, /Historical productive cycles cannot be recalculated/);
        return true;
      }
    );
  } finally {
    await db.close();
  }
});

// Trigger allows lifecycle change only when config is set.
test('trigger allows end_date update on historical cycle when config is on', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 68.84);

    // Without config (auto-commit, no active transaction): lifecycle change is blocked.
    await assert.rejects(
      db.query("UPDATE crop_assignments SET end_date='2026-04-20', harvest_closure_source='automatic' WHERE id=$1", [cycle.id]),
      (err) => {
        assert.match(err.message, /Historical productive cycles cannot be recalculated/);
        return true;
      }
    );

    // With config in the same transaction: allowed.
    // set_config with is_local=true is transaction-local; must share the transaction with the UPDATE.
    await db.query('BEGIN');
    await db.query("SELECT set_config('growsync.harvest_cycle_write','on',true)");
    await db.query(
      "UPDATE crop_assignments SET end_date='2026-04-20', harvest_closure_source='automatic' WHERE id=$1",
      [cycle.id]
    );
    await db.query('COMMIT');
    const { rows: [row] } = await db.query('SELECT end_date::text, harvest_closure_source FROM crop_assignments WHERE id=$1', [cycle.id]);
    assert.equal(row.end_date, '2026-04-20');
    assert.equal(row.harvest_closure_source, 'automatic');
  } finally {
    await db.close();
  }
});

// Config absent → IS NOT DISTINCT FROM 'on' returns FALSE → lifecycle change blocked.
test('trigger blocks lifecycle change when config is absent (NULL)', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 68.84);

    // Verify config is absent (returns NULL via missing_ok=true).
    const { rows: [row] } = await db.query("SELECT current_setting('growsync.harvest_cycle_write',true) AS v");
    assert.equal(row.v, null, 'config must be absent at start of test');

    await assert.rejects(
      db.query("UPDATE crop_assignments SET end_date='2026-04-20', harvest_closure_source='automatic' WHERE id=$1", [cycle.id]),
      /Historical productive cycles cannot be recalculated/
    );
  } finally {
    await db.close();
  }
});

// Config set to 'off': lifecycle change blocked.
test('trigger blocks lifecycle change when config is off', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 68.84);

    await assert.rejects(
      withCycleFlag(db, 'off', () => db.query("UPDATE crop_assignments SET end_date='2026-04-20', harvest_closure_source='automatic' WHERE id=$1", [cycle.id])),
      /Historical productive cycles cannot be recalculated/
    );
  } finally {
    await db.close();
  }
});

// NORMAL cycle: recalculate still works unchanged.
test('recalculate works normally on NORMAL cycle (no regression)', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);

    // Insert a NORMAL (non-historical) cycle.
    await db.query(
      "INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode) VALUES($1,$2,$3,$4,'2025-11-01',68.84,'NORMAL')",
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId]
    );

    const { res, getStatus } = makeResponse();
    let caughtError;
    await ctrl.createHarvestRecord(
      makeRequest(tenant, {
        lot_id: tenant.lotId,
        crop_id: tenant.cropId,
        harvest_date: '2026-04-15',
        production_kg: 100,
        harvested_area_ha: 68.84,
        registered_retroactively: true,
        retroactive_reason: 'pending_record',
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { caughtError = e; }
    );

    if (caughtError) throw caughtError;
    assert.equal(getStatus(), 201);

    const { rows: [cycle] } = await db.query('SELECT end_date::text, harvest_closure_source FROM crop_assignments');
    assert.equal(cycle.end_date, '2026-04-15');
    assert.equal(cycle.harvest_closure_source, 'automatic');
  } finally {
    await db.close();
  }
});

// Legacy-closed historical cycles: allocate() blocks new harvests regardless of config.
test('legacy-closed historical cycle blocks new harvest', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);

    // Insert historical cycle that is already legacy-closed.
    await db.query(
      `INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,end_date,area_ha,
         harvest_closure_source,inventory_impact_mode,historical_import_id)
       VALUES($1,$2,$3,$4,'2025-11-01','2026-04-10',68.84,'legacy','HISTORICAL_NO_STOCK',$5)`,
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId, tenant.importId]
    );

    const { res } = makeResponse();
    let caughtError;
    await ctrl.createHarvestRecord(
      makeRequest(tenant, {
        lot_id: tenant.lotId,
        crop_id: tenant.cropId,
        harvest_date: '2026-04-05',
        production_kg: 100,
        harvested_area_ha: 10,
        registered_retroactively: true,
        retroactive_reason: 'pending_record',
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { caughtError = e; }
    );

    assert.ok(caughtError, 'must throw for legacy-closed cycle');
    assert.match(caughtError.message, /legacy/i);
  } finally {
    await db.close();
  }
});

// inventory_impact_mode and historical_import_id are immutable even with config set.
test('trigger protects inventory_impact_mode and historical_import_id unconditionally', async () => {
  const db = await setupDb();
  try {
    const tenant = await setupTenant(db);
    const cycle = await addHistoricalCycle(db, tenant, 68.84);

    // Even with the lifecycle config set, changing inventory_impact_mode is blocked.
    await assert.rejects(
      withCycleFlag(db, 'on', () => db.query("UPDATE crop_assignments SET inventory_impact_mode='NORMAL' WHERE id=$1", [cycle.id])),
      /Historical productive cycles cannot be recalculated/
    );
    await assert.rejects(
      withCycleFlag(db, 'on', () => db.query('UPDATE crop_assignments SET historical_import_id=NULL WHERE id=$1', [cycle.id])),
      /Historical productive cycles cannot be recalculated/
    );
  } finally {
    await db.close();
  }
});

// No unnecessary UPDATE: when end_date and harvest_closure_source don't change, no UPDATE is issued.
test('recalculate skips UPDATE when lifecycle fields have not changed', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);
    await addHistoricalCycle(db, tenant, 68.84);

    const updatedAtBefore = (await db.query('SELECT updated_at FROM crop_assignments')).rows[0].updated_at;

    // 68ha harvest on 68.84ha cycle → remaining 0.84ha → end_date stays NULL
    const { res, getStatus } = makeResponse();
    let err;
    await ctrl.createHarvestRecord(
      makeRequest(tenant, {
        lot_id: tenant.lotId,
        crop_id: tenant.cropId,
        harvest_date: '2026-04-15',
        production_kg: 188310,
        harvested_area_ha: 68,
        registered_retroactively: true,
        retroactive_reason: 'pending_record',
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { err = e; }
    );
    if (err) throw err;
    assert.equal(getStatus(), 201);

    // updated_at must not change because recalculate skipped the no-op UPDATE.
    const updatedAtAfter = (await db.query('SELECT updated_at FROM crop_assignments')).rows[0].updated_at;
    assert.deepEqual(updatedAtAfter, updatedAtBefore, 'updated_at must not change when lifecycle fields are unchanged');
  } finally {
    await db.close();
  }
});

// Rollback on error: a failed harvest leaves no orphaned records.
test('transaction rollback on error leaves no orphaned harvest_records', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);
    await addHistoricalCycle(db, tenant, 68.84);

    // Over-harvest: 100ha > 68.84ha → should fail.
    const { res } = makeResponse();
    let caughtError;
    await ctrl.createHarvestRecord(
      makeRequest(tenant, {
        lot_id: tenant.lotId,
        crop_id: tenant.cropId,
        harvest_date: '2026-04-15',
        production_kg: 100,
        harvested_area_ha: 100,
        registered_retroactively: false,
        retroactive_reason: null,
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { caughtError = e; }
    );

    assert.ok(caughtError, 'must fail on over-harvest');
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM harvest_records');
    assert.equal(rows[0].n, 0, 'rollback must leave no harvest_records');
  } finally {
    await db.close();
  }
});

// Multi-tenant isolation: historical cycle from company A is not visible to company B.
test('multi-tenant isolation: company B cannot harvest company A cycle', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenantA = await setupTenant(db);

    // Company B: different company, same lot UUID (coincidence) — reuses its own lot.
    const companyB = randomUUID();
    const userB = randomUUID();
    const campaignB = randomUUID();
    const cropB = randomUUID();
    const lotB = randomUUID();
    await db.query('INSERT INTO companies(id,name) VALUES($1,$2)', [companyB, 'B']);
    await db.query('INSERT INTO users(id,company_id,role,enabled) VALUES($1,$2,2,true)', [userB, companyB]);
    await db.query(
      "INSERT INTO campaigns(id,company_id,name,start_date,end_date) VALUES($1,$2,'X','2025-10-01','2026-05-31')",
      [campaignB, companyB]
    );
    await db.query("INSERT INTO crops(id,company_id,name) VALUES($1,$2,'Trigo')", [cropB, companyB]);
    await db.query(
      'INSERT INTO lots(id,company_id,name,area_ha,area,geom,enabled) VALUES($1,$2,$3,68.84,68.84,100,true)',
      [lotB, companyB, 'LoteB']
    );

    // A's historical cycle exists; B has no cycle at all.
    await addHistoricalCycle(db, tenantA, 68.84);

    // B tries to harvest their own lot — no cycle exists → 409.
    const tenantBReq = { companyId: companyB, userId: userB, lotId: lotB, cropId: cropB };
    const { res } = makeResponse();
    let caughtError;
    await ctrl.createHarvestRecord(
      makeRequest(tenantBReq, {
        lot_id: lotB,
        crop_id: cropB,
        harvest_date: '2026-04-15',
        production_kg: 100,
        harvested_area_ha: 10,
        registered_retroactively: true,
        retroactive_reason: 'pending_record',
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { caughtError = e; }
    );

    assert.ok(caughtError);
    assert.equal(caughtError.status, 409);

    // A's cycle is untouched.
    const { rows: [cycleA] } = await db.query('SELECT company_id FROM crop_assignments');
    assert.equal(cycleA.company_id, tenantA.companyId);
  } finally {
    await db.close();
  }
});

// registered_retroactively is trace-only: does NOT affect stock or historical status.
test('registered_retroactively=true is trace-only, not equivalent to historical adoption', async () => {
  const db = await setupDb();
  try {
    const pool = makePool(db);
    const ctrl = loadHarvestController(pool);
    const tenant = await setupTenant(db);

    // NORMAL cycle (not historical).
    await db.query(
      "INSERT INTO crop_assignments(company_id,campaign_id,lot_id,crop_id,start_date,area_ha,inventory_impact_mode) VALUES($1,$2,$3,$4,'2025-11-01',68.84,'NORMAL')",
      [tenant.companyId, tenant.campaignId, tenant.lotId, tenant.cropId]
    );

    const { res, getStatus } = makeResponse();
    let err;
    await ctrl.createHarvestRecord(
      makeRequest(tenant, {
        lot_id: tenant.lotId,
        crop_id: tenant.cropId,
        // past date → retroactive=true is required; the cycle itself is still NORMAL
        harvest_date: '2026-04-15',
        production_kg: 100,
        harvested_area_ha: 10,
        registered_retroactively: true,
        retroactive_reason: 'pending_record',
        retroactive_notes: null,
        registration_timezone: 'America/Argentina/Buenos_Aires',
      }),
      res,
      (e) => { err = e; }
    );
    if (err) throw err;
    assert.equal(getStatus(), 201);

    // The harvest_record must have registered_retroactively=true but inventory_impact_mode='NORMAL'.
    const { rows: [hr] } = await db.query('SELECT registered_retroactively, inventory_impact_mode FROM harvest_records');
    assert.equal(hr.registered_retroactively, true);
    assert.equal(hr.inventory_impact_mode, 'NORMAL');

    // The crop_assignment must remain NORMAL (not changed to historical by the harvest).
    const { rows: [ca] } = await db.query('SELECT inventory_impact_mode FROM crop_assignments');
    assert.equal(ca.inventory_impact_mode, 'NORMAL');
  } finally {
    await db.close();
  }
});
