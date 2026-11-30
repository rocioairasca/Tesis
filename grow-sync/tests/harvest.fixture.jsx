// Synthetic data and a local Axios adapter only. No live API, production data or credentials.
import '@ant-design/v5-patch-for-react-19';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { ConfigProvider } from 'antd';
import Harvest from '../src/features/harvest/Harvest';
import AppLayout from '../src/layout/Layout';
import BottomNavigation from '../src/components/NavbarBottom';
import { NotificationsProvider } from '../src/context/NotificationsContext';
import useIsMobile from '../src/hooks/useIsMobile';
import '../src/layout/shell.css';
import api from '../src/services/apiClient';
import { appTheme } from '../src/theme/theme';
import { cssVariables } from '../src/theme/tokens';
import '../src/index.css';
import '../src/App.css';

const flags = new URLSearchParams(location.search);
const user = { id: 'u1', email: 'synthetic@example.invalid', full_name: 'Valeria Suárez', company_name: 'Establecimiento de prueba', role: 2, company_id: 'synthetic-company',
  custom_permissions: ['harvest.view', 'harvest.create', 'harvest.edit', ...(flags.has('edit') ? ['planning.view', 'inventory.view', 'planning.edit', 'inventory.edit'] : [])] };
localStorage.setItem('user', JSON.stringify(user));
Object.entries(cssVariables).forEach(([key, value]) => document.documentElement.style.setProperty(key, value));

const campaign = { campaign_id: 'cmp-1', campaign: 'Gruesa 2026/27', campaign_name: 'Gruesa 2026/27', campaign_start_date: '2026-10-01', campaign_end_date: '2027-05-31' };
const older = { campaign_id: 'cmp-0', campaign: 'Gruesa 2025/26', campaign_name: 'Gruesa 2025/26', campaign_start_date: '2025-10-01', campaign_end_date: '2026-05-31' };
const lots = [
  { id: 'lot-1', name: 'T4', active_layout: { sub_lots: [{ id: 'sub-1', name: 'Norte' }, { id: 'sub-2', name: 'Sur' }] } },
  { id: 'lot-2', name: 'T5', active_layout: { sub_lots: [] } },
];
// 12 individual records (two table pages of 10) for the first lot; yields differ so averages would be visible.
const records = Array.from({ length: 12 }, (_, index) => ({
  id: `rec-${index + 1}`, company_id: 'synthetic-company', lot_id: 'lot-1', sub_lot_id: index % 2 ? 'sub-2' : 'sub-1', lot_name: 'T4', sub_lot_name: index % 2 ? 'Sur' : 'Norte',
  crop_id: 'crop-1', crop_name: 'Soja', crop: 'soja', ...campaign, campaign: '2026-2027', harvest_date: `2027-04-${String(index + 1).padStart(2, '0')}`,
  production_kg: '1000.00', harvested_area_ha: '10.00', yield_kg_ha: '100.00', enabled: true, created_by: 'u1',
  registered_retroactively: false, registration_timezone: 'America/Argentina/Buenos_Aires',
}));
const results = Array.from({ length: 30 }, (_, index) => {
  const n = String(index + 1).padStart(2, '0');
  const row = { key: `lot-${n}|cmp-1|crop-1`, level: 'lot', lot: { id: `lot-${n}`, name: `Lote ${n}` }, sub_lot: null, campaign: { id: 'cmp-1', name: 'Gruesa 2026/27' },
    crop: { id: 'crop-1', name: 'Soja' }, surface_ha: '68.30', surface_source: 'cycles', production_kg: '610000.00', harvested_area_ha: '68.30', yield_kg_ha: '8931.19',
    records_count: 4, harvest_status: 'in_progress', production_basis: { prorated_records: 0, method: null }, children: [] };
  if (index === 0) {
    row.lot = { id: 'lot-1', name: 'T4' }; row.key = 'lot-1|cmp-1|crop-1';
    row.children = [{ ...row, key: 'lot-1|sub-1|cmp-1|crop-1', level: 'sub_lot', sub_lot: { id: 'sub-1', name: 'Norte' }, production_kg: '300000.00', harvested_area_ha: '30.00', yield_kg_ha: '10000.00', records_count: 2, children: [], production_basis: { prorated_records: 1, method: 'area_proportional' } },
      { ...row, key: 'lot-1|sub-2|cmp-1|crop-1', level: 'sub_lot', sub_lot: { id: 'sub-2', name: 'Sur' }, production_kg: null, harvested_area_ha: null, yield_kg_ha: null, records_count: 0, harvest_status: 'not_started', children: [], production_basis: { prorated_records: 0, method: null } }];
    row.production_basis = { prorated_records: 1, method: 'area_proportional' };
  }
  return row;
});
// FIN-01B: economic data only when the server grants it (?costs). Row 0 is T4 (+ sublots), row 1 has nothing known, row 2 a confirmed zero.
const costAccess = flags.has('costs');
// FIN-01C (?edit): Lote 04 is declared complete, Lote 05 is partial and ready to declare. Declarations are kept in memory.
const editFlag = flags.has('edit');
const declared = new Set(editFlag ? ['lot-04'] : []);
const view = { complete: { status: 'complete', known_total_usd: '1400.000000', products_usd: null, labor_usd: null, other_usd: '1400.000000', pending_lines: 0, pending_entries: 0, per_ha_usd: '20.497802', per_tn_usd: '14.000000', is_minimum: false, is_provisional: true },
  ready: { status: 'partial', known_total_usd: '2000.000000', products_usd: null, labor_usd: null, other_usd: '2000.000000', pending_lines: 0, pending_entries: 0, per_ha_usd: '29.282577', per_tn_usd: '20.000000', is_minimum: true, is_provisional: true } };
const costOf = (index, child) => {
  if (!costAccess) return null;
  if (editFlag && !child && index === 3) return declared.has('lot-04') ? view.complete : { ...view.ready, known_total_usd: '1400.000000', other_usd: '1400.000000' };
  if (editFlag && !child && index === 5) return view.ready;                  // Lote 06: declared before, evidence changed since
  if (editFlag && !child && index === 4) return declared.has('lot-05') ? { ...view.ready, status: 'complete', is_minimum: false } : view.ready;
  if (index === 1) return { status: 'pending', known_total_usd: null, products_usd: null, labor_usd: null, pending_lines: 2, per_ha_usd: null, per_tn_usd: null, is_minimum: false, is_provisional: false };
  if (index === 2) return { status: 'partial', known_total_usd: '0.000000', products_usd: '0.000000', labor_usd: null, pending_lines: 0, per_ha_usd: '0.000000', per_tn_usd: '0.000000', is_minimum: true, is_provisional: true };
  if (child) return { status: 'partial', known_total_usd: '100.500000', products_usd: '100.500000', labor_usd: null, pending_lines: 0, per_ha_usd: '3.350000', per_tn_usd: '0.335000', is_minimum: true, is_provisional: true };
  return { status: 'partial', known_total_usd: '5420.000000', products_usd: '3980.000000', labor_usd: '1440.000000', pending_lines: 1, per_ha_usd: '99.449541', per_tn_usd: '12.431193', is_minimum: true, is_provisional: true };
};
const refreshCosts = () => results.forEach((row, index) => { row.costs = costOf(index); row.children.forEach(child => { child.costs = costOf(index, true); }); });
refreshCosts();
const flatResults = () => results.flatMap(row => [row, ...row.children]);
const costDetail = () => ({ source: 'planning_economic_snapshots', note: 'Estos costos corresponden a ejecuciones registradas en GrowSync. Pueden existir otros gastos aún no imputados.',
  plannings: [{ planning_id: 'p-2', planning_enabled: false, revision: 1, activity: 'Fumigación', effective_date: '2027-02-01', sub_lot: null, allocation_weight: '1.000000000000', products_usd: '60.000000', labor_usd: null, known_usd: '60.000000', pending_lines: 1,
    lines: [{ kind: 'product', name: 'Glifosato', quantity: '10', unit: 'L', amount_usd: '60.000000', pending: false }, { kind: 'product', name: 'Coadyuvante', quantity: '2', unit: 'L', amount_usd: null, pending: true }] }] });
const expenses = [{ entry_id: 'e-1', category: 'freight', description: 'Flete a puerto', expense_date: '2027-03-01', amount_usd: '1400.000000', pending: false, method: 'area_proportional', reference: 'Remito 123', sub_lot: null },
  { entry_id: 'e-2', category: 'drying', description: 'Secado ARS', expense_date: '2027-03-02', amount_usd: null, pending: true, method: 'manual_percent', reference: null, sub_lot: null }];
const completenessOf = row => {
  const lot = row.lot.id, isDone = declared.has(lot);
  const parts = lot === 'lot-04' || lot === 'lot-05' ? [{ sub_lot: null, state: isDone ? 'complete' : 'open', declared: isDone, valid: isDone, evidence_changed: false, declared_by: isDone ? 'Ana Pérez' : null, declared_at: isDone ? '2027-03-05T12:00:00Z' : null, auto_invalidated: false }] : [];
  if (lot === 'lot-06') return { status: 'partial', parts: [{ sub_lot: null, state: 'open', declared: true, valid: false, evidence_changed: true, declared_by: 'Ana Pérez', declared_at: '2027-03-05T12:00:00Z', auto_invalidated: false }], blockers: [], can_declare: editFlag, can_reopen: false, include_children: false };
  const blockers = lot === 'lot-04' || lot === 'lot-05' ? [] : lot === 'lot-02' ? ['no_known_cost'] : ['pending_lines', 'pending_entries'];
  const status = isDone ? 'complete' : (lot === 'lot-02' ? 'pending' : 'partial');
  return { status, parts, blockers, can_declare: editFlag && !isDone && !blockers.length, can_reopen: editFlag && isDone, include_children: row.children.length > 0 };
};
window.__requests = []; window.__posts = [];
api.defaults.adapter = async config => {
  const params = config.params || {};
  window.__requests.push({ method: config.method, path: config.url, params: structuredClone(params) });
  const ok = data => ({ data: structuredClone(data), status: 200, statusText: 'OK', headers: {}, config });
  const url = config.url;
  if (config.method === 'post') window.__posts.push({ path: url, key: config.headers?.get?.('Idempotency-Key') ?? config.headers?.['Idempotency-Key'], body: config.data ? JSON.parse(config.data) : null });
  if (url === '/campaigns') return ok([{ id: 'cmp-1', name: 'Gruesa 2026/27' }, { id: 'cmp-0', name: 'Gruesa 2025/26' }]);
  if (url === '/cost-entries' && config.method === 'post') return { data: { data: { id: 'new' }, replayed: false }, status: 201, statusText: 'Created', headers: {}, config };
  if (url === '/harvest-records/results/completeness' && config.method === 'post') {
    const body = JSON.parse(config.data), lotId = results.find(r => r.lot.id && r.lot.id === body.lot_id)?.lot.id;
    if (window.__failNext) { window.__failNext = false; const error = new Error('conflict'); error.response = { status: 409, data: { message: 'Hay gastos pendientes.' } }; throw error; }
    if (body.action === 'complete') declared.add(lotId); else declared.delete(lotId);
    refreshCosts();
    return { data: { data: [], replayed: false }, status: 201, statusText: 'Created', headers: {}, config };
  }
  if (url === '/lots') return ok({ data: lots });
  if (url === '/crops') return ok([{ id: 'crop-1', name: 'Soja' }, { id: 'crop-2', name: 'Maíz' }]);
  if (url === '/lots/productive-states') return ok([]);
  if (url === '/harvest-records/stats/filters') return ok({ campaigns: ['Gruesa 2026/27', 'Gruesa 2025/26'], campaign_details: [campaign, older], crops: ['Soja', 'Maíz'] });
  if (url === '/harvest-records/stats/summary') return ok({ total_records: 12, total_production_kg: 12000, total_area_ha: 120, avg_yield_kg_ha: 100 });
  if (url === '/harvest-records/stats/by-crop') return ok([{ crop: 'Soja', production_kg: 12000, area_ha: 120, yield_kg_ha: 100 }]);
  if (url === '/harvest-records/stats/by-campaign') return ok([{ campaign_id: 'cmp-1', campaign_name: 'Gruesa 2026/27', production_kg: 12000, area_ha: 120, yield_kg_ha: 100 }]);
  if (url === '/harvest-records/results/detail') {
    const row = flatResults().find(r => r.lot.id === params.lot_id && r.campaign.id === params.campaign_id && r.crop.id === params.crop_id && (r.sub_lot?.id || undefined) === params.sub_lot_id && (params.sub_lot_id ? r.level === 'sub_lot' : r.level === 'lot'));
    if (!row) { const error = new Error('not found'); error.response = { status: 404, data: { message: 'Resultado no encontrado.' } }; throw error; }
    return ok({ ...row, cost_access: costAccess, ...(costAccess && editFlag ? { economic_edit: true, completeness: completenessOf(row) } : {}),
      ...(costAccess ? { cost_detail: { ...costDetail(), ...(editFlag ? { other_expenses: row.lot.id === 'lot-04' || row.lot.id === 'lot-1' ? [{ category: 'freight', known_usd: '1400.000000', pending: 0, entries: [expenses[0]] }, { category: 'drying', known_usd: null, pending: 1, entries: [expenses[1]] }] : [] } : {}) } } : {}), records_query: { campaign_id: row.campaign.id, crop_id: row.crop.id, lot_id: row.lot.id } });
  }
  if (url === '/harvest-records/results') {
    const page = Number(params.page || 1), size = Number(params.pageSize || 25);
    const rows = flags.has('empty') ? [] : results;
    return ok({ summary: { cost_access: costAccess, ...(costAccess ? { known_cost_usd: '91795.000000', incomplete_lots: rows.length, lots_without_known_cost: 1 } : {}), lots: rows.length, results: rows.length, results_with_harvest: rows.length, harvested_area_ha: '2049.00', production_kg: '18300000.00', records: 120, prorated_records: 1,
      unclassified: { records: flags.has('unclassified') ? 2 : 0, production_kg: '0.00', harvested_area_ha: '0.00', reasons: {}, record_ids: [] } },
      data: rows.slice((page - 1) * size, page * size), pagination: { total: rows.length, page, pageSize: size, totalPages: Math.ceil(rows.length / size) } });
  }
  if (url === '/harvest-records') {
    let rows = records;
    if (params.sub_lot_id) rows = rows.filter(r => r.sub_lot_id === params.sub_lot_id);
    return ok({ data: rows, pagination: { total: rows.length, page: 1, pageSize: 100, totalPages: 1 } });
  }
  throw new Error('Unexpected request: ' + config.method + ' ' + url);
};
// ?shell renders the screen inside the real application shell (sidebar, header, mobile bottom navigation) for visual review.
const Bottom = () => (useIsMobile() ? <BottomNavigation /> : null);
const screen = flags.has('shell') ? <NotificationsProvider><AppLayout><Harvest /></AppLayout><Bottom /></NotificationsProvider> : <Harvest />;
createRoot(document.getElementById('root')).render(<ConfigProvider theme={appTheme}><MemoryRouter initialEntries={['/harvest']}>{screen}</MemoryRouter></ConfigProvider>);
