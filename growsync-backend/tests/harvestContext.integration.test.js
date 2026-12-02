// Isolated tests for P0/P1 harvest context fixes.
// P0: resolveHarvestTarget now rejects lots/sublots without geometry (400).
// P1: assertFutureCropStart no longer depends on PostGIS geometry intersection.
//
// resolveHarvestTarget is tested with a mock client (PostGIS unavailable in PGlite).
// assertFutureCropStart is tested against a real PGlite instance (new query has no PostGIS).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { PGlite } = require(process.env.HARVEST_TEST_PGLITE || '@electric-sql/pglite');

const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const C1 = uid(1);   // company A
const C2 = uid(2);   // company B (cross-tenant)
const LOT1 = uid(10);
const LOT2 = uid(11);
const CROP1 = uid(20);
const CROP2 = uid(21);
const SUB1 = uid(30);
const SUB2 = uid(31);

// Load resolveHarvestTarget and assertFutureCropStart from the controller via vm.
// The functions are not exported; we append extra exports before evaluation.
function loadHarvestFunctions() {
  const file = require.resolve('../controllers/harvestRecords');
  const realRequire = createRequire(file);
  const mod = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(file, 'utf8') + `\n` +
    `module.exports.__resolveHarvestTarget = resolveHarvestTarget;\n` +
    `module.exports.__assertFutureCropStart = assertFutureCropStart;\n`,
    {
      module: mod,
      exports: mod.exports,
      console,
      require: id => {
        if (id.includes('supabaseClient')) return { pool: {} };
        if (id.includes('requirePermission')) return () => {};
        return realRequire(id);
      },
    }
  );
  return mod.exports;
}

// Mock client that always returns the given rows, regardless of query.
function mockClient(rows) {
  return { query: async () => ({ rows }) };
}

// A valid base row for resolveHarvestTarget (lot-level, with geometry).
const BASE_LOT_ROW = {
  lot_id: LOT1,
  lot_name: 'Campo Sur',
  lot_enabled: true,
  lot_area_ha: '50.00',
  lot_geom: 'POLYGON((0 0,1 0,1 1,0 1,0 0))',  // non-null = geometry present
  sub_lot_id: null,
  sub_lot_name: null,
  sub_lot_area_ha: null,
  sub_lot_geom: null,
  layout_status: null,
  active_sub_lots_count: 0,
};

// ─── P0: resolveHarvestTarget geometry validation ────────────────────────────

test('P0: lote sin geometría devuelve 400 con mensaje específico', async () => {
  const { __resolveHarvestTarget } = loadHarvestFunctions();
  const client = mockClient([{ ...BASE_LOT_ROW, lot_geom: null }]);
  await assert.rejects(
    () => __resolveHarvestTarget(client, C1, LOT1, null),
    err => {
      assert.equal(err.status, 400);
      assert.match(err.message, /geometría/);
      assert.match(err.message, /lote/i);
      return true;
    }
  );
});

test('P0: sublote sin geometría devuelve 400 con mensaje específico de sublote', async () => {
  const { __resolveHarvestTarget } = loadHarvestFunctions();
  const row = {
    ...BASE_LOT_ROW,
    lot_geom: 'POLYGON((0 0,1 0,1 1,0 1,0 0))',  // lote tiene geom
    sub_lot_id: SUB1,
    sub_lot_name: 'Norte',
    sub_lot_area_ha: '25.00',
    sub_lot_geom: null,  // sublote sin geom
    layout_status: 'active',
    active_sub_lots_count: 2,
  };
  const client = mockClient([row]);
  await assert.rejects(
    () => __resolveHarvestTarget(client, C1, LOT1, SUB1),
    err => {
      assert.equal(err.status, 400);
      assert.match(err.message, /geometría/);
      assert.match(err.message, /sublote/i);
      return true;
    }
  );
});

test('P0: lote con geometría válida pasa sin error', async () => {
  const { __resolveHarvestTarget } = loadHarvestFunctions();
  const client = mockClient([{ ...BASE_LOT_ROW }]);
  const result = await __resolveHarvestTarget(client, C1, LOT1, null);
  assert.equal(result.lot_id, LOT1);
  assert.equal(Number(result.selected_area_ha), 50);
});

test('P0: sublote con geometría válida pasa sin error', async () => {
  const { __resolveHarvestTarget } = loadHarvestFunctions();
  const row = {
    ...BASE_LOT_ROW,
    sub_lot_id: SUB1,
    sub_lot_name: 'Norte',
    sub_lot_area_ha: '25.00',
    sub_lot_geom: 'POLYGON((0 0,0.5 0,0.5 1,0 1,0 0))',
    layout_status: 'active',
  };
  const client = mockClient([row]);
  const result = await __resolveHarvestTarget(client, C1, LOT1, SUB1);
  assert.equal(result.sub_lot_id, SUB1);
  assert.equal(Number(result.selected_area_ha), 25);
});

test('P0: lote no encontrado devuelve 404', async () => {
  const { __resolveHarvestTarget } = loadHarvestFunctions();
  const client = mockClient([]);
  await assert.rejects(
    () => __resolveHarvestTarget(client, C1, LOT1, null),
    err => { assert.equal(err.status, 404); return true; }
  );
});

test('P0: lote deshabilitado devuelve 400', async () => {
  const { __resolveHarvestTarget } = loadHarvestFunctions();
  const client = mockClient([{ ...BASE_LOT_ROW, lot_enabled: false }]);
  await assert.rejects(
    () => __resolveHarvestTarget(client, C1, LOT1, null),
    err => { assert.equal(err.status, 400); assert.match(err.message, /deshabilitado/i); return true; }
  );
});

// ─── P1: assertFutureCropStart without PostGIS ───────────────────────────────

async function setupAssignmentsDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE crop_assignments (
      id uuid PRIMARY KEY,
      company_id uuid NOT NULL,
      lot_id uuid NOT NULL,
      sub_lot_id uuid,
      crop_id uuid NOT NULL,
      campaign_id uuid,
      start_date date NOT NULL,
      end_date date
    );
  `);
  return db;
}

test('P1: detecta asignación futura y lanza 400 sin dependencia de geometría', async () => {
  const db = await setupAssignmentsDb();
  try {
    // Assignment starts 2026-12-01, harvest_date = 2026-10-01 → future crop
    await db.query(
      `INSERT INTO crop_assignments(id,company_id,lot_id,sub_lot_id,crop_id,start_date)
       VALUES($1,$2,$3,NULL,$4,'2026-12-01')`,
      [uid(1), C1, LOT1, CROP1]
    );
    const { __assertFutureCropStart } = loadHarvestFunctions();
    const client = { query: (sql, args) => db.query(sql, args) };
    const target = { lot_id: LOT1, sub_lot_id: null };
    await assert.rejects(
      () => __assertFutureCropStart(client, C1, target, CROP1, '2026-10-01'),
      err => { assert.equal(err.status, 400); assert.match(err.message, /anterior/); return true; }
    );
  } finally { await db.close(); }
});

test('P1: no lanza cuando no hay asignación futura', async () => {
  const db = await setupAssignmentsDb();
  try {
    // Assignment start_date is in the past relative to harvest_date
    await db.query(
      `INSERT INTO crop_assignments(id,company_id,lot_id,sub_lot_id,crop_id,start_date)
       VALUES($1,$2,$3,NULL,$4,'2026-04-01')`,
      [uid(1), C1, LOT1, CROP1]
    );
    const { __assertFutureCropStart } = loadHarvestFunctions();
    const client = { query: (sql, args) => db.query(sql, args) };
    const target = { lot_id: LOT1, sub_lot_id: null };
    // Should not throw
    await __assertFutureCropStart(client, C1, target, CROP1, '2026-10-01');
  } finally { await db.close(); }
});

test('P1: aislamiento tenant — asignación futura de otra empresa no es visible', async () => {
  const db = await setupAssignmentsDb();
  try {
    // Future assignment belongs to company C2, not C1
    await db.query(
      `INSERT INTO crop_assignments(id,company_id,lot_id,sub_lot_id,crop_id,start_date)
       VALUES($1,$2,$3,NULL,$4,'2026-12-01')`,
      [uid(1), C2, LOT1, CROP1]
    );
    const { __assertFutureCropStart } = loadHarvestFunctions();
    const client = { query: (sql, args) => db.query(sql, args) };
    const target = { lot_id: LOT1, sub_lot_id: null };
    // Should not throw: C1 has no future assignment even though C2 does
    await __assertFutureCropStart(client, C1, target, CROP1, '2026-10-01');
  } finally { await db.close(); }
});

test('P1: target sublote — asignación futura en lote completo es detectada', async () => {
  const db = await setupAssignmentsDb();
  try {
    // Whole-lot assignment (sub_lot_id = NULL), future start
    await db.query(
      `INSERT INTO crop_assignments(id,company_id,lot_id,sub_lot_id,crop_id,start_date)
       VALUES($1,$2,$3,NULL,$4,'2026-12-01')`,
      [uid(1), C1, LOT1, CROP1]
    );
    const { __assertFutureCropStart } = loadHarvestFunctions();
    const client = { query: (sql, args) => db.query(sql, args) };
    const target = { lot_id: LOT1, sub_lot_id: SUB1 };
    // Whole-lot assignment covers the sublot → should detect as future
    await assert.rejects(
      () => __assertFutureCropStart(client, C1, target, CROP1, '2026-10-01'),
      err => { assert.equal(err.status, 400); return true; }
    );
  } finally { await db.close(); }
});

test('P1: target sublote — asignación futura en OTRO sublote no interfiere', async () => {
  const db = await setupAssignmentsDb();
  try {
    // Future assignment is for SUB2, not SUB1
    await db.query(
      `INSERT INTO crop_assignments(id,company_id,lot_id,sub_lot_id,crop_id,start_date)
       VALUES($1,$2,$3,$5,$4,'2026-12-01')`,
      [uid(1), C1, LOT1, CROP1, SUB2]
    );
    const { __assertFutureCropStart } = loadHarvestFunctions();
    const client = { query: (sql, args) => db.query(sql, args) };
    const target = { lot_id: LOT1, sub_lot_id: SUB1 };
    // SUB2 ≠ SUB1 and sub_lot_id IS NOT NULL → should not detect
    await __assertFutureCropStart(client, C1, target, CROP1, '2026-10-01');
  } finally { await db.close(); }
});
