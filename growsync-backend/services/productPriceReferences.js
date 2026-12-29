'use strict';

const SOURCES = ['list','contract','quote','invoice','other'];
const CURRENCIES = ['USD','ARS'];

async function assertTenancy(pool, productId, companyId) {
  const { rows } = await pool.query(
    'SELECT id FROM products WHERE id=$1 AND company_id=$2 AND enabled=true',
    [productId, companyId]
  );
  if (!rows.length) throw Object.assign(new Error('Producto no encontrado.'), { status: 404 });
}

exports.list = async (pool, { user, productId, limit = 50, offset = 0 }) => {
  const { company_id } = user;
  await assertTenancy(pool, productId, company_id);
  const { rows } = await pool.query(
    `SELECT id, unit_price, currency, unit, source, reference_date,
            condition, iva_rate, notes, created_at, supersedes_id
     FROM product_price_references
     WHERE company_id=$1 AND product_id=$2
     ORDER BY reference_date DESC, created_at DESC
     LIMIT $3 OFFSET $4`,
    [company_id, productId, limit, offset]
  );
  return { data: rows, limit, offset };
};

exports.create = async (pool, { user, productId, body }) => {
  const { company_id, id: userId } = user;
  await assertTenancy(pool, productId, company_id);

  const { unit_price, currency, unit, source, reference_date,
          condition, iva_rate, notes, supersedes_id } = body;

  if (unit_price == null || unit_price === '' || !Number.isFinite(Number(unit_price)) || Number(unit_price) < 0)
    throw Object.assign(new Error('unit_price inválido.'), { status: 422 });
  if (!CURRENCIES.includes(currency))
    throw Object.assign(new Error('currency inválida.'), { status: 422 });
  if (!unit || !unit.trim())
    throw Object.assign(new Error('unit requerida.'), { status: 422 });
  if (!SOURCES.includes(source))
    throw Object.assign(new Error('source inválida.'), { status: 422 });
  if (!reference_date || !/^\d{4}-\d{2}-\d{2}$/.test(reference_date))
    throw Object.assign(new Error('reference_date inválida (YYYY-MM-DD).'), { status: 422 });
  if (iva_rate != null && (!Number.isFinite(Number(iva_rate)) || Number(iva_rate) < 0 || Number(iva_rate) >= 1))
    throw Object.assign(new Error('iva_rate debe estar entre 0 y 1 (exclusivo).'), { status: 422 });

  if (supersedes_id) {
    const { rows } = await pool.query(
      'SELECT id FROM product_price_references WHERE id=$1 AND company_id=$2 AND product_id=$3',
      [supersedes_id, company_id, productId]
    );
    if (!rows.length) throw Object.assign(new Error('supersedes_id no válido.'), { status: 422 });
  }

  let rows;
  try {
    ({ rows } = await pool.query(
    `INSERT INTO product_price_references
       (company_id, product_id, unit_price, currency, unit, source,
        reference_date, condition, iva_rate, notes, created_by, supersedes_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING id, unit_price, currency, unit, source, reference_date,
               condition, iva_rate, notes, created_at, supersedes_id`,
    [company_id, productId, unit_price, currency, unit.trim(), source,
     reference_date, condition ?? null, iva_rate ?? null, notes ?? null,
     userId, supersedes_id ?? null]
    ));
  } catch (e) {
    // Una referencia solo admite una sucesora (indice unico parcial sobre supersedes_id).
    if (e.code === '23505') throw Object.assign(new Error('Esa referencia ya fue reemplazada por otra revisión.'), { status: 409 });
    if (e.code === '23514' || e.code === '23503') throw Object.assign(new Error('La referencia de precio no es válida para este producto.'), { status: 422 });
    throw e;
  }
  return rows[0];
};

// Devuelve la mejor sugerencia de precio para un producto a una fecha dada.
// Prioridad: valorización de partida confirmada más reciente ≤ fecha
//            → referencia de precio más reciente ≤ fecha
//            → null
exports.suggest = async (pool, { user, productId, date }) => {
  const { company_id } = user;
  await assertTenancy(pool, productId, company_id);

  const asOf = date || new Date().toISOString().slice(0, 10);

  // Intento 1: valorización de partida confirmada
  const { rows: batchRows } = await pool.query(
    `SELECT bv.unit_cost_original AS unit_price, bv.currency,
            sb.unit, bv.created_at
     FROM stock_batch_valuations bv
     JOIN stock_batches sb ON sb.id = bv.batch_id AND sb.company_id = $1
     WHERE sb.product_id = $2
       AND bv.status = 'confirmed'
       AND bv.unit_cost_original IS NOT NULL
       AND sb.received_date <= $3
     ORDER BY bv.created_at DESC
     LIMIT 1`,
    [company_id, productId, asOf]
  );
  if (batchRows.length) {
    const r = batchRows[0];
    return {
      unit_price: r.unit_price,
      currency: r.currency,
      unit: r.unit,
      source: 'batch_cost',
      status: 'confirmed',
      reference_id: null,
      as_of_date: asOf,
    };
  }

  // Intento 2: referencia de precio del catálogo
  const { rows: refRows } = await pool.query(
    `SELECT id, unit_price, currency, unit, source
     FROM product_price_references
     WHERE company_id=$1 AND product_id=$2 AND reference_date <= $3
     ORDER BY reference_date DESC, created_at DESC
     LIMIT 1`,
    [company_id, productId, asOf]
  );
  if (refRows.length) {
    const r = refRows[0];
    return {
      unit_price: r.unit_price,
      currency: r.currency,
      unit: r.unit,
      source: 'reference',
      status: 'estimated',
      reference_id: r.id,
      as_of_date: asOf,
    };
  }

  return { unit_price: null, currency: null, unit: null, source: null,
           status: 'pending', reference_id: null, as_of_date: asOf };
};
