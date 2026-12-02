// FIN-01B: real costs from Planning economic snapshots inside "Resultados por lote".
// Isolated PGlite with synthetic data. The economic tables below mirror the columns of migration 20261105 that the
// read model uses; the migration itself is not applied here (its triggers need a full Planning history fixture).
const { PGlite } = require(process.env.HARVEST_TEST_PGLITE || '@electric-sql/pglite');

const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = uid(1), B = uid(2);
const CAMPAIGN = uid(100), OTHER_CAMPAIGN = uid(103), SOY = uid(101), CORN = uid(102);
const LOT = n => uid(200 + n), SUB = n => uid(300 + n), CYCLE = n => uid(400 + n), REC = n => uid(500 + n), PLAN = n => uid(600 + n), SNAP = n => uid(700 + n), LINE = n => uid(800 + n);
const econ = { company_id: A, id: uid(9), role: 3 };                                    // role 3 = all permissions
const economicReader = { company_id: A, id: uid(9), role: 0, custom_permissions: ['harvest.view', 'planning.view', 'inventory.view'] };
const harvestOnly = { company_id: A, id: uid(9), role: 0, custom_permissions: ['harvest.view'] };

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE campaigns(id uuid PRIMARY KEY, company_id uuid, name text);
    CREATE TABLE crops(id uuid PRIMARY KEY, company_id uuid, name text);
    CREATE TABLE lots(id uuid PRIMARY KEY, company_id uuid, name text, area_ha numeric, area numeric);
    CREATE TABLE sub_lots(id uuid PRIMARY KEY, company_id uuid, lot_id uuid, name text, area_ha numeric);
    CREATE TABLE crop_assignments(id uuid PRIMARY KEY, company_id uuid, campaign_id uuid, lot_id uuid, sub_lot_id uuid, crop_id uuid, area_ha numeric(12,2), end_date date);
    CREATE TABLE harvest_records(id uuid PRIMARY KEY, company_id uuid, lot_id uuid, sub_lot_id uuid, crop_id uuid, campaign_id uuid,
      production_kg numeric(14,2), harvested_area_ha numeric(10,2), enabled boolean NOT NULL DEFAULT true);
    CREATE TABLE harvest_crop_assignments(harvest_id uuid, crop_assignment_id uuid, harvested_area_ha numeric(12,2));
    CREATE TABLE planning(id uuid PRIMARY KEY, company_id uuid, enabled boolean DEFAULT true);
    CREATE TABLE economic_snapshots(id uuid PRIMARY KEY, company_id uuid, planning_id uuid, revision integer, supersedes_id uuid UNIQUE, campaign_id uuid,
      effective_date date, activity_type_snapshot text, request_hash text DEFAULT 'secret-hash', idempotency_key text DEFAULT 'secret-key', created_txid bigint DEFAULT 99);
    CREATE TABLE economic_snapshot_lines(id uuid PRIMARY KEY, company_id uuid, snapshot_id uuid, kind text, cost_status text, amount_usd numeric(40,12),
      product_name_snapshot text, quantity numeric(20,6), unit_snapshot text);
    CREATE TABLE economic_snapshot_targets(id uuid PRIMARY KEY, company_id uuid, snapshot_id uuid, lot_id uuid, sub_lot_id uuid, beneficiary_crop_id uuid, allocation_weight numeric(20,12));
  `);
  for (const company of [A, B]) {
    const mine = company === A;
    await db.query("INSERT INTO campaigns VALUES($1,$2,'Gruesa 2026/27')", [mine ? CAMPAIGN : uid(110), company]);
    await db.query("INSERT INTO crops VALUES($1,$2,'Soja'),($3,$2,'MaÃ­z')", [mine ? SOY : uid(111), company, mine ? CORN : uid(112)]);
  }
  await db.query("INSERT INTO campaigns VALUES($1,$2,'Fina 2027')", [OTHER_CAMPAIGN, A]);
  const pool = { query: (sql, args = []) => db.query(sql, args) };
  let lineSeq = 0, targetSeq = 0;
  const api = {
    db, pool,
    lot: (n, name, area, company = A) => db.query('INSERT INTO lots VALUES($1,$2,$3,$4,$4)', [LOT(n), company, name, area]),
    sub: (n, lotN, name, area) => db.query('INSERT INTO sub_lots VALUES($1,$2,$3,$4,$5)', [SUB(n), A, LOT(lotN), name, area]),
    cycle: (n, lotN, { subN = null, crop = SOY, area, end = null, campaign = CAMPAIGN }) =>
      db.query('INSERT INTO crop_assignments VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [CYCLE(n), A, campaign, LOT(lotN), subN && SUB(subN), crop, area, end]),
    record: async (n, lotN, { subN = null, crop = SOY, campaign = CAMPAIGN, kg, ha, cycleN }) => {
      await db.query('INSERT INTO harvest_records(id,company_id,lot_id,sub_lot_id,crop_id,campaign_id,production_kg,harvested_area_ha) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [REC(n), A, LOT(lotN), subN && SUB(subN), crop, campaign, kg, ha]);
      if (cycleN) await db.query('INSERT INTO harvest_crop_assignments VALUES($1,$2,$3)', [REC(n), CYCLE(cycleN), ha]);
    },
    // A sealed economic snapshot: lines [{kind, amount (null = pending), name}], targets [{lotN, subN, crop, weight}].
    snapshot: async (n, planningN, { company = A, campaign = CAMPAIGN, revision = 1, supersedes = null, activity = 'FumigaciÃ³n', date = '2027-01-10', lines = [], targets = [], enabled = true } = {}) => {
      await db.query('INSERT INTO planning VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [PLAN(planningN), company, enabled]);
      await db.query('INSERT INTO economic_snapshots(id,company_id,planning_id,revision,supersedes_id,campaign_id,effective_date,activity_type_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [SNAP(n), company, PLAN(planningN), revision, supersedes && SNAP(supersedes), campaign, date, activity]);
      for (const line of lines) {
        await db.query('INSERT INTO economic_snapshot_lines VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [LINE(++lineSeq), company, SNAP(n), line.kind || 'product', line.amount == null ? 'pending' : 'confirmed', line.amount ?? null, line.kind === 'labor' ? null : (line.name || 'Glifosato'), line.kind === 'labor' ? null : 10, line.kind === 'labor' ? null : 'L']);
      }
      for (const t of targets) {
        await db.query('INSERT INTO economic_snapshot_targets VALUES($1,$2,$3,$4,$5,$6,$7)',
          [uid(900 + ++targetSeq), company, SNAP(n), LOT(t.lotN), t.subN ? SUB(t.subN) : null, t.crop || SOY, t.weight ?? '1.000000000000']);
      }
    },
  };
  return api;
}

module.exports = { setup, uid, A, B, CAMPAIGN, OTHER_CAMPAIGN, SOY, CORN, LOT, SUB, economicReader, harvestOnly };

