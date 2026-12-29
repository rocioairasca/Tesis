// PRECIOS-01A — PATCH/GET de planificaciones con precios, por HTTP real (Express + router real).
// PGlite en memoria; sin .env ni Supabase. Datos ficticios.
//
// Cubre: conservación de los cinco campos de precio al editar, borrado solo explícito, usuarios
// sin acceso económico (no inyectan ni pierden precios), asociación por product_id, transacción
// y paridad de getOne con list.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID: uuid } = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');
const { createRequire } = require('node:module');
const { PGlite } = require('@electric-sql/pglite');
const priceRef = require('../services/productPriceReferences');

const mig = name => fs.readFileSync(require.resolve('../migrations/' + name), 'utf8');
const PRICE_KEYS = ['unit_price', 'price_currency', 'price_source', 'price_status', 'price_reference_id'];

let db, server, url, currentUser;
let company, actor, crop, campaign, lot, pA, pB, pC, pD, refB;
let econUser, noEconUser, viewerUser;
let day = 0;

before(async () => {
  db = new PGlite();
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  await db.exec(fs.readFileSync(require.resolve('./historySchema.fixture.sql'), 'utf8'));
  for (const f of [
    '20261103_add_campaign_work_end_date.sql', '20260914_inventory_base_units.sql',
    '20260916_historical_no_stock.sql', '20261007_planning_effective_area.sql',
    '20261008_planning_field_context.sql', '20261012_recipes.sql', '20261012_planning_recipe_snapshots.sql',
    '20261018_planning_assignment.sql', '20261104_stock_batch_valuations.sql', '20261105_economic_execution.sql',
    '20261107_planning_selection_mode.sql', '20261228_product_price_references.sql', '20261229_planning_products_price.sql',
  ]) await db.exec(mig(f));
  // PostGIS no existe en PGlite: stub mínimo para las proyecciones de lectura.
  await db.exec('CREATE FUNCTION ST_AsGeoJSON(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;');

  // Cliente serializado (PGlite es de una sola conexión) que responde vacío a ST_MakeValid.
  let tail = Promise.resolve();
  const exec = async (sql, args) => (typeof sql === 'string' && sql.includes('ST_MakeValid')) ? { rows: [] } : db.query(sql, args);
  const pool = {
    query: exec,
    connect: async () => {
      const prior = tail; let release;
      tail = new Promise(r => { release = r; });
      await prior;
      return { query: exec, release };
    },
  };

  // Controller y router REALES, con el pool inyectado (mismo patrón que planningAssignments).
  const load = (file, inject) => {
    const filename = require.resolve(file);
    const actual = createRequire(filename);
    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module: mod, exports: mod.exports, console, require: name => inject(name) ?? actual(name),
    }, { filename });
    return mod.exports;
  };
  const controller = load('../controllers/planning', name =>
    name === '../db/supabaseClient' ? { pool } : name === './notifications' ? { createNotification: async () => ({}) } : undefined);
  const pass = (_req, _res, next) => next();
  const router = load('../routes/planning', name =>
    name === '../db/supabaseClient' ? { pool }
      : name === '../controllers/planning' ? controller
        : name === '../middleware/historicalOperations' ? { rejectModeInput: pass, historical: () => pass, blockHistorical: () => pass }
          : undefined);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use('/api/planning', router);
  app.use((e, _req, res, _next) => res.status(e.status || 500).json({ message: e.message, details: e.details }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  url = 'http://127.0.0.1:' + server.address().port + '/api/planning';

  // Datos ficticios.
  const put = async (table, row) => {
    const keys = Object.keys(row);
    return (await db.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`, Object.values(row))).rows[0];
  };
  company = uuid(); actor = uuid(); crop = uuid(); campaign = uuid(); lot = uuid();
  [pA, pB, pC, pD] = [uuid(), uuid(), uuid(), uuid()];
  await put('companies', { id: company, name: 'Empresa Ficticia' });
  await put('users', { id: actor, company_id: company, email: actor + '@t.test', role: 3, enabled: true });
  await put('crops', { id: crop, company_id: company, name: 'Maíz' });
  await put('campaigns', { id: campaign, company_id: company, name: '2026', start_date: '2026-01-01', end_date: '2026-12-31' });
  await put('lots', { id: lot, company_id: company, name: 'Lote 1', area: 100, area_ha: 100 });
  for (const [id, name] of [[pA, 'Herbicida'], [pB, 'Fertilizante'], [pC, 'Semilla'], [pD, 'Fungicida']]) {
    await put('products', { id, company_id: company, name, unit: 'L', enabled: true });
  }
  // Referencia de catálogo con evidencia real (factura): permite precio 'confirmed'.
  refB = (await priceRef.create({ query: exec }, {
    user: { id: actor, company_id: company, role: 3, enabled: true }, productId: pB,
    body: { unit_price: 4.8, currency: 'USD', unit: 'L', source: 'invoice', reference_date: '2026-11-01' },
  })).id;

  econUser = { id: actor, company_id: company, role: 3, enabled: true };
  // Edita planificaciones pero NO tiene inventory.view => sin acceso económico.
  noEconUser = { id: actor, company_id: company, role: 0, enabled: true, custom_permissions: ['planning.view', 'planning.edit', 'planning.create'] };
  // planning.view + inventory.view => ve precios, pero no edita.
  viewerUser = { id: actor, company_id: company, role: 0, enabled: true, custom_permissions: ['planning.view', 'inventory.view'] };
});
after(async () => { await new Promise(r => server?.close(r)); await db?.close(); });

const http = async (method, path, body, user = econUser) => {
  currentUser = user;
  const res = await fetch(url + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

// Alta con tres productos: A manual USD 6/L, B referencia confirmada (factura), C sin precio.
async function createPlanning(extra = {}) {
  day += 1;
  const stamp = `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`;
  const res = await http('POST', '', {
    activity_type: 'fumigacion', status: 'planificado', start_at: stamp, end_at: stamp, responsible_user: actor,
    campaign_id: campaign, crop_id: crop, field_context: 'growing_crop', lot_ids: [lot],
    products: [
      { product_id: pA, amount: 10, unit: 'L', unit_price: 6, price_currency: 'USD', price_source: 'manual' },
      { product_id: pB, amount: 8, unit: 'L', unit_price: 4.8, price_currency: 'USD', price_source: 'reference', price_status: 'confirmed', price_reference_id: refB },
      { product_id: pC, amount: 5, unit: 'L' },
    ],
    ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
}

const storedPrices = async id => {
  const { rows } = await db.query(
    `SELECT product_id, amount::text, unit_price::text, price_currency, price_source, price_status, price_reference_id
       FROM planning_products WHERE planning_id=$1`, [id]);
  return Object.fromEntries(rows.map(r => [r.product_id, r]));
};
const fiveOf = row => Object.fromEntries(PRICE_KEYS.map(k => [k, row[k]]));
const A_PRICE = { unit_price: '6.000000', price_currency: 'USD', price_source: 'manual', price_status: 'estimated', price_reference_id: null };
const B_PRICE = { unit_price: '4.800000', price_currency: 'USD', price_source: 'reference', price_status: 'confirmed', price_reference_id: null };
const PENDING = { unit_price: null, price_currency: null, price_source: null, price_status: 'pending', price_reference_id: null };

test('alta de referencia: el estado inicial de A/B/C es el esperado', async () => {
  const id = await createPlanning();
  const s = await storedPrices(id);
  assert.deepEqual(fiveOf(s[pA]), A_PRICE);
  assert.deepEqual(fiveOf(s[pB]), { ...B_PRICE, price_reference_id: refB });
  assert.deepEqual(fiveOf(s[pC]), PENDING);
});

test('autorizado: PATCH que omite los campos de precio los conserva y la recarga sigue en USD 6/L', async () => {
  const id = await createPlanning();
  const patch = await http('PATCH', '/' + id, {
    products: [
      { product_id: pA, amount: 12, unit: 'L' },        // solo cambia la cantidad
      { product_id: pB, amount: 9, unit: 'L' },
      { product_id: pC, amount: 6, unit: 'L' },
    ],
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));

  const s = await storedPrices(id);
  assert.equal(Number(s[pA].amount), 12);
  assert.deepEqual(fiveOf(s[pA]), A_PRICE);
  assert.deepEqual(fiveOf(s[pB]), { ...B_PRICE, price_reference_id: refB });
  assert.deepEqual(fiveOf(s[pC]), PENDING);

  // Recarga por HTTP: getOne y list devuelven USD 6/L para A.
  const one = (await http('GET', '/' + id)).body;
  const a1 = one.products.find(p => p.product_id === pA);
  assert.equal(Number(a1.unit_price), 6);
  assert.equal(a1.price_currency, 'USD');
  assert.equal(a1.price_source, 'manual');
  const list = (await http('GET', '?page=1&limit=100')).body.data.find(r => r.id === id);
  const a2 = list.products.find(p => p.product_id === pA);
  assert.equal(Number(a2.unit_price), 6);
  assert.equal(a2.price_currency, 'USD');
});

test('autorizado: borrar un precio requiere unit_price null explícito; los omitidos se conservan', async () => {
  const id = await createPlanning();
  const patch = await http('PATCH', '/' + id, {
    products: [
      { product_id: pA, amount: 10, unit: 'L', unit_price: null },   // borrado explícito
      { product_id: pB, amount: 8, unit: 'L' },                      // omitido: se conserva
      { product_id: pC, amount: 5, unit: 'L', unit_price: 3, price_currency: 'ARS' },  // precio nuevo
    ],
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  const s = await storedPrices(id);
  assert.deepEqual(fiveOf(s[pA]), PENDING);
  assert.deepEqual(fiveOf(s[pB]), { ...B_PRICE, price_reference_id: refB });
  assert.deepEqual(fiveOf(s[pC]), { unit_price: '3.000000', price_currency: 'ARS', price_source: 'manual', price_status: 'estimated', price_reference_id: null });
});

test('autorizado: mandar solo moneda/estado sin unit_price no modifica el precio existente', async () => {
  const id = await createPlanning();
  const patch = await http('PATCH', '/' + id, {
    products: [{ product_id: pA, amount: 10, unit: 'L', price_currency: 'ARS', price_status: 'confirmed', price_source: 'reference' }],
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.deepEqual(fiveOf((await storedPrices(id))[pA]), A_PRICE);
});

test('sin acceso económico: conserva los cinco campos aunque cambie la cantidad, ignora precios inyectados y el producto nuevo queda pendiente', async () => {
  const id = await createPlanning();
  const patch = await http('PATCH', '/' + id, {
    products: [
      { product_id: pA, amount: 99, unit: 'L', unit_price: 0.01, price_currency: 'ARS', price_source: 'manual', price_status: 'confirmed' },
      { product_id: pB, amount: 77, unit: 'L', unit_price: null, price_reference_id: null },  // intenta borrar
      { product_id: pD, amount: 4, unit: 'L', unit_price: 1000, price_currency: 'USD', price_source: 'manual' },  // producto nuevo
    ],                                                                                          // C se quita
  }, noEconUser);
  assert.equal(patch.status, 200, JSON.stringify(patch.body));

  const s = await storedPrices(id);
  assert.equal(Number(s[pA].amount), 99);
  assert.deepEqual(fiveOf(s[pA]), A_PRICE, 'A conserva USD 6 manual pese a lo inyectado');
  assert.equal(Number(s[pB].amount), 77);
  assert.deepEqual(fiveOf(s[pB]), { ...B_PRICE, price_reference_id: refB }, 'B conserva la referencia confirmada');
  assert.deepEqual(fiveOf(s[pD]), PENDING, 'el producto nuevo queda pendiente, sin precio inyectado');
  assert.equal(s[pC], undefined, 'C se quitó y su fila desapareció');
});

test('sin acceso económico: ni getOne ni list devuelven ningún campo de precio', async () => {
  const id = await createPlanning();
  for (const user of [noEconUser, { ...viewerUser, custom_permissions: ['planning.view'] }]) {
    const one = (await http('GET', '/' + id, undefined, user)).body;
    const row = (await http('GET', '?page=1&limit=100', undefined, user)).body.data.find(r => r.id === id);
    for (const products of [one.products, row.products]) {
      assert.ok(products.length >= 3);
      for (const p of products) for (const k of PRICE_KEYS) assert.equal(k in p, false, `${k} no debe filtrarse`);
    }
  }
});

test('asociación por product_id: reordenar y quitar productos no mezcla precios', async () => {
  const id = await createPlanning();
  const patch = await http('PATCH', '/' + id, {
    products: [
      { product_id: pC, amount: 1, unit: 'L', unit_price: 2, price_currency: 'USD' },
      { product_id: pB, amount: 2, unit: 'L' },
      { product_id: pA, amount: 3, unit: 'L' },
    ],
  }, econUser);
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  const s = await storedPrices(id);
  assert.deepEqual(fiveOf(s[pA]), A_PRICE);
  assert.deepEqual(fiveOf(s[pB]), { ...B_PRICE, price_reference_id: refB });
  assert.equal(s[pC].unit_price, '2.000000');

  // El mismo reordenamiento hecho por un usuario sin acceso tampoco mezcla nada.
  const again = await http('PATCH', '/' + id, {
    products: [{ product_id: pA, amount: 30, unit: 'L' }, { product_id: pC, amount: 10, unit: 'L' }, { product_id: pB, amount: 20, unit: 'L' }],
  }, noEconUser);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const s2 = await storedPrices(id);
  assert.deepEqual(fiveOf(s2[pA]), A_PRICE);
  assert.equal(s2[pC].unit_price, '2.000000');
  assert.deepEqual(fiveOf(s2[pB]), { ...B_PRICE, price_reference_id: refB });
});

test('productos repetidos en el cuerpo se rechazan y no cambia nada', async () => {
  const id = await createPlanning();
  const before = await storedPrices(id);
  const res = await http('PATCH', '/' + id, {
    products: [{ product_id: pA, amount: 1, unit: 'L' }, { product_id: pA, amount: 2, unit: 'L', unit_price: 1, price_currency: 'USD' }],
  });
  assert.equal(res.status, 400);
  assert.deepEqual(await storedPrices(id), before);
});

test('transacción: si el INSERT falla después del DELETE se revierte todo (productos, precios y otros campos)', async () => {
  const id = await createPlanning();
  const before = await storedPrices(id);
  const desc = (await db.query('SELECT description FROM planning WHERE id=$1', [id])).rows[0].description;
  const res = await http('PATCH', '/' + id, {
    description: 'no debe persistir',
    products: [
      { product_id: pA, amount: 1, unit: 'L' },
      // Referencia inexistente: la guarda de la DB la rechaza recién al insertar, tras el DELETE.
      { product_id: pB, amount: 1, unit: 'L', unit_price: 4.8, price_currency: 'USD', price_source: 'reference', price_reference_id: uuid() },
    ],
  });
  assert.ok(res.status >= 400, 'debe fallar: ' + res.status);
  assert.deepEqual(await storedPrices(id), before, 'las filas y precios quedan como estaban');
  assert.equal((await db.query('SELECT description FROM planning WHERE id=$1', [id])).rows[0].description, desc);
});

test('getOne y list aplican exactamente el mismo control de permisos', async () => {
  const id = await createPlanning();
  const rowOf = async user => (await http('GET', '?page=1&limit=100', undefined, user)).body.data.find(r => r.id === id);
  const oneOf = async user => (await http('GET', '/' + id, undefined, user)).body;
  const priceView = products => Object.fromEntries(products.map(p => [p.product_id, Object.fromEntries(PRICE_KEYS.filter(k => k in p).map(k => [k, p[k]]))]));

  for (const user of [econUser, viewerUser]) {   // con acceso: mismos precios en ambos
    const a = priceView((await oneOf(user)).products), b = priceView((await rowOf(user)).products);
    assert.deepEqual(a, b);
    assert.equal(Number(a[pA].unit_price), 6);
    assert.equal(a[pB].price_status, 'confirmed');
    assert.equal(a[pB].price_reference_id, refB);
    assert.equal(a[pC].price_status, 'pending');
  }
  for (const perms of [['planning.view'], ['planning.view', 'planning.edit'], ['planning.view', 'inventory.edit']]) {
    const user = { ...viewerUser, custom_permissions: perms };   // sin planning.view+inventory.view: nada en ninguno
    assert.deepEqual(priceView((await oneOf(user)).products), priceView((await rowOf(user)).products));
    for (const v of Object.values(priceView((await oneOf(user)).products))) assert.deepEqual(v, {});
  }
});

test('producto duplicado ya existente falla cerrado con 409 y no modifica nada', async () => {
  const id = await createPlanning();
  const before = await storedPrices(id);
  // Se simula una fila duplicada quitando la PK solo en este test (la DB real la tiene).
  await db.exec('ALTER TABLE planning_products DROP CONSTRAINT planning_products_pkey');
  try {
    await db.query(
      'INSERT INTO planning_products(planning_id, product_id, amount, unit) VALUES($1,$2,1,\'L\')', [id, pA]);
    const res = await http('PATCH', '/' + id, { products: [{ product_id: pA, amount: 2, unit: 'L' }] });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    const { rows } = await db.query('SELECT product_id FROM planning_products WHERE planning_id=$1 AND product_id=$2', [id, pA]);
    assert.equal(rows.length, 2, 'la planificación quedó exactamente como estaba');
  } finally {
    await db.query('DELETE FROM planning_products WHERE planning_id=$1 AND product_id=$2 AND amount=1', [id, pA]);
    await db.exec('ALTER TABLE planning_products ADD CONSTRAINT planning_products_pkey PRIMARY KEY (planning_id, product_id)');
  }
  assert.deepEqual(Object.keys(await storedPrices(id)).sort(), Object.keys(before).sort());
});
