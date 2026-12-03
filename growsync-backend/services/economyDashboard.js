'use strict';
const harvest = require('./harvestResults');
const economic = require('./economicExecution');
const fail = (message, status) => Object.assign(new Error(message), { status });

// Fixed-point sums preserve the six decimal places of sealed costs.
function sum(rows, field, scale = 2) {
  const values = rows.map(row => row[field]);
  if (!values.length || values.every(value => value == null)) return null;
  const total = values.reduce((acc, value) => {
    if (value == null) return acc;
    const [whole, fraction = ''] = String(value).split('.');
    return acc + BigInt(whole) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, '0'));
  }, 0n);
  const base = 10n ** BigInt(scale);
  return `${total / base}.${String(total % base).padStart(scale, '0')}`;
}
function aggregate(rows, costAccess) {
  const production = sum(rows, 'production_kg'), area = sum(rows, 'harvested_area_ha');
  const out = {
    lots: new Set(rows.map(row => row.lot.id)).size, results: rows.length,
    surface_ha: rows.some(row => row.surface_ha == null) ? null : sum(rows, 'surface_ha'),
    production_kg: production, harvested_area_ha: area,
    yield_kg_ha: production == null || area == null ? null : harvest.yieldText(harvest.cents(production), harvest.cents(area)),
  };
  if (costAccess) {
    out.known_cost_usd = sum(rows.map(row => ({ amount: row.costs?.known_total_usd })), 'amount', 6);
    out.incomplete_results = rows.filter(row => row.costs?.status !== 'complete').length;
  }
  return out;
}
async function summary(pool, { user, query = {} }) {
  if (!economic.allowed(user, ['harvest.view'])) throw fail('No tenés permiso para consultar Economía.', 403);
  if (!query.campaign_id) throw fail('La campaña es obligatoria.', 400);
  // Only campaign is accepted. Tenant identity always comes from the authenticated user.
  const state = await harvest.compute(pool, { user, query: { campaign_id: query.campaign_id } });
  const campaign = state.name.campaign.get(state.filters.campaign_id);
  if (!campaign) throw fail('Campaña no encontrada.', 404);
  const byCrop = new Map();
  // Parent rows already include all subdivisions. Never flatten children here.
  for (const row of state.rows) {
    if (!byCrop.has(row.crop.id)) byCrop.set(row.crop.id, []);
    byCrop.get(row.crop.id).push(row);
  }
  return {
    campaign: { id: state.filters.campaign_id, name: campaign }, cost_access: state.costAccess,
    totals: { ...state.summary, ...aggregate(state.rows, state.costAccess) },
    by_crop: [...byCrop.values()].map(rows => ({ crop_id: rows[0].crop.id, crop: rows[0].crop, ...aggregate(rows, state.costAccess) })),
  };
}
async function campaigns(pool, { user }) {
  if (!economic.allowed(user, ['harvest.view'])) throw fail('No tenés permiso para consultar Economía.', 403);
  if (typeof user?.company_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(user.company_id)) {
    throw fail('No pudimos identificar tu empresa.', 400);
  }
  if (!pool) throw fail('Base de datos no disponible.', 503);
  return (await pool.query('SELECT id, name FROM campaigns WHERE company_id = $1 ORDER BY name, id', [user.company_id])).rows;
}
// All inputs here are nonnegative exact decimals from FIN-01. Round ratios once,
// half up, to the requested precision; unknown values and zero denominators stay unknown.
function ratio(numerator, denominator, multiplier = 1n, decimals = 2) {
  if (numerator == null || denominator == null) return null;
  const units = value => {
    const [whole, fraction = ''] = String(value).split('.');
    return BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
  };
  const n = units(numerator), d = units(denominator);
  if (d <= 0n) return null;
  const scale = 10n ** BigInt(decimals), rounded = (n * multiplier * scale * 2n + d) / (2n * d);
  return `${rounded / scale}.${String(rounded % scale).padStart(decimals, '0')}`;
}
async function byCrop(pool, { user, campaignId, cropId }) {
  if (!economic.allowed(user, ['harvest.view'])) throw fail('No tenés permiso para consultar Economía.', 403);
  if (!campaignId || !cropId) throw fail('La campaña y el cultivo son obligatorios.', 400);
  const state = await harvest.compute(pool, { user, query: { campaign_id: campaignId, crop_id: cropId } });
  const campaign = state.name.campaign.get(state.filters.campaign_id), crop = state.name.crop.get(state.filters.crop_id);
  if (campaign == null || crop == null) throw fail('Campaña o cultivo no encontrado.', 404);
  const totals = { ...state.summary, ...aggregate(state.rows, state.costAccess) };
  if (state.costAccess) totals.per_ha_usd = ratio(totals.known_cost_usd, totals.surface_ha, 1n, 6);
  return {
    campaign: { id: state.filters.campaign_id, name: campaign }, crop: { id: state.filters.crop_id, name: crop },
    cost_access: state.costAccess, totals,
    // Only parent rows: their surface, production and cost already include subdivisions.
    lots: state.rows.map(row => ({
      key: row.key, lot: row.lot, surface_ha: row.surface_ha, harvested_area_ha: row.harvested_area_ha,
      production_kg: row.production_kg, yield_kg_ha: row.yield_kg_ha,
      production_percent: ratio(row.production_kg, totals.production_kg, 100n),
      ...(state.costAccess ? {
        known_cost_usd: row.costs.known_total_usd, per_ha_usd: row.costs.per_ha_usd,
        cost_percent: ratio(row.costs.known_total_usd, totals.known_cost_usd, 100n),
        cost_status: row.costs.status, is_minimum: row.costs.is_minimum,
      } : {}),
    })),
  };
}
module.exports = { summary, campaigns, byCrop };
