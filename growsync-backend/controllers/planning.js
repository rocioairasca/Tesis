const {selectionMode}=require('../services/planningSelections');
const economicExecution = require('../services/economicExecution');
const { operationalWindow, operationalSql } = require('../services/campaignWindow');
const { assertCanExecutePlanning } = require('../services/planningExecution');
const planningNotifications = require('../services/planningNotifications');
const planningRecipes = require('../services/planningRecipes');
const {assertSameUnit} = require('../services/inventoryUnits');
const {normalizeQuantity} = require('../services/inventoryConversion');
const inventoryStock = require('../services/stock');
const { pool } = require('../db/supabaseClient');
const { parsePage, parsePageSize } = require('../utils/pagination');
const { createNotification } = require('./notifications');
const { PERMISSIONS, getEffectivePermissions } = require('../constants/permissions');
const requirePermission = require('../middleware/requirePermission');
const planningCompletion = require('../services/planningCompletion');

const lotSelectionJsonSql = `
  SELECT json_agg(
    json_build_object(
      'id', l.id,
      'name', CASE
        WHEN sl.id IS NULL THEN l.name
        ELSE l.name || ' / ' || sl.name
      END,
      'lot_id', l.id,
      'lot_name', l.name,
      'lot_geom', ST_AsGeoJSON(l.geom)::json,
      'lot_location', l.location,
      'sub_lot_id', sl.id,
      'sub_lot_name', sl.name,
      'sub_lot_geom', ST_AsGeoJSON(sl.geom)::json,
      'area_ha', pl.area_ha,
      'selection_mode', COALESCE(pl.selection_mode, CASE WHEN pl.sub_lot_id IS NOT NULL THEN 'sub_lot' WHEN pl.effective_area_ha<pl.area_ha THEN 'manual_portion' ELSE 'full_lot' END),
      'effective_area_ha', COALESCE(pl.effective_area_ha, pl.area_ha)
    )
    ORDER BY l.name, sl.sort_order NULLS FIRST, sl.code NULLS FIRST
  )
  FROM planning_lots pl
  JOIN lots l ON l.id = pl.lot_id
  LEFT JOIN sub_lots sl ON sl.id = pl.sub_lot_id
  WHERE pl.planning_id = b.id
`;

const plannedAreaSql = `
  SELECT COALESCE(ROUND(SUM(COALESCE(pl.effective_area_ha, pl.area_ha))::NUMERIC, 4), 0)
  FROM planning_lots pl
  WHERE pl.planning_id = b.id
`;

const {validateFieldContext} = require('../services/planningFieldContext');

const resolveCrop = async (client, cropId, companyId, options = {}) => {
  if (!cropId) return null;

  const { allowDisabledCropId = null } = options;
  const { rows } = await client.query(
    `
    SELECT id, name, enabled
    FROM crops
    WHERE id = $1
      AND company_id = $2
    LIMIT 1;
    `,
    [cropId, companyId]
  );

  if (!rows.length) {
    const err = new Error('El cultivo seleccionado no existe');
    err.status = 400;
    throw err;
  }

  const crop = rows[0];
  if (!crop.enabled && crop.id !== allowDisabledCropId) {
    const err = new Error('El cultivo seleccionado no está disponible');
    err.status = 400;
    throw err;
  }

  return crop;
};

const assertCropFilterBelongsToCompany = async (cropId, companyId) => {
  if (!cropId) return;

  const { rows } = await pool.query(
    'SELECT 1 FROM crops WHERE id = $1 AND company_id = $2 LIMIT 1',
    [cropId, companyId]
  );

  if (!rows.length) {
    const err = new Error('El cultivo seleccionado no existe');
    err.status = 400;
    throw err;
  }
};

const assertCampaignFilterBelongsToCompany = async (campaignId, companyId) => {
  if (!campaignId) return;

  const { rows } = await pool.query(
    'SELECT 1 FROM campaigns WHERE id = $1 AND company_id = $2 LIMIT 1',
    [campaignId, companyId]
  );

  if (!rows.length) {
    const err = new Error('La campaña seleccionada no existe');
    err.status = 400;
    throw err;
  }
};

const assertLotFilterBelongsToCompany = async (lotId, companyId) => {
  if (!lotId) return;

  const { rows } = await pool.query(
    'SELECT 1 FROM lots WHERE id = $1 AND company_id = $2 LIMIT 1',
    [lotId, companyId]
  );

  if (!rows.length) {
    const err = new Error('El lote seleccionado no existe');
    err.status = 400;
    throw err;
  }
};

const assertSubLotFilterBelongsToCompany = async (subLotId, companyId) => {
  if (!subLotId) return;

  const { rows } = await pool.query(
    'SELECT 1 FROM sub_lots WHERE id = $1 AND company_id = $2 LIMIT 1',
    [subLotId, companyId]
  );

  if (!rows.length) {
    const err = new Error('El sublote seleccionado no existe');
    err.status = 400;
    throw err;
  }
};

const hasEffectivePermission = (user, permission) => {
  const permissions = getEffectivePermissions(user || {});
  return permissions.includes('all') || permissions.includes(permission);
};

// Acceso económico: planning.view + inventory.view, igual que economicExecution.authorize.
const hasEconomicAccess = (user) =>
  hasEffectivePermission(user, PERMISSIONS.PLANNING_VIEW) &&
  hasEffectivePermission(user, PERMISSIONS.INVENTORY_VIEW);

const stripPriceFields = (products) =>
  (products || []).map(({ unit_price, price_currency, price_source, price_status, price_reference_id, ...rest }) => rest);

// Único control de visibilidad de precios para list, getOne y listDisabled.
const applyPriceVisibility = (rows, user) => {
  if (hasEconomicAccess(user)) return;
  rows.forEach(r => { r.products = stripPriceFields(r.products); });
};

// Normaliza los campos económicos de un producto. Nunca confía en el estado enviado por el
// cliente: precio manual => 'estimated'; batch_cost => 'confirmed' (la DB exige evidencia real);
// una referencia solo queda 'confirmed' si la DB valida que es invoice/contract.
const priceInvalid = (message) => Object.assign(new Error(message), { status: 422 });
const normalizePriceFields = (p, canWrite) => {
  if (!canWrite || p.unit_price == null) return [null, null, null, 'pending', null];
  const price = Number(p.unit_price);
  if (!Number.isFinite(price) || price < 0) throw priceInvalid('El precio unitario es inválido.');
  if (!['USD', 'ARS'].includes(p.price_currency)) throw priceInvalid('La moneda del precio es inválida.');
  const source = p.price_source ?? 'manual';
  if (source === 'manual') return [price, p.price_currency, 'manual', 'estimated', null];
  if (source === 'batch_cost') return [price, p.price_currency, 'batch_cost', 'confirmed', null];
  if (source === 'reference') {
    if (!p.price_reference_id) throw priceInvalid('Falta la referencia de precio.');
    return [price, p.price_currency, 'reference', p.price_status === 'confirmed' ? 'confirmed' : 'estimated', p.price_reference_id];
  }
  throw priceInvalid('El origen del precio es inválido.');
};

// ---- Precios en PATCH ------------------------------------------------------------------------
// PATCH reescribe planning_products (DELETE + INSERT), así que los cinco campos de precio de cada
// producto conservado se leen ANTES y se reinsertan. La asociación es SOLO por product_id (la
// clave natural de la fila); nunca por posición en el arreglo.

const PENDING_PRICE = () => [null, null, null, 'pending', null];
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const loadExistingPrices = async (client, planningId, companyId) => {
  const { rows } = await client.query(
    `SELECT pp.product_id, pp.unit_price, pp.price_currency, pp.price_source, pp.price_status, pp.price_reference_id
       FROM planning_products pp
       JOIN planning pl ON pl.id = pp.planning_id AND pl.company_id = $2
      WHERE pp.planning_id = $1
      FOR UPDATE OF pp`,
    [planningId, companyId]
  );
  const byProduct = new Map();
  for (const row of rows) {
    // Dos filas del mismo producto harían ambigua la asociación: se falla cerrado, sin adivinar.
    if (byProduct.has(row.product_id)) {
      throw Object.assign(new Error('La planificación tiene un producto duplicado y no se puede actualizar con seguridad.'), { status: 409 });
    }
    byProduct.set(row.product_id, [row.unit_price, row.price_currency, row.price_source, row.price_status, row.price_reference_id]);
  }
  return byProduct;
};

// Decide los cinco campos de precio de un producto del PATCH:
//  - sin acceso económico: se conservan los existentes; producto nuevo => pendiente. Lo que el
//    cliente envíe sobre precios se ignora por completo (no se inyecta nada);
//  - con acceso y SIN `unit_price` en el cuerpo: se conservan los existentes;
//  - con acceso y `unit_price: null` explícito: se borra el precio (queda pendiente);
//  - con acceso y `unit_price` informado: se normaliza como en el alta.
const resolvePatchPrice = (p, existingTuple, canWrite) => {
  if (!canWrite || !hasOwn(p, 'unit_price')) return existingTuple ? [...existingTuple] : PENDING_PRICE();
  return normalizePriceFields(p, true);
};

const PLANNING_STATUS_TRANSITIONS = {
  planificado: new Set(['pendiente', 'en_progreso', 'completado']),
  pendiente: new Set(['planificado', 'en_progreso', 'completado']),
  en_progreso: new Set(['pendiente', 'completado']),
  completado: new Set(['pendiente']),
  cancelado: new Set([]),
};

const assertPlanningStatusTransition = (currentStatus, nextStatus) => {
  if (!nextStatus) return;

  if (nextStatus === currentStatus) return;

  const allowed = PLANNING_STATUS_TRANSITIONS[currentStatus];
  if (!allowed || !allowed.has(nextStatus)) {
    const err = new Error('Transición de estado no permitida para la planificación');
    err.status = 400;
    err.details = { current_status: currentStatus, next_status: nextStatus };
    throw err;
  }
};

const assertSowingUsesCompletionEndpoint = (activityType, nextStatus) => {
  if (activityType === 'siembra' && nextStatus === 'completado') {
    const err = new Error('Para completar una siembra, confirmá la fecha efectiva de siembra.');
    err.status = 400;
    throw err;
  }
};

const calendarDateSql = (param) => `left($${param}::text, 10)::date`;

const campaignWindowSql = operationalSql();

const resolveCampaign = async (client, campaignId, companyId, options = {}) => {
  if (!campaignId) {
    const err = new Error('Seleccioná una campaña.');
    err.status = 400;
    throw err;
  }

  const {
    allowClosedCampaignId = null,
    allowClosedHistorical = false,
    startAt = null,
    endAt = null,
  } = options;
  const { rows } = await client.query(
    `
    SELECT id, name, status, work_start_date, start_date, end_date, work_end_date
    FROM campaigns
    WHERE id = $1
      AND company_id = $2
    LIMIT 1;
    `,
    [campaignId, companyId]
  );

  if (!rows.length) {
    const err = new Error('La campaña seleccionada no existe');
    err.status = 400;
    throw err;
  }

  const campaign = rows[0];
  if (startAt && endAt) {
    const { rows: dateRows } = await client.query(
      `
      WITH compatible_campaigns AS (
        SELECT id, name, status, start_date
        FROM campaigns
        WHERE company_id = $5
          AND ${calendarDateSql(1)} >= ${campaignWindowSql.start}
          AND (${campaignWindowSql.end} IS NULL OR ${calendarDateSql(2)} <= ${campaignWindowSql.end})
      )
      SELECT
        (
          ${calendarDateSql(1)} >= $3::date
          AND ($4::date IS NULL OR ${calendarDateSql(2)} <= $4::date)
        ) AS matches_campaign,
        (
          SELECT CASE
            WHEN COUNT(*) = 1 THEN (
              SELECT json_build_object('id', id, 'name', name, 'status', status)
              FROM compatible_campaigns
              ORDER BY start_date DESC, name ASC
              LIMIT 1
            )
            ELSE NULL
          END
          FROM compatible_campaigns
          LIMIT 1
        ) AS suggested_campaign;
      `,
      [startAt, endAt, operationalWindow(campaign).start, operationalWindow(campaign).end, companyId]
    );

    if (!dateRows[0]?.matches_campaign) {
      const err = new Error(`La fecha seleccionada está fuera de la ventana operativa de ${campaign.name}.`);
      err.status = 400;
      err.details = { suggested_campaign: dateRows[0]?.suggested_campaign || null };
      throw err;
    }
  }

  if (
    campaign.status !== 'active'
    && campaign.id !== allowClosedCampaignId
    && !allowClosedHistorical
  ) {
    const err = new Error('La campaña seleccionada está cerrada');
    err.status = 400;
    throw err;
  }

  return campaign;
};

const {normalizeLotSelections,resolveLotSelections,selectionKey,haveSameSelections,checkLotScheduleConflicts,insertPlanningLots,validateEffectiveArea} = require('../services/planningSelections');

/**
 * Controlador: Planificación
 * Ubicación: controllers/planning.js
 * Descripción:
 *  Maneja la gestión de planificaciones (actividades agrícolas).
 * Opciones: includeDisabled, includeCanceled
 */

/**
 * LISTAR PLANIFICACIONES (habilitadas por defecto)
 */
exports.list = async (req, res, next) => {
  try {
    const {
      from, to, type, status, responsible, lotId, search, mine,
      cropId, campaignId, subLotId,
      includeDisabled = false, includeCanceled = false,
      page = 1, pageSize = 20
    } = req.query;

    const { company_id } = req.user;
    if (!company_id) {
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }
    const onlyMine = mine === true || mine === 'true' || mine === '1';
    if (onlyMine && responsible) {
      return res.status(400).json({ message: "No se puede combinar 'Mis tareas' con otro responsable." });
    }
    if (onlyMine && !req.user.id) return res.status(401).json({ message: 'No pudimos identificar tu usuario.' });
    await assertCropFilterBelongsToCompany(cropId, company_id);
    await assertCampaignFilterBelongsToCompany(campaignId, company_id);
    await assertLotFilterBelongsToCompany(lotId, company_id);
    await assertSubLotFilterBelongsToCompany(subLotId, company_id);

    // Build WHERE dinámico
    let p = [company_id];
    const w = [`p.company_id = $1`];

    // Soft delete / cancelados (por defecto se ocultan)
    if (onlyMine || !includeDisabled) w.push(`p.enabled IS TRUE`);
    if (!includeCanceled) w.push(`p.status <> 'cancelado'`);
    if (onlyMine) {
      p.push(req.user.id);
      w.push(`p.responsible_user = $${p.length}`);
      w.push(`p.status IN ('pendiente', 'planificado', 'en_progreso')`);
    }

    if (from && to) {
      p.push(from, to);
      w.push(`p.date_range && tstzrange($${p.length - 1}, $${p.length}, '[]')`);
    } else if (to) {
      // Upper horizon without a lower bound retains every overdue assignment.
      p.push(to);
      w.push(`p.start_at <= $${p.length}`);
    } else if (from) {
      p.push(from);
      w.push(`p.end_at >= $${p.length}`);
    }

    if (type) {
      p.push(type);
      w.push(`p.activity_type = $${p.length}`);
    }

    // Filtro por estado usa el estado "efectivo" (derivado en_demora si pasa end_at)
    if (status) {
      p.push(status);
      w.push(`(
        CASE
          WHEN p.status NOT IN ('completado','cancelado') AND now() > p.end_at
          THEN 'en_demora'
          ELSE p.status
        END
      ) = $${p.length}`);
    }

    if (responsible) {
      p.push(responsible);
      w.push(`p.responsible_user = $${p.length}`);
    }

    if (lotId) {
      p.push(lotId);
      w.push(`EXISTS (
        SELECT 1
        FROM planning_lots pl
        WHERE pl.planning_id = p.id AND pl.lot_id = $${p.length}
      )`);
    }

    if (subLotId) {
      p.push(subLotId);
      w.push(`EXISTS (
        SELECT 1
        FROM planning_lots pl
        WHERE pl.planning_id = p.id AND pl.sub_lot_id = $${p.length}
      )`);
    }

    if (cropId) {
      p.push(cropId);
      w.push(`p.crop_id = $${p.length}`);
    }

    if (campaignId) {
      p.push(campaignId);
      w.push(`p.campaign_id = $${p.length}`);
    }

    if (search) {
      p.push(`%${search}%`);
      w.push(`(p.title ILIKE $${p.length} OR p.description ILIKE $${p.length})`);
    }

    const whereSql = w.length ? `WHERE ${w.join(' AND ')}` : '';

    const limit = parsePageSize(pageSize, 20, 1000);
    const offset = (parsePage(page, 1) - 1) * limit;

    // 1) COUNT total (sin LIMIT/OFFSET)
    const countSql = `
      SELECT COUNT(*)::int AS total
      FROM planning p
      JOIN users u ON u.id = p.responsible_user AND u.company_id = p.company_id
      ${whereSql};
    `;
    const { rows: countRows } = await pool.query(countSql, p.slice());
    const total = countRows?.[0]?.total ?? 0;

    // Stable ordering across pages: overdue first, then current/upcoming by date.
    const taskOrder = alias => `CASE WHEN ${alias}.status NOT IN ('completado','cancelado') AND now() > ${alias}.end_at THEN 0 ELSE 1 END, ${alias}.start_at ASC, ${alias}.id ASC`;
    // 2) DATA con LIMIT/OFFSET
    p.push(limit, offset);
    const dataSql = `
      WITH base AS (
        SELECT p.*,
               CASE
                 WHEN p.status NOT IN ('completado','cancelado') AND now() > p.end_at
                 THEN 'en_demora' ELSE p.status
               END AS status_effective,
               COALESCE(NULLIF(BTRIM(u.full_name), ''), NULLIF(BTRIM(u.email), ''), 'Usuario') AS responsible_name,
               COALESCE(NULLIF(BTRIM(assigner.full_name), ''), NULLIF(BTRIM(assigner.email), ''), CASE WHEN assigner.id IS NOT NULL THEN 'Usuario' END) AS assigned_by_name,
               c.name AS crop_name,
               cp.name AS campaign_name, cp.start_date AS campaign_start_date, cp.end_date AS campaign_end_date
        FROM planning p
        JOIN users u ON u.id = p.responsible_user AND u.company_id = p.company_id
        LEFT JOIN users assigner ON assigner.id = p.assigned_by AND assigner.company_id = p.company_id
        LEFT JOIN crops c ON c.id = p.crop_id AND c.company_id = p.company_id
        LEFT JOIN campaigns cp ON cp.id = p.campaign_id AND cp.company_id = p.company_id
        ${whereSql}
        ORDER BY ${onlyMine ? taskOrder('p') : 'p.start_at DESC, p.id ASC'}
        LIMIT $${p.length - 1} OFFSET $${p.length}
      )
      SELECT b.*,
             COALESCE((
               ${lotSelectionJsonSql}
             ), '[]') AS lots,
             (${plannedAreaSql}) AS planned_area_ha,
             COALESCE((
               SELECT json_agg(json_build_object('id', pp.id, 'planning_product_id', pp.id, 'actual_amount', pc.actual_amount, 'usage_id', pc.usage_id, 'product_id', pr.id, 'name', pr.name, 'amount', CASE WHEN to_jsonb(pp)->>'dose_amount' IS NOT NULL THEN to_jsonb(pp.amount::text) ELSE to_jsonb(pp.amount) END, 'unit', pp.unit, 'dose_amount', to_jsonb(pp)->>'dose_amount', 'dose_unit', to_jsonb(pp)->>'dose_unit', 'unit_price', pp.unit_price, 'price_currency', pp.price_currency, 'price_source', pp.price_source, 'price_status', pp.price_status, 'price_reference_id', pp.price_reference_id))
               FROM planning_products pp
               JOIN products pr ON pr.id = pp.product_id AND pr.company_id = b.company_id
               LEFT JOIN planning_product_completions pc ON pc.planning_product_id = pp.id AND pc.planning_id = pp.planning_id
               WHERE pp.planning_id = b.id
             ), '[]') AS products
      FROM base b
      ORDER BY ${onlyMine ? taskOrder('b') : 'b.start_at DESC, b.id ASC'};
    `;
    const { rows } = await pool.query(dataSql, p);
    await decoratePlanningProducts(rows, company_id);

    applyPriceVisibility(rows, req.user);

    return res.json({
      data: rows,
      page: Number(page),
      pageSize: limit,
      total,
    });
  } catch (e) {
    next(e);
  }
};

/**
 * OBTENER UNA PLANIFICACIÓN POR ID
 * Incluye lotes y productos asociados
 */
exports.getOne = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { company_id } = req.user;
    if (!company_id) {
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    const sql = `
      WITH base AS (
        SELECT p.*,
               CASE
                 WHEN p.status NOT IN ('completado','cancelado') AND now() > p.end_at
                 THEN 'en_demora' ELSE p.status
               END AS status_effective,
               COALESCE(NULLIF(BTRIM(u.full_name), ''), NULLIF(BTRIM(u.email), ''), 'Usuario') AS responsible_name,
               COALESCE(NULLIF(BTRIM(assigner.full_name), ''), NULLIF(BTRIM(assigner.email), ''), CASE WHEN assigner.id IS NOT NULL THEN 'Usuario' END) AS assigned_by_name,
               c.name AS crop_name,
               cp.name AS campaign_name, cp.start_date AS campaign_start_date, cp.end_date AS campaign_end_date
        FROM planning p
        JOIN users u ON u.id = p.responsible_user AND u.company_id = p.company_id
        LEFT JOIN users assigner ON assigner.id = p.assigned_by AND assigner.company_id = p.company_id
        LEFT JOIN crops c ON c.id = p.crop_id AND c.company_id = p.company_id
        LEFT JOIN campaigns cp ON cp.id = p.campaign_id AND cp.company_id = p.company_id
        WHERE p.id = $1 AND p.company_id = $2
        LIMIT 1
      )
      SELECT b.*,
             COALESCE((
               ${lotSelectionJsonSql}
             ), '[]') AS lots,
             (${plannedAreaSql}) AS planned_area_ha,
             COALESCE((
               SELECT json_agg(json_build_object('id', pp.id, 'planning_product_id', pp.id, 'actual_amount', pc.actual_amount, 'usage_id', pc.usage_id, 'product_id', pr.id, 'name', pr.name, 'amount', CASE WHEN to_jsonb(pp)->>'dose_amount' IS NOT NULL THEN to_jsonb(pp.amount::text) ELSE to_jsonb(pp.amount) END, 'unit', pp.unit, 'dose_amount', to_jsonb(pp)->>'dose_amount', 'dose_unit', to_jsonb(pp)->>'dose_unit', 'unit_price', pp.unit_price, 'price_currency', pp.price_currency, 'price_source', pp.price_source, 'price_status', pp.price_status, 'price_reference_id', pp.price_reference_id))
               FROM planning_products pp
               JOIN products pr ON pr.id = pp.product_id AND pr.company_id = b.company_id
               LEFT JOIN planning_product_completions pc ON pc.planning_product_id = pp.id AND pc.planning_id = pp.planning_id
               WHERE pp.planning_id = b.id
             ), '[]') AS products
      FROM base b;
    `;

    const { rows } = await pool.query(sql, [id, company_id]);

    if (!rows.length) {
      return res.status(404).json({ message: 'No encontramos la planificación solicitada.' });
    }

    if (rows[0].enabled === false) {
      let allowed = false;
      requirePermission(PERMISSIONS.PLANNING_VIEW_DISABLED)(req, res, () => { allowed = true; });
      if (!allowed) return;
    }
    await decoratePlanningProducts(rows, company_id);
    applyPriceVisibility(rows, req.user);
    return res.json(rows[0]);
  } catch (e) {
    next(e);
  }
};

/**
 * CREAR PLANIFICACIÓN
 * Valida conflictos de fechas en lotes y vehículo.
 * Inserta lotes/productos relacionados.
 */
const createPlanningRecord = async (
  client,
  {
    body,
    companyId,
    userId,
    actingUser = null,
    allowClosedHistorical = false,
    forcedStatus = null,
    skipScheduleConflicts = false,
  }
) => {
  const {
    title,
    description,
    activity_type,
    start_at,
    end_at,
    responsible_user,
    status = 'pendiente',
    vehicle_id,
    campaign_id,
    crop_id,
    field_context,
    lot_ids = [],
    lot_selections,
    products = [],
  } = body;

  planningRecipes.rejectClientSnapshot(body);
  const effectiveStatus = forcedStatus || status;
  planningNotifications.rejectClientAuthorship(body);
  await planningNotifications.resolvePlanningResponsible(client, responsible_user, companyId);
  await planningNotifications.resolvePlanningResponsible(client, userId, companyId);
  const creator = userId;

  await resolveCampaign(client, campaign_id, companyId, {
    startAt: start_at,
    endAt: end_at,
    allowClosedHistorical,
  });
  const fieldContext=validateFieldContext(activity_type,crop_id,field_context,{creating:true});
  assertSowingUsesCompletionEndpoint(activity_type, effectiveStatus);
  const resolvedCrop = await resolveCrop(client, crop_id, companyId);

  const requestedSelections = normalizeLotSelections(lot_ids, lot_selections);
  const resolvedSelections = await resolveLotSelections(client, requestedSelections, companyId, {activityType: activity_type});

  if (!skipScheduleConflicts && resolvedSelections.length && start_at && end_at) {
    const conflicts = await checkLotScheduleConflicts(client, resolvedSelections, start_at, end_at, companyId);
    if (conflicts.length) {
      const err = new Error('Ya existe una planificación para ese lote o sublote en el mismo período.');
      err.status = 409;
      throw err;
    }
  }

  if (!skipScheduleConflicts && vehicle_id && start_at && end_at) {
    const q = `
      SELECT 1
      FROM planning p
      WHERE p.vehicle_id = $1
        AND p.status <> 'cancelado'
        AND p.date_range && tstzrange($2::timestamptz, $3::timestamptz, '[]')
        AND p.company_id = $4
      LIMIT 1;
    `;
    const { rows } = await client.query(q, [vehicle_id, start_at, end_at, companyId]);
    if (rows.length) {
      const err = new Error('El vehículo ya está asignado en ese período.');
      err.status = 409;
      throw err;
    }
  }

  const recipeSnapshot = body.recipe_id ? await planningRecipes.build(client, companyId, body.recipe_id,
    {activity_type, field_context:fieldContext, crop_id:crop_id??null}, resolvedSelections) : null;

  const insertSql = `
    INSERT INTO planning(
      title, description, activity_type, start_at, end_at, campaign_id, crop_id,
      responsible_user, status, vehicle_id, created_by, company_id, field_context, assigned_by, assigned_at
    ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $11, now())
    RETURNING id;
  `;
  const { rows: newPlan } = await client.query(insertSql, [
    title?.trim() || null,
    description ?? null,
    activity_type,
    start_at,
    end_at,
    campaign_id,
    crop_id ?? null,
    responsible_user,
    effectiveStatus,
    vehicle_id ?? null,
    creator,
    companyId,
    fieldContext,
  ]);
  const id = newPlan[0].id;

  await insertPlanningLots(client, id, resolvedSelections);
  if(recipeSnapshot){
    await client.query('UPDATE planning SET recipe_id=$3,recipe_name_snapshot=$4 WHERE id=$1 AND company_id=$2',[id,companyId,recipeSnapshot.id,recipeSnapshot.name]);
    await planningRecipes.persistItems(client,id,recipeSnapshot.items);
  }

  if (!recipeSnapshot && Array.isArray(products) && products.length) {
    await assertProductTenancy(client, products, companyId);
    const canWritePrices = hasEconomicAccess(actingUser);
    const tuples = products
      .map((_, i) => `($1, $${i * 8 + 2}, $${i * 8 + 3}, $${i * 8 + 4}, $${i * 8 + 5}, $${i * 8 + 6}, $${i * 8 + 7}, $${i * 8 + 8}, $${i * 8 + 9})`)
      .join(',');
    const params = [id];
    products.forEach(p => {
      params.push(
        p.product_id, p.amount ?? null, p.unit ?? null,
        ...normalizePriceFields(p, canWritePrices)
      );
    });
    await client.query(
      `INSERT INTO planning_products(planning_id, product_id, amount, unit,
         unit_price, price_currency, price_source, price_status, price_reference_id)
       VALUES ${tuples}`,
      params
    );
  }

  return { id, resolvedCrop, resolvedSelections };
};

exports.create = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { company_id, id: userId } = req.user;
    if (!company_id) {
      client.release();
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    await client.query('BEGIN');
    const { id } = await createPlanningRecord(client, {
      body: req.body,
      companyId: company_id,
      userId,
      actingUser: req.user,
      allowClosedHistorical: hasEffectivePermission(req.user, PERMISSIONS.PLANNING_EDIT),
    });

    const notificationEvents = await planningNotifications.prepare(client, {
      after: await planningNotifications.snapshot(client, id, company_id),
      actorId: req.user.id, companyId: company_id, operation: 'create',
    });
    await client.query('COMMIT');

    await planningNotifications.dispatch(notificationEvents, createNotification);

    client.release();
    return res.status(201).json({ id });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    client.release();
    next(e);
  }
};

exports.registerCompleted = async (req, res, next) => {
  const client = await pool.connect();
  try {
    if(!req.body.recipe_id && req.body.actual_products!==undefined)throw Object.assign(new Error('Las cantidades reales por producto requieren una receta. Para carga manual usá productos.'),{status:400});
    const { company_id, id: userId } = req.user;
    if (!company_id) {
      client.release();
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    const effectiveDate = req.body.activity_type === 'siembra'
      ? planningCompletion.getEffectiveSowingDate(req.body.effective_date)
      : planningCompletion.getEffectiveWorkDate(req.body.effective_date);

    await client.query('BEGIN');

    const { id } = await createPlanningRecord(client, {
      body: req.body,
      companyId: company_id,
      userId,
      actingUser: req.user,
      allowClosedHistorical: hasEffectivePermission(req.user, PERMISSIONS.PLANNING_EDIT),
      forcedStatus: 'pendiente',
      skipScheduleConflicts: true,
    });

    const planning = await planningCompletion.getPlanningForCompletion(client, id, company_id);
    const actualProducts=req.body.recipe_id
      ? await planningRecipes.actualProductsForRegistration(client,id,company_id,req.body.actual_products) : [];
    let completion;

    if (planning.activity_type === 'siembra') {
      await resolveCrop(client, planning.crop_id, company_id);
      completion = await planningCompletion.completeSowingPlanning(client, planning, {
        economic: economicExecution.completionInput(req.user, req.body.economic),
        actorId: req.user.id,
        effectiveDate,
        companyId: company_id,
        historical: true,
        registeredRetroactively: true,
        actualProducts,
      });
    } else if (
      planningCompletion.PRODUCT_CONSUMING_ACTIVITIES.has(planning.activity_type)
    ) {
      completion = await planningCompletion.completeWorkPlanning(client, planning, {
        economic: economicExecution.completionInput(req.user, req.body.economic),
        actorId: req.user.id,
        effectiveDate,
        companyId: company_id,
        registeredRetroactively: true,
        actualProducts,
      });
    } else {
      completion = await planningCompletion.completeActivityWithoutProductiveEffects(client, planning, {
        actorId: req.user.id,
        economic: economicExecution.completionInput(req.user, req.body.economic),
        effectiveDate,
        companyId: company_id,
        registeredRetroactively: true,
        actualProducts,
      });
    }

    await client.query('COMMIT');

    return res.status(201).json({
      ok: true,
      id,
      status: 'completado',
      effective_date: effectiveDate,
      registered_retroactively: true,
      assignments_created: completion.assignments_created || 0,
      closed_previous_cycles: completion.closed_previous_cycles || 0,
      usage_records_created: completion.usage_records_created || 0,
    });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    if (e.code === '23505') {
      return res.status(409).json({ message: 'Esta planificación ya registró sus efectos de completado.' });
    }
    next(e);
  } finally {
    client.release();
  }
};

exports.start = async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const planning = await planningCompletion.getPlanningForCompletion(client, req.params.id, req.user.company_id);
    assertCanExecutePlanning(req.user, planning);
    if (!['planificado', 'pendiente', 'en_progreso'].includes(planning.status)) {
      throw Object.assign(new Error('No se puede iniciar una tarea completada.'), { status: 409 });
    }
    const alreadyStarted = planning.status === 'en_progreso';
    if (!alreadyStarted) await client.query("UPDATE planning SET status='en_progreso', updated_at=now() WHERE id=$1 AND company_id=$2", [planning.id, req.user.company_id]);
    await client.query('COMMIT');
    return res.json({ ok: true, status: 'en_progreso', already_applied: alreadyStarted });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    next(error);
  } finally { client.release(); }
};

exports.completeActivity = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { company_id } = req.user, { id } = req.params;
    const effectiveDate = planningCompletion.getEffectiveWorkDate(req.body.effective_date);
    await client.query('BEGIN');
    const planning = await planningCompletion.getPlanningForCompletion(client, id, company_id);
    assertCanExecutePlanning(req.user, planning);
    if (!['riego', 'mantenimiento', 'otro', 'cosecha'].includes(planning.activity_type)) {
      throw Object.assign(new Error('Esta actividad requiere su flujo de completion con productos.'), { status: 400 });
    }
    await planningCompletion.completeActivityWithoutProductiveEffects(client, planning, {
        actorId: req.user.id,
        economic: economicExecution.completionInput(req.user, req.body.economic),
      effectiveDate, companyId: company_id, registeredRetroactively: false,
    });
    const notificationEvents = await planningNotifications.prepare(client, {
      after: await planningNotifications.snapshot(client, id, company_id),
      actorId: req.user.id, companyId: company_id, operation: 'completion',
    });
    await client.query('COMMIT');
    await planningNotifications.dispatch(notificationEvents, createNotification);
    return res.json({ ok: true, message: 'La tarea fue completada.' });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    next(error);
  } finally { client.release(); }
};

exports.completeSowing = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    planningNotifications.rejectClientAuthorship(req.body);
    const { actual_products = [] } = req.body;
    const { company_id } = req.user;
    const effectiveDate = planningCompletion.getEffectiveSowingDate(req.body.effective_date);

    if (!company_id) {
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    await client.query('BEGIN');

    const planning = await planningCompletion.getPlanningForCompletion(client, id, company_id);
    assertCanExecutePlanning(req.user, planning);
    await resolveCrop(client, planning.crop_id, company_id);
    const completion = await planningCompletion.completeSowingPlanning(client, planning, {
        economic: economicExecution.completionInput(req.user, req.body.economic),
        actorId: req.user.id,
      actualProducts: actual_products,
      effectiveDate,
      companyId: company_id,
      registeredRetroactively: false,
    });

    const notificationEvents = completion.already_applied ? [] : await planningNotifications.prepare(client, {
      after: await planningNotifications.snapshot(client, id, company_id),
      actorId: req.user.id, companyId: company_id, operation: 'completion',
    });
    await client.query('COMMIT');

    if (completion.already_applied) {
      return res.status(200).json({
        ok: true,
        already_applied: true,
        message: completion.message,
      });
    }

    await planningNotifications.dispatch(notificationEvents, createNotification);

    return res.json({
      ok: true,
      message: completion.planned_products_count
        ? 'La siembra fue completada, el cultivo quedó registrado y se actualizaron los productos utilizados.'
        : 'La siembra fue completada y el cultivo quedó registrado.',
      assignments_created: completion.assignments_created,
      closed_previous_cycles: completion.closed_previous_cycles,
      usage_records_created: completion.usage_records_created,
    });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    if (e.code === '23505') {
      return res.status(409).json({ message: 'Esta siembra ya fue registrada en el estado productivo.' });
    }
    next(e);
  } finally {
    client.release();
  }
};

exports.completeWork = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    planningNotifications.rejectClientAuthorship(req.body);
    const { actual_products = [] } = req.body;
    const effectiveDate = planningCompletion.getEffectiveWorkDate(req.body.effective_date);
    const { company_id } = req.user;

    if (!company_id) {
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    await client.query('BEGIN');

    const planning = await planningCompletion.getPlanningForCompletion(client, id, company_id);
    assertCanExecutePlanning(req.user, planning);
    const completion = await planningCompletion.completeWorkPlanning(client, planning, {
        economic: economicExecution.completionInput(req.user, req.body.economic),
        actorId: req.user.id,
      actualProducts: actual_products,
      effectiveDate,
      companyId: company_id,
      registeredRetroactively: false,
    });

    const notificationEvents = completion.already_applied ? [] : await planningNotifications.prepare(client, {
      after: await planningNotifications.snapshot(client, id, company_id),
      actorId: req.user.id, companyId: company_id, operation: 'completion',
    });
    await client.query('COMMIT');

    if (completion.already_applied) {
      return res.status(200).json({
        ok: true,
        already_applied: true,
        message: completion.message,
      });
    }

    await planningNotifications.dispatch(notificationEvents, createNotification);

    return res.json({
      ok: true,
      message: completion.planned_products_count
        ? 'El trabajo fue completado y los productos utilizados quedaron registrados.'
        : 'El trabajo fue completado.',
      usage_records_created: completion.usage_records_created,
    });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    if (e.code === '23505') {
      return res.status(409).json({ message: 'Esta planificación ya registró sus consumos.' });
    }
    next(e);
  } finally {
    client.release();
  }
};

/**
 * ACTUALIZAR PLANIFICACIÓN
 * Revalida conflictos si cambian fechas/lotes/vehículo.
 * Actualiza relaciones (borra y reinserta lotes/productos).
 */
exports.update = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const {
      title, description, activity_type, start_at, end_at,
      responsible_user, status, vehicle_id, campaign_id, crop_id, field_context, lot_ids, lot_selections, products
    } = req.body;

    const { company_id } = req.user;
    if (!company_id) {
      client.release();
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    planningNotifications.rejectClientAuthorship(req.body);
    planningRecipes.rejectClientSnapshot(req.body);
    await client.query('BEGIN');

    // Verificar que la planificación pertenezca a la compañía
    const checkSql = "SELECT * FROM planning WHERE id = $1 AND company_id = $2 FOR UPDATE";
    const { rows: checkRows } = await client.query(checkSql, [id, company_id]);
    if (checkRows.length === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ message: 'No encontramos la planificación solicitada.' });
    }

    const beforeNotification = await planningNotifications.snapshot(client, id, company_id);
    const reassigned = responsible_user !== undefined && String(responsible_user).toLowerCase() !== checkRows[0].responsible_user;
    if (reassigned) {
      await planningNotifications.resolvePlanningResponsible(client, responsible_user, company_id);
      await planningNotifications.resolvePlanningResponsible(client, req.user.id, company_id);
    }

    const { rows: productCompletionRows } = await client.query(
      `
      SELECT 1
      FROM planning_product_completions ppc
      WHERE ppc.planning_id = $1
      LIMIT 1;
      `,
      [id]
    );
    const hasProductCompletions = productCompletionRows.length > 0;
    const updatesProductImpactStructure = (
      req.body.recipe_id !== undefined
      || products !== undefined
      || lot_ids !== undefined
      || lot_selections !== undefined
      || start_at !== undefined
      || end_at !== undefined
      || field_context !== undefined
      || crop_id !== undefined
      || campaign_id !== undefined
      || activity_type !== undefined
    );

    if (hasProductCompletions && updatesProductImpactStructure) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(409).json({
        message: 'Esta planificación ya registró consumos de productos. Corregí los usos asociados antes de modificarla.',
      });
    }

    if (status !== undefined) {
      assertPlanningStatusTransition(checkRows[0].status, status);
      assertSowingUsesCompletionEndpoint(activity_type ?? checkRows[0].activity_type, status);

      if (hasProductCompletions && checkRows[0].status === 'completado' && status !== 'completado') {
        await client.query('ROLLBACK');
        client.release();
        return res.status(409).json({
          message: 'Esta planificación ya registró consumos de productos. Corregí los usos asociados antes de reabrirla.',
        });
      }

      if (checkRows[0].status === 'completado' && status !== 'completado') {
        const { rows: sourcedAssignments } = await client.query(
          `
          SELECT 1
          FROM crop_assignments
          WHERE source_planning_id = $1
            AND company_id = $2
          LIMIT 1;
          `,
          [id, company_id]
        );

        if (sourcedAssignments.length) {
          await client.query('ROLLBACK');
          client.release();
          return res.status(409).json({
            message: 'Esta siembra ya actualizó el estado productivo. Corregí el cultivo registrado antes de reabrirla.',
          });
        }
      }
    }

    const currentPlanning = checkRows[0];
    const datesChanged = (start_at !== undefined && new Date(start_at).getTime() !== new Date(currentPlanning.start_at).getTime())
      || (end_at !== undefined && new Date(end_at).getTime() !== new Date(currentPlanning.end_at).getTime());
    const campaignChanged = campaign_id !== undefined && campaign_id !== currentPlanning.campaign_id;
    if (campaignChanged || datesChanged) {
      await resolveCampaign(client, campaign_id !== undefined ? campaign_id : currentPlanning.campaign_id, company_id, {
        allowClosedCampaignId: currentPlanning.campaign_id,
        allowClosedHistorical: hasEffectivePermission(req.user, PERMISSIONS.PLANNING_EDIT),
        startAt: start_at ?? currentPlanning.start_at,
        endAt: end_at ?? currentPlanning.end_at,
      });
    }

    const effectiveActivityType = activity_type ?? checkRows[0].activity_type;
    const effectiveCropId = crop_id !== undefined ? crop_id : checkRows[0].crop_id;
    const effectiveContext=field_context !== undefined ? field_context : checkRows[0].field_context;
    if (crop_id !== undefined || activity_type !== undefined || field_context !== undefined) {
      validateFieldContext(effectiveActivityType,effectiveCropId,effectiveContext,{
        creating: checkRows[0].field_context != null || (activity_type !== undefined && activity_type !== checkRows[0].activity_type),
      });
      if(checkRows[0].status==='completado' && field_context !== undefined && field_context !== checkRows[0].field_context)
        throw Object.assign(new Error('La situación del lote de una actividad completada no puede modificarse desde esta edición.'),{status:409});
    }
    if (crop_id !== undefined) {
      await resolveCrop(client, crop_id, company_id, {
        allowDisabledCropId: checkRows[0].crop_id,
      });
    }

    const hasLotSelectionsPayload = Array.isArray(lot_selections);
    const hasLegacyLotIdsPayload = Array.isArray(lot_ids);
    const shouldUpdateLots = hasLotSelectionsPayload || hasLegacyLotIdsPayload;
    const shouldCheckLotConflicts = shouldUpdateLots || start_at !== undefined || end_at !== undefined;
    const requestedSelections = shouldUpdateLots
      ? normalizeLotSelections(lot_ids, lot_selections)
      : [];
    let existingSelections = [];

    if (shouldCheckLotConflicts || activity_type !== undefined || checkRows[0].recipe_id || req.body.recipe_id !== undefined) {
      const { rows } = await client.query(
        'SELECT lot_id, sub_lot_id, area_ha, effective_area_ha, selection_mode FROM planning_lots WHERE planning_id = $1',
        [id]
      );
      existingSelections = rows.map(row => ({
        lot_id: row.lot_id,
        sub_lot_id: row.sub_lot_id || null,
        area_ha: row.area_ha,
        effective_area_ha: row.effective_area_ha,
        selection_mode: row.selection_mode,
      }));
    }

    const relationChanged = shouldUpdateLots
      ? !haveSameSelections(existingSelections, requestedSelections)
      : false;
    const existingHistoricalKeys = new Set(
      existingSelections
        .filter(row => row.sub_lot_id)
        .map(selectionKey)
    );
    let resolvedSelections = [];
    if (shouldUpdateLots) {
      if(checkRows[0].status === 'completado') {
        if(relationChanged || requestedSelections.some(selection => {
          const old=existingSelections.find(row=>selectionKey(row)===selectionKey(selection));
          return (selection.selection_mode!=null&&selectionMode(selection,old.area_ha)!==selectionMode(old)) || selection.effective_area_ha != null && Number(selection.effective_area_ha)!==Number(old.effective_area_ha ?? old.area_ha);
        })) throw Object.assign(new Error('La superficie de una planificación completada no puede modificarse.'),{status:409});
        resolvedSelections=existingSelections;
      } else {
        const unchangedAreas = !relationChanged && requestedSelections.every(selection=>{
          const old=existingSelections.find(row=>selectionKey(row)===selectionKey(selection));
          const effective=validateEffectiveArea(selection.effective_area_ha,old.area_ha,effectiveActivityType,old.sub_lot_id);
          return selectionMode(selection,old.area_ha)===selectionMode(old) && Number(effective ?? old.area_ha)===Number(old.effective_area_ha ?? old.area_ha);
        });
        if(unchangedAreas) {
          // Unchanged selections keep their snapshot, including archived layouts or changed geometry.
          resolvedSelections=existingSelections;
        } else {
          const physicalSelections=await resolveLotSelections(client, requestedSelections, company_id, {
            allowHistoricalSelectionKeys: existingHistoricalKeys, activityType: effectiveActivityType,
          });
          resolvedSelections=physicalSelections.map(row=>{
            const old=existingSelections.find(item=>selectionKey(item)===selectionKey(row));
            const area=old?.area_ha ?? row.area_ha;
            const requested=requestedSelections.find(item=>selectionKey(item)===selectionKey(row));
            return {...row,area_ha:area,effective_area_ha:validateEffectiveArea(requested.effective_area_ha,area,effectiveActivityType,row.sub_lot_id)};
          });
        }
      }
    } else if(activity_type !== undefined) {
      for(const row of existingSelections) validateEffectiveArea(row.effective_area_ha,row.area_ha,effectiveActivityType,row.sub_lot_id);
    }

    // Revalidar conflictos si cambian fecha/lotes/vehículo
    if (shouldCheckLotConflicts) {
      const effectiveStartAt = start_at ?? checkRows[0].start_at;
      const effectiveEndAt = end_at ?? checkRows[0].end_at;
      const selectionsForConflict = shouldUpdateLots ? resolvedSelections : existingSelections;
      const conflicts = await checkLotScheduleConflicts(
        client,
        selectionsForConflict,
        effectiveStartAt,
        effectiveEndAt,
        company_id,
        id
      );
      if (conflicts.length) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(409).json({
          message: 'Ya existe una planificación para ese lote o sublote en el mismo período.',
        });
      }
    }

    if (vehicle_id && start_at && end_at) {
      const q = `
        SELECT 1
        FROM planning p
        WHERE p.vehicle_id = $1
          AND p.status <> 'cancelado'
          AND p.date_range && tstzrange($2::timestamptz, $3::timestamptz, '[]')
          AND p.id <> $4
          AND p.company_id = $5
        LIMIT 1;
      `;
      const { rows } = await client.query(q, [vehicle_id, start_at, end_at, id, company_id]);
      if (rows.length) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(409).json({
          message: 'El vehículo ya está asignado en ese período.',
        });
      }
    }

    // Update parcial
    const sets = [];
    const vals = [];
    const push = (v, k) => {
      vals.push(v);
      sets.push(`${k} = $${vals.length}`);
    };

    if (title !== undefined) push(title?.trim() || null, 'title');
    if (description !== undefined) push(description, 'description');
    if (activity_type !== undefined) push(activity_type, 'activity_type');
    if (start_at !== undefined) push(start_at, 'start_at');
    if (end_at !== undefined) push(end_at, 'end_at');
    if (responsible_user !== undefined) push(responsible_user, 'responsible_user');
    if (reassigned) {
      push(req.user.id, 'assigned_by');
      sets.push('assigned_at = now()');
    }
    if (status !== undefined) push(status, 'status');
    if (vehicle_id !== undefined) push(vehicle_id, 'vehicle_id');
    if (campaign_id !== undefined) push(campaign_id, 'campaign_id');
    if (crop_id !== undefined) push(crop_id, 'crop_id');
    if (field_context !== undefined || activity_type === 'siembra') push(effectiveActivityType === 'siembra' ? null : (field_context ?? null), 'field_context');

    if (sets.length > 0) {
      vals.push(id, company_id);
      const updateSql = `
        UPDATE planning
        SET ${sets.join(', ')}
        WHERE id = $${vals.length - 1} AND company_id = $${vals.length};
      `;
      await client.query(updateSql, vals);
    }

    // Lotes
    if (shouldUpdateLots && checkRows[0].status !== 'completado') {
      if(relationChanged) {
        await client.query('DELETE FROM planning_lots WHERE planning_id = $1', [id]);
        await insertPlanningLots(client, id, resolvedSelections);

      } else {
        for(const selection of resolvedSelections) await client.query(
          'UPDATE planning_lots SET effective_area_ha=$1, selection_mode=$5 WHERE planning_id=$2 AND lot_id=$3 AND sub_lot_id IS NOT DISTINCT FROM $4::uuid AND (effective_area_ha IS DISTINCT FROM $1::numeric OR selection_mode IS DISTINCT FROM $5::text)',
          [selection.effective_area_ha,id,selection.lot_id,selection.sub_lot_id,selection.selection_mode]);
      }
    }

    // Recipe snapshots are resolved by the server; manual planning remains unchanged.
    const recipeManaged = await planningRecipes.update(client, {
      companyId:company_id,id,current:checkRows[0],body:req.body,
      planning:{activity_type:effectiveActivityType,field_context:effectiveActivityType==='siembra'?null:effectiveContext,crop_id:effectiveCropId},
      selections:shouldUpdateLots?resolvedSelections:existingSelections,
    });
    // Productos
    if (Array.isArray(products) && !recipeManaged) {
      await assertProductTenancy(client, products, company_id);
      if (new Set(products.map(p => p.product_id)).size !== products.length) {
        throw Object.assign(new Error('Hay productos repetidos en la planificación.'), { status: 422 });
      }
      // Todo dentro de la misma transacción: los precios se leen y bloquean antes del DELETE, y
      // cualquier error posterior (incluida la validación de precios) revierte todo con ROLLBACK.
      const existingPrices = await loadExistingPrices(client, id, company_id);
      const canWritePrices = hasEconomicAccess(req.user);
      const priceTuples = products.map(p => resolvePatchPrice(p, existingPrices.get(p.product_id), canWritePrices));
      await client.query('DELETE FROM planning_products WHERE planning_id = $1', [id]);
      if (products.length) {
        const tuples = products
          .map((_, i) => `($1, $${i * 8 + 2}, $${i * 8 + 3}, $${i * 8 + 4}, $${i * 8 + 5}, $${i * 8 + 6}, $${i * 8 + 7}, $${i * 8 + 8}, $${i * 8 + 9})`)
          .join(',');
        const params = [id];
        products.forEach((p, i) => {
          params.push(p.product_id, p.amount ?? null, p.unit ?? null, ...priceTuples[i]);
        });
        await client.query(
          `INSERT INTO planning_products(planning_id, product_id, amount, unit,
             unit_price, price_currency, price_source, price_status, price_reference_id)
           VALUES ${tuples}`,
          params
        );
      }
    }

    const notificationEvents = await planningNotifications.prepare(client, {
      before: beforeNotification, after: await planningNotifications.snapshot(client, id, company_id),
      actorId: req.user.id, companyId: company_id, operation: 'update',
    });
    await client.query('COMMIT');

    await planningNotifications.dispatch(notificationEvents, createNotification);

    client.release();
    res.json({ ok: true });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    client.release();
    next(e);
  }
};

/**
 * DESHABILITAR PLANIFICACIÓN (Soft Delete)
 * Oculta la planificación y la marca como cancelada.
 */
exports.remove = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { company_id } = req.user;
    if (!company_id) {
      client.release();
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    await client.query('BEGIN');

    // Verificar existencia y compañía
    const checkSql = 'SELECT * FROM planning WHERE id = $1 AND company_id = $2 FOR UPDATE';
    const { rows: checkRows } = await client.query(checkSql, [id, company_id]);
    if (checkRows.length === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ message: 'No encontramos la planificación solicitada.' });
    }

    const current = checkRows[0];
    if (current.status === 'completado') {
      const { rows: productCompletionRows } = await client.query(
        `
        SELECT 1
        FROM planning_product_completions ppc
        WHERE ppc.planning_id = $1
        LIMIT 1;
        `,
        [id]
      );

      await client.query('ROLLBACK');
      client.release();
      return res.status(409).json({
        error: 'No se puede cancelar una planificación completada',
        message: productCompletionRows.length
          ? 'Esta planificación ya registró consumos de productos. Corregí los usos asociados antes de cancelarla.'
          : 'Reabrí la planificación antes de cancelarla.',
      });
    }

    if (current.status === 'cancelado' || current.enabled === false) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(409).json({
        error: 'La planificación ya está cancelada',
      });
    }

    const updateSql = `
      UPDATE planning
      SET enabled = false, status = 'cancelado'
      WHERE id = $1 AND company_id = $2;
    `;
    await client.query(updateSql, [id, company_id]);

    const notificationEvents = await planningNotifications.prepare(client, {
      before: current, after: await planningNotifications.snapshot(client, id, company_id),
      actorId: req.user.id, companyId: company_id, operation: 'cancel',
    });
    await client.query('COMMIT');
    await planningNotifications.dispatch(notificationEvents, createNotification);
    client.release();
    res.json({ ok: true });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    client.release();
    next(e);
  }
};

/**
 * LISTAR PLANIFICACIONES DESHABILITADAS
 */
exports.listDisabled = async (req, res, next) => {
  try {
    const {
      page = 1, pageSize = 20,
      status, responsible, lotId, subLotId, cropId, campaignId, search
    } = req.query;

    const { company_id } = req.user;
    if (!company_id) {
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }
    await assertCropFilterBelongsToCompany(cropId, company_id);
    await assertCampaignFilterBelongsToCompany(campaignId, company_id);
    await assertLotFilterBelongsToCompany(lotId, company_id);
    await assertSubLotFilterBelongsToCompany(subLotId, company_id);

    let p = [company_id];
    const w = [`p.enabled IS FALSE`, `p.company_id = $1`];

    if (status) {
      p.push(status);
      w.push(`(
        CASE
          WHEN p.status NOT IN ('completado', 'cancelado') AND now() > p.end_at
          THEN 'en_demora'
          ELSE p.status
        END
      ) = $${p.length}`);
    }

    if (responsible) {
      p.push(responsible);
      w.push(`p.responsible_user = $${p.length}`);
    }

    if (lotId) {
      p.push(lotId);
      w.push(`EXISTS (
        SELECT 1
        FROM planning_lots pl
        WHERE pl.planning_id = p.id AND pl.lot_id = $${p.length}
      )`);
    }

    if (subLotId) {
      p.push(subLotId);
      w.push(`EXISTS (
        SELECT 1
        FROM planning_lots pl
        WHERE pl.planning_id = p.id AND pl.sub_lot_id = $${p.length}
      )`);
    }

    if (cropId) {
      p.push(cropId);
      w.push(`p.crop_id = $${p.length}`);
    }

    if (campaignId) {
      p.push(campaignId);
      w.push(`p.campaign_id = $${p.length}`);
    }

    if (search) {
      p.push(`%${search}%`);
      w.push(`(p.title ILIKE $${p.length} OR p.description ILIKE $${p.length})`);
    }

    const whereSql = `WHERE ${w.join(' AND ')}`;
    const limit = parsePageSize(pageSize, 20, 1000);
    const offset = (parsePage(page, 1) - 1) * limit;

    // COUNT
    const countSql = `
      SELECT COUNT(*)::int AS total
      FROM planning p
      JOIN users u ON u.id = p.responsible_user AND u.company_id = p.company_id
      ${whereSql};
    `;
    const { rows: countRows } = await pool.query(countSql, p.slice());
    const total = countRows?.[0]?.total ?? 0;

    // DATA
    p.push(limit, offset);
    const dataSql = `
      WITH base AS (
        SELECT p.*,
               CASE
                 WHEN p.status NOT IN ('completado', 'cancelado') AND now() > p.end_at
                 THEN 'en_demora' ELSE p.status
               END AS status_effective,
               COALESCE(NULLIF(BTRIM(u.full_name), ''), NULLIF(BTRIM(u.email), ''), 'Usuario') AS responsible_name,
               COALESCE(NULLIF(BTRIM(assigner.full_name), ''), NULLIF(BTRIM(assigner.email), ''), CASE WHEN assigner.id IS NOT NULL THEN 'Usuario' END) AS assigned_by_name,
               c.name AS crop_name,
               cp.name AS campaign_name, cp.start_date AS campaign_start_date, cp.end_date AS campaign_end_date
        FROM planning p
        JOIN users u ON u.id = p.responsible_user AND u.company_id = p.company_id
        LEFT JOIN users assigner ON assigner.id = p.assigned_by AND assigner.company_id = p.company_id
        LEFT JOIN crops c ON c.id = p.crop_id AND c.company_id = p.company_id
        LEFT JOIN campaigns cp ON cp.id = p.campaign_id AND cp.company_id = p.company_id
        ${whereSql}
        ORDER BY p.start_at DESC
        LIMIT $${p.length - 1} OFFSET $${p.length}
      )
      SELECT b.*,
             COALESCE((
               ${lotSelectionJsonSql}
             ), '[]') AS lots,
             (${plannedAreaSql}) AS planned_area_ha,
             COALESCE((
               SELECT json_agg(json_build_object('id', pp.id, 'planning_product_id', pp.id, 'actual_amount', pc.actual_amount, 'usage_id', pc.usage_id, 'product_id', pr.id, 'name', pr.name, 'amount', CASE WHEN to_jsonb(pp)->>'dose_amount' IS NOT NULL THEN to_jsonb(pp.amount::text) ELSE to_jsonb(pp.amount) END, 'unit', pp.unit, 'dose_amount', to_jsonb(pp)->>'dose_amount', 'dose_unit', to_jsonb(pp)->>'dose_unit'))
               FROM planning_products pp
               JOIN products pr ON pr.id = pp.product_id AND pr.company_id = b.company_id
               LEFT JOIN planning_product_completions pc ON pc.planning_product_id = pp.id AND pc.planning_id = pp.planning_id
               WHERE pp.planning_id = b.id
             ), '[]') AS products
      FROM base b;
    `;
    const { rows } = await pool.query(dataSql, p);
    await decoratePlanningProducts(rows, company_id);

    applyPriceVisibility(rows, req.user);

    return res.json({
      data: rows,
      page: Number(page),
      pageSize: limit,
      total,
    });
  } catch (e) {
    next(e);
  }
};

/**
 * HABILITAR PLANIFICACIÓN (Restaurar)
 */
exports.enable = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { company_id } = req.user;
    if (!company_id) {
      return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
    }

    const sql = `
      UPDATE planning
      SET enabled = true,
          status = CASE WHEN status = 'cancelado' THEN 'pendiente' ELSE status END
      WHERE id = $1 AND company_id = $2
      RETURNING id, status;
    `;
    const { rows } = await pool.query(sql, [id, company_id]);

    if (!rows.length) {
      return res.status(404).json({ message: 'No encontramos la planificación solicitada.' });
    }

    return res.status(200).json({
      ok: true,
      id: rows[0].id,
      status: rows[0].status,
    });
  } catch (e) {
    next(e);
  }
};

async function decoratePlanningProducts(rows, companyId) {
  if (!inventoryStock.isEnabled(companyId)) return;
  const ids = [...new Set(rows.flatMap(row => (row.products || []).map(p => p.product_id)))];
  const stock = await inventoryStock.balances(pool, companyId, ids);
  for (const row of rows) for (const p of row.products || []) p.available_quantity = stock.get(p.product_id)?.available_quantity || '0';
}

async function assertProductTenancy(client, products, companyId) {
  if (!products.length) return;
  const ids = [...new Set(products.map(p=>p.product_id))];
  const {rows} = await client.query('SELECT id,unit FROM products WHERE company_id=$1 AND id=ANY($2::uuid[]) AND enabled=true ORDER BY id FOR UPDATE', [companyId,ids]);
  if (rows.length !== ids.length) throw inventoryStock.fail('Productos no disponibles en esta empresa.',400);
  for(const item of products) {
    const product=rows.find(row=>row.id===item.product_id);
    if(inventoryStock.isEnabled(companyId)) {
      const conversion=normalizeQuantity({quantity:item.amount??'0',inputUnit:item.unit,productUnit:product.unit,allowZero:item.amount==null});
      if(item.amount!=null) item.amount=conversion.normalized_quantity;
      item.unit=product.unit;
    } else item.unit=assertSameUnit(product.unit,item.unit);
  }
}

exports.recipeOptions = async(req,res,next)=>{
  try{res.json(await planningRecipes.options(pool,req.user.company_id,req.query));}catch(error){next(error);}
};