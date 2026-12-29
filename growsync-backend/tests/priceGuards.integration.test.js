// PRECIOS-01A — pruebas dirigidas de integridad, evidencia y permisos de las migraciones.
// PGlite embebido; sin .env ni Supabase real. Los grants de Supabase se simulan con
// ALTER DEFAULT PRIVILEGES + GRANT ALL previos a las migraciones.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID: uuid } = require('node:crypto');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
const service = require('../services/productPriceReferences');

const mig = name => fs.readFileSync(require.resolve('../migrations/' + name), 'utf8');
const ECON = ['unit_price', 'price_currency', 'price_source', 'price_status', 'price_reference_id'];

let db, pool, legacy;
before(async () => {
  db = new PGlite();
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  await db.exec(fs.readFileSync(require.resolve('./historySchema.fixture.sql'), 'utf8'));
  await db.exec(mig('20261104_stock_batch_valuations.sql'));

  // Fila PREEXISTENTE (antes de las migraciones de precios).
  const company = uuid(), user = uuid(), product = uuid(), planning = uuid();
  await db.query("INSERT INTO companies(id,name) VALUES($1,'Legacy')", [company]);
  await db.query('INSERT INTO users(id,company_id,email,role,enabled) VALUES($1,$2,$3,3,true)', [user, company, user + '@t.test']);
  await db.query("INSERT INTO products(id,company_id,name,unit,enabled) VALUES($1,$2,'Legacy','kg',true)", [product, company]);
  await db.query(
    `INSERT INTO planning(id,company_id,activity_type,start_at,end_at,responsible_user,status)
     VALUES($1,$2,'fumigacion','2026-01-01','2026-01-02',$3,'planificado')`, [planning, company, user]);
  await db.query("INSERT INTO planning_products(planning_id,product_id,amount,unit) VALUES($1,$2,10,'kg')", [planning, product]);
  legacy = { planning, product, before: (await db.query(
    'SELECT xmin::text AS xmin, ctid::text AS ctid, to_jsonb(pp) AS row FROM planning_products pp WHERE planning_id=$1', [planning])).rows[0] };

  // Simulacion de Supabase: grants por defecto a los roles de la API.
  await db.exec(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
                 GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;`);
  await db.exec(mig('20261228_product_price_references.sql'));
  await db.exec(mig('20261229_planning_products_price.sql'));
  pool = { query: (sql, args) => db.query(sql, args) };
});
after(() => db?.close());

// ── helpers ──────────────────────────────────────────────────────────────────
async function mk() {
  const company = uuid(), user = uuid(), product = uuid(), planning = uuid();
  await db.query("INSERT INTO companies(id,name) VALUES($1,'T')", [company]);
  await db.query('INSERT INTO users(id,company_id,email,role,enabled) VALUES($1,$2,$3,3,true)', [user, company, user + '@t.test']);
  await db.query("INSERT INTO products(id,company_id,name,unit,enabled) VALUES($1,$2,'P','kg',true)", [product, company]);
  await db.query(
    `INSERT INTO planning(id,company_id,activity_type,start_at,end_at,responsible_user,status)
     VALUES($1,$2,'fumigacion','2026-01-01','2026-01-02',$3,'planificado')`, [planning, company, user]);
  return { company, user, product, planning };
}
async function ref(x, o = {}) {
  const id = uuid();
  await db.query(
    `INSERT INTO product_price_references(id,company_id,product_id,unit_price,currency,unit,source,reference_date,created_by,supersedes_id)
     VALUES($1,$2,$3,$4,$5,'kg',$6,'2026-10-01',$7,$8)`,
    [id, o.company ?? x.company, o.product ?? x.product, o.price ?? 4, o.currency ?? 'USD', o.source ?? 'list', o.user ?? x.user, o.supersedes ?? null]);
  return id;
}
async function batchCost(x, price, { status = 'confirmed', company = x.company, product = x.product } = {}) {
  const batch = uuid(), u = (await db.query('SELECT id FROM users WHERE company_id=$1 LIMIT 1', [company])).rows[0].id;
  await db.query(
    "INSERT INTO stock_batches(id,company_id,product_id,unit,initial_quantity,available_quantity,received_date,origin) VALUES($1,$2,$3,'kg',10,10,'2026-10-01','purchase')",
    [batch, company, product]);
  const confirmed = status === 'confirmed';
  await db.query(
    `INSERT INTO stock_batch_valuations(id,company_id,batch_id,unit_cost_original,unit_cost_usd,currency,status,revision,provenance,idempotency_key,request_hash,created_by)
     VALUES($1,$2,$3,$4,$5,'USD',$6,1,'manual',$7,$8,$9)`,
    [uuid(), company, batch, price, confirmed ? price : null, status, uuid(), '0'.repeat(64), u]);
}
async function addPP(x, p = {}) {
  const prod = p.product ?? x.product;
  return db.query(
    `INSERT INTO planning_products(planning_id,product_id,amount,unit,unit_price,price_currency,price_source,price_status,price_reference_id)
     VALUES($1,$2,1,'kg',$3,$4,$5,$6,$7)`,
    [p.planning ?? x.planning, prod, p.price ?? null, p.currency ?? null, p.source ?? null, p.status ?? 'pending', p.ref ?? null]);
}
let inTx = false;
const code = async fn => {
  if (inTx) await db.exec('SAVEPOINT sp');
  try { await fn(); if (inTx) await db.exec('RELEASE sp'); return null; }
  catch (e) { if (inTx) await db.exec('ROLLBACK TO sp'); return e.code || e.message; }
};
async function asRole(role, fn) {
  await db.exec('BEGIN'); inTx = true;
  try { await db.exec(`SET LOCAL ROLE ${role}`); return await fn(); }
  finally { inTx = false; await db.exec('RESET ROLE'); await db.exec('ROLLBACK'); }
}

// ══ product_price_references ═════════════════════════════════════════════════

test('refs: ningún rol de la API ni PUBLIC tiene privilegios; RLS habilitada', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      const { rows } = await db.query('SELECT has_table_privilege($1,$2,$3) AS ok', [role, 'public.product_price_references', p]);
      assert.equal(rows[0].ok, false, `${role} no debe tener ${p}`);
    }
    for (const fn of ['product_price_references_guard()', 'product_price_references_immutable()', 'planning_products_price_guard()']) {
      const { rows } = await db.query('SELECT has_function_privilege($1,$2,$3) AS ok', [role, 'public.' + fn, 'EXECUTE']);
      assert.equal(rows[0].ok, false, `${role} no debe ejecutar ${fn}`);
    }
  }
  const { rows } = await db.query(
    "SELECT relrowsecurity, relacl::text AS acl FROM pg_class WHERE oid='public.product_price_references'::regclass");
  assert.equal(rows[0].relrowsecurity, true);
  assert.equal(rows[0].acl, '{postgres=arwdDxtm/postgres}', 'ACL solo del owner: sin PUBLIC ni roles de la API');
  assert.equal(await asRole('authenticated', () => code(() => db.query('SELECT 1 FROM product_price_references'))), '42501');
  assert.equal(await asRole('service_role', () => code(() => db.query('SELECT 1 FROM product_price_references'))), '42501');
});

test('refs: producto de otra empresa rechazado', async () => {
  const a = await mk(), b = await mk();
  assert.equal(await code(() => ref(a, { product: b.product })), '23514');
  assert.equal(await code(() => ref(a, { company: b.company })), '23514'); // producto de A con empresa B
});

test('refs: autor de otra empresa o deshabilitado rechazado', async () => {
  const a = await mk(), b = await mk();
  assert.equal(await code(() => ref(a, { user: b.user })), '23514');
  await db.query('UPDATE users SET enabled=false WHERE id=$1', [a.user]);
  assert.equal(await code(() => ref(a)), '23514');
});

test('refs: supersedes debe ser de la misma empresa y del mismo producto', async () => {
  const a = await mk(), b = await mk();
  const p2 = uuid();
  await db.query("INSERT INTO products(id,company_id,name,unit,enabled) VALUES($1,$2,'P2','kg',true)", [p2, a.company]);
  const foreign = await ref(b), otherProduct = await ref(a, { product: p2 }), own = await ref(a);
  assert.equal(await code(() => ref(a, { supersedes: foreign })), '23503', 'otra empresa');
  assert.equal(await code(() => ref(a, { supersedes: otherProduct })), '23503', 'otro producto, misma empresa');
  assert.equal(await code(() => ref(a, { supersedes: own })), null, 'mismo producto y empresa');
});

test('refs: revisiones competidoras y auto-referencia rechazadas', async () => {
  const a = await mk();
  const base = await ref(a);
  assert.equal(await code(() => ref(a, { supersedes: base, price: 5 })), null);
  assert.equal(await code(() => ref(a, { supersedes: base, price: 6 })), '23505', 'segunda sucesora');
  const id = uuid();
  assert.equal(await code(() => db.query(
    `INSERT INTO product_price_references(id,company_id,product_id,unit_price,currency,unit,source,reference_date,created_by,supersedes_id)
     VALUES($1,$2,$3,1,'USD','kg','list','2026-10-01',$4,$1)`, [id, a.company, a.product, a.user])), '23514');
});

test('refs: precios negativos, NaN y IVA inválido rechazados por la DB', async () => {
  const a = await mk();
  assert.equal(await code(() => ref(a, { price: -0.01 })), '23514');
  assert.equal(await code(() => db.query(
    `INSERT INTO product_price_references(company_id,product_id,unit_price,currency,unit,source,reference_date,created_by)
     VALUES($1,$2,'NaN'::numeric,'USD','kg','list','2026-10-01',$3)`, [a.company, a.product, a.user])), '23514');
  assert.equal(await code(() => db.query(
    `INSERT INTO product_price_references(company_id,product_id,unit_price,currency,unit,source,reference_date,created_by,iva_rate)
     VALUES($1,$2,1,'USD','kg','list','2026-10-01',$3,'NaN'::numeric)`, [a.company, a.product, a.user])), '23514');
  assert.equal(await code(() => ref(a, { price: 0 })), null, 'cero es válido');
});

test('refs: append-only (UPDATE, DELETE y TRUNCATE bloqueados)', async () => {
  const a = await mk(); const id = await ref(a);
  assert.equal(await code(() => db.query('UPDATE product_price_references SET unit_price=9 WHERE id=$1', [id])), '23514');
  assert.equal(await code(() => db.query('DELETE FROM product_price_references WHERE id=$1', [id])), '23514');
  // TRUNCATE simple lo bloquea PostgreSQL por la FK autorreferenciada; con CASCADE debe frenarlo el trigger.
  assert.ok(['0A000', '23514'].includes(await code(() => db.query('TRUNCATE product_price_references'))));
  assert.equal(await code(() => db.query('TRUNCATE product_price_references CASCADE')), '23514');
});

test('service: NaN/texto no numérico → 422; segunda sucesora → 409', async () => {
  const a = await mk(); const user = { id: a.user, company_id: a.company };
  const body = { currency: 'USD', unit: 'kg', source: 'list', reference_date: '2026-10-01' };
  for (const bad of ['NaN', 'abc', -1, Infinity]) {
    await assert.rejects(service.create(pool, { user, productId: a.product, body: { ...body, unit_price: bad } }), e => e.status === 422, String(bad));
  }
  const first = await service.create(pool, { user, productId: a.product, body: { ...body, unit_price: 1 } });
  await service.create(pool, { user, productId: a.product, body: { ...body, unit_price: 2, supersedes_id: first.id } });
  await assert.rejects(service.create(pool, { user, productId: a.product, body: { ...body, unit_price: 3, supersedes_id: first.id } }), e => e.status === 409);
});

// ══ planning_products: compatibilidad ═════════════════════════════════════════

test('legacy: fila preexistente intacta (sin reescritura) y sin precio', async () => {
  const { rows } = await db.query(
    'SELECT xmin::text AS xmin, ctid::text AS ctid, to_jsonb(pp) AS row FROM planning_products pp WHERE planning_id=$1', [legacy.planning]);
  const now = rows[0], was = legacy.before;
  assert.equal(now.xmin, was.xmin, 'misma versión de fila: no fue reescrita');
  assert.equal(now.ctid, was.ctid);
  for (const k of Object.keys(was.row)) assert.deepEqual(now.row[k], was.row[k], k);
  assert.equal(now.row.unit_price, null);
  assert.equal(now.row.price_status, 'pending');
  // La fila legacy sigue siendo editable en campos operativos sin disparar validación económica.
  assert.equal(await code(() => db.query('UPDATE planning_products SET amount=11 WHERE planning_id=$1', [legacy.planning])), null);
});

test('migración 20261229 es re-ejecutable y no cambia el estado', async () => {
  await assert.doesNotReject(db.exec(mig('20261229_planning_products_price.sql')));
  const { rows } = await db.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname='planning_products_price_guard_trg'");
  assert.equal(rows[0].n, 1);
});

// ══ planning_products: coherencia y evidencia ═════════════════════════════════

test('pp: sin precio es válido; precio incompleto o incoherente se rechaza', async () => {
  const x = await mk();
  assert.equal(await code(() => addPP(x)), null, 'ausencia de precio');
  const y = await mk();
  assert.equal(await code(() => addPP(y, { price: 1, currency: null, source: 'manual', status: 'estimated' })), '23514', 'sin moneda');
  assert.equal(await code(() => addPP(y, { price: 1, currency: 'USD', source: null, status: 'estimated' })), '23514', 'sin origen');
  assert.equal(await code(() => addPP(y, { price: null, currency: 'USD', source: 'manual', status: 'estimated' })), '23514', 'moneda sin precio');
  assert.equal(await code(() => addPP(y, { price: null, status: 'confirmed' })), '23514', 'confirmed sin precio');
  assert.equal(await code(() => addPP(y, { price: -1, currency: 'USD', source: 'manual', status: 'estimated' })), '23514', 'negativo');
  assert.equal(await code(() => db.query(
    `INSERT INTO planning_products(planning_id,product_id,unit_price,price_currency,price_source,price_status)
     VALUES($1,$2,'NaN'::numeric,'USD','manual','estimated')`, [y.planning, y.product])), '23514', 'NaN');
});

test('pp: precio manual solo puede ser estimated y sin referencia', async () => {
  const x = await mk();
  assert.equal(await code(() => addPP(x, { price: 5, currency: 'USD', source: 'manual', status: 'confirmed' })), '23514');
  const r = await ref(x, { price: 5, source: 'invoice' });
  assert.equal(await code(() => addPP(x, { price: 5, currency: 'USD', source: 'manual', status: 'estimated', ref: r })), '23514');
  assert.equal(await code(() => addPP(x, { price: 5, currency: 'USD', source: 'manual', status: 'estimated' })), null);
});

test('pp: referencia — empresa, producto, coincidencia de precio y confirmación', async () => {
  const x = await mk(), other = await mk();
  const p2 = uuid();
  await db.query("INSERT INTO products(id,company_id,name,unit,enabled) VALUES($1,$2,'P2','kg',true)", [p2, x.company]);
  const list = await ref(x, { price: 4, source: 'list' });
  const invoice = await ref(x, { price: 4.5, source: 'invoice' });
  const contract = await ref(x, { price: 4.7, source: 'contract' });
  const foreign = await ref(other, { price: 4 });
  const wrongProduct = await ref(x, { product: p2, price: 4 });
  const ok = (price, r, status = 'estimated', currency = 'USD') => addPP(x, { price, currency, source: 'reference', status, ref: r });

  assert.equal(await code(() => ok(4, foreign)), '23514', 'referencia de otra empresa');
  assert.equal(await code(() => ok(4, wrongProduct)), '23514', 'referencia de otro producto');
  assert.equal(await code(() => ok(4, uuid())), '23514', 'referencia inexistente');
  assert.equal(await code(() => db.query(
    `INSERT INTO planning_products(planning_id,product_id,unit_price,price_currency,price_source,price_status)
     VALUES($1,$2,4,'USD','reference','estimated')`, [x.planning, x.product])), '23514', 'reference sin id');
  assert.equal(await code(() => ok(9, list)), '23514', 'precio distinto de la referencia');
  assert.equal(await code(() => ok(4, list, 'estimated', 'ARS')), '23514', 'moneda distinta');
  assert.equal(await code(() => ok(4, list, 'confirmed')), '23514', 'list no puede confirmarse');
  assert.equal(await code(() => ok(4, list, 'estimated')), null, 'list estimada');
  const y = await mk();
  const yInvoice = await ref(y, { price: 4.5, source: 'invoice' });
  assert.equal(await code(() => addPP(y, { price: 4.5, currency: 'USD', source: 'reference', status: 'confirmed', ref: yInvoice })), null, 'invoice confirmada');
  const z = await mk();
  const zContract = await ref(z, { price: 4.7, source: 'contract' });
  assert.equal(await code(() => addPP(z, { price: 4.7, currency: 'USD', source: 'reference', status: 'confirmed', ref: zContract })), null, 'contract confirmado');
  void invoice; void contract;
});

test('pp: batch_cost exige valorización confirmada real del mismo producto/empresa/precio', async () => {
  const x = await mk(), other = await mk();
  const bc = (price = 3.5, currency = 'USD', status = 'confirmed') => addPP(x, { price, currency, source: 'batch_cost', status });
  assert.equal(await code(() => bc()), '23514', 'sin evidencia');
  await batchCost(x, 3.5, { status: 'pending' });
  assert.equal(await code(() => bc()), '23514', 'valorización pendiente no es evidencia');
  await batchCost(other, 3.5, { company: other.company, product: other.product });
  assert.equal(await code(() => bc()), '23514', 'evidencia de otra empresa');
  await batchCost(x, 3.5);
  assert.equal(await code(() => bc(3.6)), '23514', 'precio distinto de la evidencia');
  assert.equal(await code(() => bc(3.5, 'ARS')), '23514', 'moneda distinta');
  assert.equal(await code(() => bc(3.5, 'USD', 'estimated')), '23514', 'batch_cost siempre confirmed');
  assert.equal(await code(() => bc()), null, 'con evidencia real');
});

test('pp: UPDATE económico se revalida; UPDATE operativo no', async () => {
  const x = await mk();
  await addPP(x, { price: 5, currency: 'USD', source: 'manual', status: 'estimated' });
  assert.equal(await code(() => db.query("UPDATE planning_products SET price_status='confirmed' WHERE planning_id=$1", [x.planning])), '23514');
  assert.equal(await code(() => db.query('UPDATE planning_products SET amount=7 WHERE planning_id=$1', [x.planning])), null);
});

// ══ planning_products: acceso directo por REST ════════════════════════════════

test('rest: anon/authenticated sin acceso a columnas económicas; operativo intacto', async () => {
  for (const role of ['anon', 'authenticated']) {
    for (const col of ECON) for (const p of ['SELECT', 'INSERT', 'UPDATE']) {
      const { rows } = await db.query('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [role, 'public.planning_products', col, p]);
      assert.equal(rows[0].ok, false, `${role} ${p} ${col}`);
    }
    for (const col of ['planning_id', 'product_id', 'amount', 'unit', 'id']) for (const p of ['SELECT', 'INSERT', 'UPDATE']) {
      const { rows } = await db.query('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [role, 'public.planning_products', col, p]);
      assert.equal(rows[0].ok, true, `${role} conserva ${p} ${col}`);
    }
    assert.equal((await db.query('SELECT has_table_privilege($1,$2,$3) AS ok', [role, 'public.planning_products', 'DELETE'])).rows[0].ok, true, 'DELETE intacto');
  }
});

test('rest: authenticated opera sobre columnas operativas y no ve/escribe precios', async () => {
  const x = await mk();
  await addPP(x, { price: 5, currency: 'USD', source: 'manual', status: 'estimated' });
  await asRole('authenticated', async () => {
    assert.equal(await code(() => db.query('SELECT planning_id, product_id, amount, unit, id FROM planning_products WHERE planning_id=$1', [x.planning])), null);
    assert.equal(await code(() => db.query('SELECT unit_price FROM planning_products')), '42501');
    assert.equal(await code(() => db.query('SELECT * FROM planning_products')), '42501', 'select * falla: debe pedir columnas');
    assert.equal(await code(() => db.query('UPDATE planning_products SET amount=3 WHERE planning_id=$1', [x.planning])), null);
    assert.equal(await code(() => db.query("UPDATE planning_products SET unit_price=1 WHERE planning_id=$1", [x.planning])), '42501');
    assert.equal(await code(() => db.query("UPDATE planning_products SET price_status='confirmed' WHERE planning_id=$1", [x.planning])), '42501');
  });
  const y = await mk();
  await asRole('authenticated', async () => {
    assert.equal(await code(() => db.query('INSERT INTO planning_products(planning_id,product_id,amount,unit) VALUES($1,$2,1,$3)', [y.planning, y.product, 'kg'])), null, 'insert operativo');
    assert.equal(await code(() => db.query(
      "INSERT INTO planning_products(planning_id,product_id,unit_price,price_currency,price_source,price_status) VALUES($1,$2,1,'USD','manual','estimated')",
      [y.planning, uuid()])), '42501');
  });
});

test('rest: si un GRANT de tabla reaparece, el trigger igual bloquea escritura económica', async () => {
  const x = await mk();
  await addPP(x);
  await db.exec('BEGIN'); inTx = true;
  try {
    await db.exec('GRANT SELECT, INSERT, UPDATE ON planning_products TO authenticated');   // p. ej. re-grant desde el dashboard
    await db.exec('SET LOCAL ROLE authenticated');
    assert.equal(await code(() => db.query("UPDATE planning_products SET unit_price=1, price_currency='USD', price_source='manual', price_status='estimated' WHERE planning_id=$1", [x.planning])), '42501');
    assert.equal(await code(() => db.query("UPDATE planning_products SET price_status='confirmed' WHERE planning_id=$1", [x.planning])), '42501');
    assert.equal(await code(() => db.query('UPDATE planning_products SET amount=9 WHERE planning_id=$1', [x.planning])), null, 'operativo sigue permitido');
    assert.equal(await code(() => db.query(
      "INSERT INTO planning_products(planning_id,product_id,unit_price,price_currency,price_source,price_status) VALUES($1,$2,1,'USD','manual','estimated')",
      [x.planning, uuid()])), '42501');
  } finally { inTx = false; await db.exec('RESET ROLE'); await db.exec('ROLLBACK'); }
});

test('rest: la migración aborta si el acceso a columnas económicas es heredado', async () => {
  // PUBLIC con SELECT de tabla no puede quitarse revocando a un rol: debe fallar y revertir.
  await db.exec('BEGIN');
  let failed = null;
  try {
    await db.exec('GRANT SELECT ON planning_products TO PUBLIC');
    await db.exec(mig('20261229_planning_products_price.sql').replace(/^BEGIN;/m, 'SAVEPOINT s;').replace(/^COMMIT;/m, ''));
  } catch (e) { failed = e.message; } finally { await db.exec('ROLLBACK'); }
  assert.match(failed ?? '', /inherited grant|still has/);
});
