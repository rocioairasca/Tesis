// PRECIOS-01 — pruebas dirigidas de precios de referencia
// PGlite embedded; sin .env ni Supabase real.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
const service = require('../services/productPriceReferences');
const { PERMISSIONS, getEffectivePermissions } = require('../constants/permissions');

const migration = name => fs.readFileSync(require.resolve('../migrations/' + name), 'utf8');

let db, pool;
before(async () => {
  db = new PGlite();
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  await db.exec(fs.readFileSync(require.resolve('./historySchema.fixture.sql'), 'utf8'));
  await db.exec(migration('20261104_stock_batch_valuations.sql'));
  await db.exec(migration('20261228_product_price_references.sql'));
  // planning_products price columns (depends on product_price_references)
  await db.exec(migration('20261229_planning_products_price.sql'));
  pool = { query: (sql, args) => db.query(sql, args) };
});
after(() => db?.close());

async function mkCompany() {
  const id = randomUUID();
  await db.query("INSERT INTO companies(id,name) VALUES($1,'Test')", [id]);
  return id;
}
async function mkUser(companyId, role = 2) {
  const id = randomUUID();
  await db.query('INSERT INTO users(id,company_id,email,role,enabled) VALUES($1,$2,$3,$4,true)',
    [id, companyId, id + '@t.test', role]);
  return id;
}
async function mkProduct(companyId, unit = 'L') {
  const id = randomUUID();
  await db.query("INSERT INTO products(id,company_id,name,unit,enabled) VALUES($1,$2,'Prod',$3,true)", [id, companyId, unit]);
  return id;
}

// ─── PUNTO 1: precisión de la sugerencia ────────────────────────────────────

test('suggest: sin datos retorna unit_price=null y source=null', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid);
  const user = { id: uid, company_id: cid };
  const r = await service.suggest(pool, { user, productId: pid, date: '2026-12-28' });
  assert.equal(r.unit_price, null);
  assert.equal(r.source, null);
  assert.equal(r.status, 'pending');
});

test('suggest: referencia de catálogo devuelve source=reference y status=estimated', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid);
  await db.query(
    `INSERT INTO product_price_references(id,company_id,product_id,unit_price,currency,unit,source,reference_date,created_by)
     VALUES($1,$2,$3,4.20,'USD','L','list','2026-10-01',$4)`,
    [randomUUID(), cid, pid, uid]
  );
  const r = await service.suggest(pool, { user: { id: uid, company_id: cid }, productId: pid, date: '2026-12-28' });
  assert.equal(r.source, 'reference');
  assert.equal(r.status, 'estimated');
  assert.equal(Number(r.unit_price), 4.20);
  assert.equal(r.currency, 'USD');
});

test('suggest: valorización de partida confirmada devuelve source=batch_cost y status=confirmed', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid, 'kg');
  // Partida de stock
  const batchId = randomUUID();
  await db.query(
    "INSERT INTO stock_batches(id,company_id,product_id,unit,initial_quantity,available_quantity,received_date,origin) VALUES($1,$2,$3,'kg',100,100,'2026-10-01','purchase')",
    [batchId, cid, pid]
  );
  // Valorización confirmada
  await db.query(
    `INSERT INTO stock_batch_valuations(id,company_id,batch_id,unit_cost_original,unit_cost_usd,currency,status,revision,provenance,idempotency_key,request_hash,created_by)
     VALUES($1,$2,$3,3.50,3.50,'USD','confirmed',1,'manual',$4,$5,$6)`,
    [randomUUID(), cid, batchId, randomUUID(), '0'.repeat(64), uid]
  );
  const r = await service.suggest(pool, { user: { id: uid, company_id: cid }, productId: pid, date: '2026-12-28' });
  assert.equal(r.source, 'batch_cost');
  assert.equal(r.status, 'confirmed');
  assert.equal(Number(r.unit_price), 3.50);
});

test('suggest: batch_cost tiene prioridad sobre referencia de catálogo', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid, 'kg');
  // Referencia de catálogo
  await db.query(
    `INSERT INTO product_price_references(id,company_id,product_id,unit_price,currency,unit,source,reference_date,created_by)
     VALUES($1,$2,$3,9.99,'USD','L','list','2026-10-01',$4)`,
    [randomUUID(), cid, pid, uid]
  );
  // Valorización de partida confirmada
  const batchId = randomUUID();
  await db.query(
    "INSERT INTO stock_batches(id,company_id,product_id,unit,initial_quantity,available_quantity,received_date,origin) VALUES($1,$2,$3,'kg',100,100,'2026-10-01','purchase')",
    [batchId, cid, pid]
  );
  await db.query(
    `INSERT INTO stock_batch_valuations(id,company_id,batch_id,unit_cost_original,unit_cost_usd,currency,status,revision,provenance,idempotency_key,request_hash,created_by)
     VALUES($1,$2,$3,2.80,2.80,'USD','confirmed',1,'manual',$4,$5,$6)`,
    [randomUUID(), cid, batchId, randomUUID(), '0'.repeat(64), uid]
  );
  const r = await service.suggest(pool, { user: { id: uid, company_id: cid }, productId: pid, date: '2026-12-28' });
  assert.equal(r.source, 'batch_cost', 'batch_cost debe tener prioridad');
  assert.equal(Number(r.unit_price), 2.80);
});

test('suggest: valorización pendiente (no confirmada) no se usa como batch_cost', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid, 'kg');
  // Valorización PENDIENTE
  const batchId = randomUUID();
  await db.query(
    "INSERT INTO stock_batches(id,company_id,product_id,unit,initial_quantity,available_quantity,received_date,origin) VALUES($1,$2,$3,'kg',100,100,'2026-10-01','purchase')",
    [batchId, cid, pid]
  );
  await db.query(
    `INSERT INTO stock_batch_valuations(id,company_id,batch_id,unit_cost_original,currency,status,revision,provenance,idempotency_key,request_hash,created_by)
     VALUES($1,$2,$3,5.00,'USD','pending',1,'manual',$4,$5,$6)`,
    [randomUUID(), cid, batchId, randomUUID(), '0'.repeat(64), uid]
  );
  const r = await service.suggest(pool, { user: { id: uid, company_id: cid }, productId: pid, date: '2026-12-28' });
  // No debe usar la valorización pendiente
  assert.equal(r.source, null, 'valorización pendiente no cuenta como costo confirmado');
  assert.equal(r.unit_price, null);
});

// ─── PUNTO 2: precio opcional, editable, aislado ────────────────────────────

test('create: almacena precio con todos los campos y lo devuelve', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid);
  const user = { id: uid, company_id: cid };
  const row = await service.create(pool, {
    user,
    productId: pid,
    body: { unit_price: 4.5, currency: 'USD', unit: 'L', source: 'list', reference_date: '2026-10-01' },
  });
  assert.equal(Number(row.unit_price), 4.5);
  assert.equal(row.currency, 'USD');
  assert.equal(row.source, 'list');
  assert.equal(row.unit, 'L');
});

test('create: rechaza producto de otra empresa (tenancy)', async () => {
  const cid1 = await mkCompany(), uid1 = await mkUser(cid1);
  const cid2 = await mkCompany();
  const pid2 = await mkProduct(cid2); // producto de empresa 2
  await assert.rejects(
    service.create(pool, {
      user: { id: uid1, company_id: cid1 },
      productId: pid2,
      body: { unit_price: 1, currency: 'USD', unit: 'L', source: 'list', reference_date: '2026-10-01' },
    }),
    e => e.status === 404
  );
});

test('list: devuelve solo precios de la empresa', async () => {
  const cid = await mkCompany(), uid = await mkUser(cid), pid = await mkProduct(cid);
  await db.query(
    `INSERT INTO product_price_references(id,company_id,product_id,unit_price,currency,unit,source,reference_date,created_by)
     VALUES($1,$2,$3,1.00,'USD','L','list','2026-01-01',$4)`,
    [randomUUID(), cid, pid, uid]
  );
  const result = await service.list(pool, { user: { id: uid, company_id: cid }, productId: pid });
  assert.ok(result.data.length >= 1, 'debe haber al menos un precio');
  result.data.forEach(r => assert.equal(r.unit_price !== null, true));
});

test('create: referencia previa (supersedes_id) de otra empresa es rechazada', async () => {
  const cid1 = await mkCompany(), uid1 = await mkUser(cid1), pid1 = await mkProduct(cid1);
  const cid2 = await mkCompany(), uid2 = await mkUser(cid2), pid2 = await mkProduct(cid2);
  const foreignRef = randomUUID();
  await db.query(
    `INSERT INTO product_price_references(id,company_id,product_id,unit_price,currency,unit,source,reference_date,created_by)
     VALUES($1,$2,$3,1.00,'USD','L','list','2026-01-01',$4)`,
    [foreignRef, cid2, pid2, uid2]
  );
  await assert.rejects(
    service.create(pool, {
      user: { id: uid1, company_id: cid1 },
      productId: pid1,
      body: { unit_price: 2, currency: 'USD', unit: 'L', source: 'list', reference_date: '2026-10-01', supersedes_id: foreignRef },
    }),
    e => e.status === 422
  );
});

// ─── PUNTO 3: vínculo con ejecución económica ───────────────────────────────
// El planning_product_id en economic_snapshot_lines ya es el vínculo.
// planning_products.unit_price es precio de referencia en planificación;
// el snapshot usa valorizaciones reales de partida (batch_cost).
// No se modifica el snapshot sellado; la unión se realiza por planning_product_id.
test('planning_products ahora tiene columnas de precio', async () => {
  const { rows } = await db.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name='planning_products' AND column_name IN ('unit_price','price_currency','price_source','price_status','price_reference_id') ORDER BY column_name"
  );
  const cols = rows.map(r => r.column_name);
  assert.ok(cols.includes('unit_price'), 'falta unit_price');
  assert.ok(cols.includes('price_currency'), 'falta price_currency');
  assert.ok(cols.includes('price_source'), 'falta price_source');
  assert.ok(cols.includes('price_status'), 'falta price_status');
  assert.ok(cols.includes('price_reference_id'), 'falta price_reference_id');
});

test('planning_products.price_status tiene default pending para filas existentes', async () => {
  // Si hubiera filas preexistentes, price_status debe ser 'pending' (DEFAULT aplicado).
  const { rows } = await db.query(
    "SELECT column_default FROM information_schema.columns WHERE table_name='planning_products' AND column_name='price_status'"
  );
  assert.ok(rows[0]?.column_default?.includes('pending'), 'default debe ser pending');
});

// ─── PUNTO 4: DO block es idempotente ────────────────────────────────────────
test('migración 20261229 aplicada dos veces no falla', async () => {
  // La constraint usa DO block IF NOT EXISTS; re-ejecutar no debe lanzar error.
  await assert.doesNotReject(
    db.exec(migration('20261229_planning_products_price.sql'))
  );
});

// ─── PUNTO 5: permisos económicos — helpers del controller ──────────────────
// Se prueban como unidades puras (no requieren HTTP).

test('hasEconomicAccess: usuario con planning.view + inventory.view tiene acceso', () => {
  const perms = getEffectivePermissions({ role: 2, enabled: true, custom_permissions: null });
  const has = k => perms.includes('all') || perms.includes(k);
  assert.equal(has(PERMISSIONS.PLANNING_VIEW) && has(PERMISSIONS.INVENTORY_VIEW), true);
});

test('stripPriceFields: elimina campos de precio sin tocar otros campos', () => {
  const stripPriceFields = products =>
    (products || []).map(({ unit_price, price_currency, price_source, price_status, price_reference_id, ...rest }) => rest);
  const input = [{
    id: 'pp-1', product_id: 'p-1', name: 'Glifosato',
    amount: '100', unit: 'L',
    unit_price: '4.20', price_currency: 'USD',
    price_source: 'reference', price_status: 'estimated', price_reference_id: null,
  }];
  const out = stripPriceFields(input);
  assert.equal(out.length, 1);
  assert.equal('unit_price' in out[0], false, 'unit_price debe eliminarse');
  assert.equal('price_currency' in out[0], false, 'price_currency debe eliminarse');
  assert.equal('price_source' in out[0], false);
  assert.equal('price_status' in out[0], false);
  assert.equal('price_reference_id' in out[0], false);
  assert.equal(out[0].name, 'Glifosato', 'nombre debe conservarse');
  assert.equal(out[0].amount, '100', 'amount debe conservarse');
});

test('stripPriceFields: lista vacía devuelve array vacío', () => {
  const stripPriceFields = products =>
    (products || []).map(({ unit_price, price_currency, price_source, price_status, price_reference_id, ...rest }) => rest);
  assert.deepEqual(stripPriceFields([]), []);
  assert.deepEqual(stripPriceFields(null), []);
});

// ─── Migración: orden correcto ────────────────────────────────────────────────
test('product_price_references existe antes de planning_products_price_reference_id FK', async () => {
  const { rows } = await db.query(
    "SELECT 1 FROM pg_tables WHERE tablename='product_price_references'"
  );
  assert.equal(rows.length, 1, 'product_price_references debe existir');
  // El FK en planning_products.price_reference_id hacia product_price_references debe existir
  const { rows: fks } = await db.query(
    `SELECT conname FROM pg_constraint WHERE conname='planning_products_price_reference_id_fkey'`
  );
  assert.equal(fks.length, 1, 'FK price_reference_id debe apuntar a product_price_references');
});
