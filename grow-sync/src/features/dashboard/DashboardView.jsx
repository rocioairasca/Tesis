import { MY_TASKS_URL, myTaskUrl, TASK_GROUP_LABELS, taskAssignerName } from '../planning/myTasks.mjs';
import {userDisplayName} from '../../utils/userDisplay.mjs';
import { campaignFilterOptions } from '../../utils/campaigns.mjs';
import React from 'react';
import { Select } from 'antd';
import { useNavigate } from 'react-router-dom';
import { PageHeader, Metric, StatusBadge, CategoryTag, EntityLink, LoadingState, ErrorState, EmptyState } from '../../components/ui';
import DashboardChart from './DashboardChart';
import { formatActivity, formatPlanningPeriod, statusLabel, summarizePlanningLots } from '../planning/planningDisplay';
import { formatNumber, harvestUnits, numberValue } from './dashboardModel.mjs';
import { calendarDateKey } from '../../utils/calendarDate';
import { WeatherIcon, getWeatherPresentation, degToCompass } from './weatherPresentation';
import { AppIcons, activityIcons } from '../../components/AppIcons';
const { planning:CalendarOutlined, inventory:AppstoreOutlined, area:EnvironmentOutlined, harvest:DashboardOutlined, crop:HarvestOutlined, wind:WindIcon, drop:DropIcon, crop:CropIcon, person:PersonIcon, clock:ClockIcon, divisions:DivisionsIcon, arrow:ArrowIcon, expiring:ExpiringIcon } = AppIcons;
import './dashboard.css';
import StaticFieldOverview from './StaticFieldOverview';

function Section({ id, title, description, action, children, className = '' }) {
  return <section aria-labelledby={id} className={`gs-dashboard-section ${className}`}><div className="gs-dashboard-section-heading"><div><h2 id={id}>{title}</h2>{description && <p>{description}</p>}</div>{action}</div>{children}</section>;
}
function RequestState({ request, label, children }) {
  if (request.status === 'hidden') return null;
  if (request.status === 'loading') return <LoadingState label={`Cargando ${label}…`} rows={2} />;
  if (request.status === 'error') return <div><p className="gs-dashboard-note">No se pudo cargar {label}.</p><ErrorState error={request.error} message="Intentá nuevamente." onRetry={request.retry} /></div>;
  return children;
}
// "Go" link: text + arrow from the same icon family as the rest of the app.
const GoLink = ({ to, onClick, ariaLabel, children }) => <EntityLink to={to} onClick={onClick} ariaLabel={ariaLabel}>{children}<ArrowIcon size={14} /></EntityLink>;
const statusTone = state => (state === 'en_demora' ? 'danger' : state === 'en_progreso' ? 'info' : 'neutral');

// 1. Needs attention: only what the existing requests report; the whole block disappears when there is nothing to review.
function Attention({ access, delayed, inventory }) {
  const navigate = useNavigate();
  const counts = inventory.data || {};
  const stock = [
    ['empty', 'Productos sin stock', 'danger', AppstoreOutlined],
    ['low', 'Productos con stock bajo', 'warning', AppstoreOutlined],
    ['expired', 'Productos con vencimientos pasados', 'danger', ExpiringIcon],
    ['expiring', 'Productos próximos a vencer', 'warning', ExpiringIcon],
  ].filter(([key]) => counts[key] > 0).sort((a, b) => (a[2] === 'danger' ? 0 : 1) - (b[2] === 'danger' ? 0 : 1));
  const allLoaded = (!access.planning || delayed.status === 'success') && (!access.inventory || inventory.status === 'success');
  const clear = allLoaded && !(delayed.data > 0) && !stock.length && !counts.unknown;
  if (clear) return null;
  const item = (key, Icon, tone, count, label, cta, to) => <li key={key}>
    <button type="button" className="gs-attention-item" data-tone={tone} onClick={() => navigate(to)} aria-label={`${label}: ${count}. ${cta}`}>
      <span className="gs-attention-icon" aria-hidden="true"><Icon size={20} /></span>
      <span className="gs-attention-text"><strong>{formatNumber(count, 0)}</strong><span>{label}</span></span>
      <span className="gs-attention-cta" aria-hidden="true">{cta}<ArrowIcon size={14} /></span>
    </button></li>;
  return <section aria-labelledby="dashboard-attention" className="gs-dashboard-section gs-dashboard-attention">
    <h2 id="dashboard-attention">Requiere tu atención</h2>
    <ul className="gs-attention-items">
      {access.planning && <RequestState request={delayed} label="demoras">{delayed.data > 0 && item('delayed', CalendarOutlined, 'danger', delayed.data, 'Planificaciones en demora', 'Revisar', '/planificaciones')}</RequestState>}
      {access.inventory && <RequestState request={inventory} label="alertas de inventario">{stock.map(([key, label, tone, Icon]) => item(key, Icon, tone, counts[key], label, 'Ver inventario', '/inventario'))}</RequestState>}
    </ul>
    {access.inventory && counts.unknown > 0 && <p className="gs-dashboard-note">Hay productos sin saldo informado. <GoLink to="/inventario">Revisar inventario</GoLink></p>}
    {access.inventory && stock.length > 0 && <p className="gs-dashboard-note">Un producto puede tener más de una alerta. Los vencimientos consideran productos con stock.</p>}
  </section>;
}

// 2. Today's work: one task row for both lists (personal and team); the layout never invents assignments.
function TaskRow({ row, link, whenLabel }) {
  const state = row.status_effective || row.status, lots = summarizePlanningLots(row.lots || []);
  const ActivityIcon = activityIcons[row.activity_type] || AppIcons.more;
  const title = row.title?.trim() || formatActivity(row.activity_type);
  const where = lots.text === '—' ? 'Sin lote asignado' : lots.text;
  const context = [where, row.crop_name].filter(Boolean).join(' · ');
  const person = link ? (taskAssignerName(row) ? `Asignado por ${taskAssignerName(row)}` : null) : (row.responsible_name || 'Sin responsable asignado');
  const when = [whenLabel, formatPlanningPeriod(row)].filter(Boolean).join(' · ');
  return <li className="gs-task-row">
    <span className="gs-task-icon" data-activity={row.activity_type} aria-hidden="true"><ActivityIcon size={18} /></span>
    <div className="gs-task-main">
      <strong>{link ? <EntityLink to={link} ariaLabel={`Ver tarea: ${title} · ${lots.text}`}>{title}</EntityLink> : title}</strong>
      <span title={lots.tooltip}>{context}</span>
      {person && <span className="gs-task-person">{person}</span>}
      <span className="gs-task-when gs-task-when--inline">{when}</span>
    </div>
    <div className="gs-task-side"><span className="gs-task-when">{when}</span><StatusBadge tone={statusTone(state)}>{statusLabel(state)}</StatusBadge></div>
  </li>;
}
function MyTasks({ request }) {
  const { rows = [], total = 0 } = request.data || {};
  return <Section className="gs-dashboard-today-block" id="dashboard-my-tasks" title="Mis tareas" description={rows.length ? `${total} ${total === 1 ? 'abierta' : 'abiertas'} · en demora, hoy y próximos 7 días` : 'Trabajos que tenés asignados.'} action={<GoLink to={MY_TASKS_URL}>Ver todas mis tareas</GoLink>}>
    <RequestState request={request} label="tus tareas">
      {!rows.length ? <EmptyState title="No tenés tareas para hoy ni para los próximos 7 días." description="Podés consultar otras fechas en Ver todas mis tareas." /> : <>
        <ul className="gs-task-list gs-dashboard-my-tasks">{rows.map(row => <TaskRow key={row.id} row={row} link={myTaskUrl(row.id)} whenLabel={TASK_GROUP_LABELS[row.taskGroup]} />)}</ul>
        {total > rows.length && <p className="gs-dashboard-note">Se muestran {rows.length} de {total} tareas. Consultá el listado completo en Ver todas mis tareas.</p>}
      </>}
    </RequestState>
  </Section>;
}
function Work({ request }) {
  const rows = request.data || [];
  return <Section className="gs-dashboard-today-block" id="dashboard-work" title="Trabajo del equipo" description="Planificaciones abiertas de hoy y los próximos 7 días." action={<GoLink to="/planificaciones">Ver planificaciones</GoLink>}>
    <RequestState request={request} label="planificaciones">
      {!rows.length ? <EmptyState title="No hay trabajo programado en este período" description="Consultá Planificaciones para ver otras fechas y estados." /> : <>
        <ul className="gs-task-list gs-dashboard-work-list">{rows.slice(0, 6).map(row => <TaskRow key={row.id} row={row} whenLabel={row.isToday ? 'Hoy' : 'Próxima'} />)}</ul>
        {rows.length > 6 && <p className="gs-dashboard-note">Se muestran 6 de {formatNumber(rows.length, 0)} planificaciones. <EntityLink to="/planificaciones">Ver todas</EntityLink></p>}
      </>}
    </RequestState>
  </Section>;
}
export function Weather({ request, canViewRain }) {
  const data = request.data?.reading;
  const fallback = request.data?.fallback;
  const failure = request.data?.failure;
  const presentation = fallback && data?.weather_code == null
    ? { kind: 'temperature', label: 'Condición no informada' } : getWeatherPresentation(data);
  const observed = data?.observed_at || data?.updated_at || data?.date;
  const dateOnly = typeof observed === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(observed);
  const date = observed ? new Date(dateOnly ? observed + 'T12:00:00' : observed) : null;
  const timestamp = date && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('es-AR', {
    day: '2-digit', month: '2-digit', year: '2-digit',
  }).format(date) + (dateOnly ? '' : ' · ' + new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)) : null;
  const canRetry = request.status === 'error' || (request.status !== 'loading' && fallback && request.data?.retryable !== false);
  const wind = `${formatNumber(data?.wind_speed, 1)}${numberValue(data?.wind_speed) != null ? ' km/h' : ''} ${numberValue(data?.wind_direction) != null ? degToCompass(Number(data.wind_direction)) : ''}`.trim();
  return <section aria-labelledby="dashboard-weather" className="gs-dashboard-section gs-dashboard-weather gs-dashboard-band">
    <h2 id="dashboard-weather" className="gs-visually-hidden">Clima</h2>
    {request.status === 'loading' ? <LoadingState label="Consultando clima…" rows={1} /> : request.status === 'error' ? <div className="gs-dashboard-weather-state"><ErrorState message="No se pudo consultar el clima." />{canRetry && <EntityLink onClick={request.retry}>Reintentar</EntityLink>}</div>
    : !data ? <div className="gs-dashboard-weather-state"><EmptyState title="No hay un registro climático disponible" description={failure === 'permission_denied' ? 'Habilitá el permiso de ubicación para consultar el clima.' : undefined} />{canRetry && <EntityLink onClick={request.retry}>Reintentar</EntityLink>}</div>
    : <div className="gs-dashboard-weather-body">
      <div className="gs-dashboard-weather-summary">
        <div className="gs-dashboard-weather-reading">
          <div className="gs-dashboard-weather-current"><span className="gs-dashboard-weather-icon" aria-hidden="true"><WeatherIcon kind={presentation.kind} size={30} /></span><div><strong>{formatNumber(data.temperature, 1)} <small>°C</small></strong><span>{presentation.label}</span></div></div>
          <div className="gs-dashboard-weather-detail"><span><WindIcon size={16} /> Viento</span><strong>{wind}</strong></div>
          {numberValue(data.humidity) != null && <div className="gs-dashboard-weather-detail"><span><DropIcon size={16} /> Humedad</span><strong>{formatNumber(data.humidity, 0)} %</strong></div>}
          {fallback && <StatusBadge tone="warning">Último dato disponible · Desactualizado</StatusBadge>}
        </div>
      </div>
      <div className="gs-dashboard-weather-end">
        {timestamp && <p className="gs-dashboard-note gs-dashboard-weather-updated">Última lectura: {timestamp}</p>}
        <div className="gs-dashboard-weather-actions">
          {canViewRain && <GoLink to="/registro-lluvias">Registro de lluvias</GoLink>}
          {canRetry && <EntityLink onClick={request.retry}>Reintentar</EntityLink>}
        </div>
      </div>
    </div>}
  </section>;
}
function Production({ request, options, filters, onFiltersChange, canViewHarvest }) {
  const data = request.data;
  const summary = data?.summary;
  const hasArea = numberValue(summary?.total_area_ha) > 0;
  const unit = harvestUnits.find(item => item.value === filters.unit) || harvestUnits[0];
  const filter = (key, value) => onFiltersChange({ ...filters, [key]: value });
  return <Section id="dashboard-production" title="Producción y cosecha" description="Resultados de las cosechas registradas." action={canViewHarvest && <GoLink to="/harvest">Ver cosechas</GoLink>}>
    <div className="gs-dashboard-filters" role="group" aria-label="Filtros de producción">
      <label>Campaña<Select aria-label="Campaña de producción" placeholder="Todas las campañas" allowClear value={filters.campaign} disabled={options.status !== 'success'} onChange={value => filter('campaign', value)} options={campaignFilterOptions(options.data)} /></label>
      <label>Cultivo<Select aria-label="Cultivo de producción" placeholder="Todos los cultivos" allowClear value={filters.crop} disabled={options.status !== 'success'} onChange={value => filter('crop', value)} options={(options.data?.crops || []).map(value => ({ value, label: value }))} /></label>
      <label>Unidad<Select aria-label="Unidad de producción" value={filters.unit} onChange={value => filter('unit', value)} options={harvestUnits} /></label>
    </div>
    {options.status !== 'success' && <RequestState request={options} label="filtros de producción" />}
    <RequestState request={request} label="producción">
      {!summary || Number(summary.total_records) === 0 ? <EmptyState title="No hay cosechas para esta selección" description="Probá otra campaña o cultivo para consultar sus resultados." /> : <>
        <div className="gs-dashboard-metrics gs-dashboard-strip"><Metric compact label="Producción total" value={`${formatNumber(summary.total_production_kg)} ${unit.value}`} helper={`${formatNumber(summary.total_records, 0)} ${Number(summary.total_records) === 1 ? 'registro' : 'registros'} de cosecha`} /><Metric compact label="Superficie cosechada" value={`${formatNumber(hasArea ? summary.total_area_ha : null)} ha`} helper={hasArea ? "Superficie registrada en cosechas" : "Sin superficie informada"} /><Metric compact label="Rendimiento promedio" value={`${formatNumber(hasArea ? summary.avg_yield_kg_ha : null)} ${unit.yieldLabel}`} helper={hasArea ? "Ponderado por superficie cosechada" : "Requiere superficie cosechada"} /></div>
        <div className="gs-dashboard-charts"><DashboardChart kind="yield" rows={data.byCrop} unit={unit.value} yieldUnit={unit.yieldLabel} /><DashboardChart kind="campaign" rows={data.byCampaign} unit={unit.value} /></div>
      </>}
    </RequestState>
  </Section>;
}
export default function DashboardView({ user, today, access, delayed, myTasks = { status: 'loading' }, work, inventory, weather, field, fieldMap = { status: 'hidden' }, production, options, filters, onFiltersChange }) {
  const name = userDisplayName(user).split(/\s+/)[0];
  const dateKey = calendarDateKey(today);
  const dateLabel = dateKey ? new Intl.DateTimeFormat('es-AR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${dateKey}T12:00:00Z`)) : '';
  return <div className="gs-dashboard"><PageHeader title={name ? `¡Hola, ${name}!` : '¡Hola!'} description={dateLabel} />
    {/* Hierarchy: 1) what needs action, 2) today's work, 3) weather band, 4) the field, 5) production. */}
    {(access.planning || access.inventory) && <Attention access={access} delayed={delayed} inventory={inventory} />}
    {(access.planning || access.teamWork) && <div className="gs-dashboard-row gs-dashboard-today">
      {access.planning && <MyTasks request={myTasks} />}
      {access.teamWork && <Work request={work} />}
    </div>}
    <Weather request={weather} canViewRain={access.rain} />
    {access.field && <Section id="dashboard-field" title="Resumen del campo" action={<GoLink to="/lotes">Ver lotes</GoLink>}>
      <div className="gs-dashboard-field-layout">
        <RequestState request={field} label="resumen del campo">{field.data?.lots === 0 ? <EmptyState title="Todavía no hay lotes activos" /> : <div className="gs-dashboard-field-kpis"><Metric compact icon={<EnvironmentOutlined size={20} />} label="Lotes activos" value={formatNumber(field.data?.lots, 0)} />{fieldMap.status === 'success' && <><Metric compact icon={<EnvironmentOutlined size={20} />} label="Superficie total" value={fieldMap.data.area == null ? '—' : `${formatNumber(fieldMap.data.area)} ha`} helper={fieldMap.data.area == null ? 'Superficie incompleta' : undefined} /><Metric compact icon={<DivisionsIcon size={20} />} label="Divisiones vigentes" value={formatNumber(fieldMap.data.divisions, 0)} /></>}</div>}</RequestState>
        <RequestState request={fieldMap} label="vista del establecimiento">{fieldMap.status === 'success' && <div className="gs-dashboard-field-map"><StaticFieldOverview geometries={fieldMap.data?.geometries || []} />{fieldMap.data?.missing > 0 && <p className="gs-dashboard-note">{formatNumber(fieldMap.data.missing, 0)} {fieldMap.data.missing === 1 ? 'lote sin geometría utilizable no se muestra' : 'lotes sin geometría utilizable no se muestran'} en la vista.</p>}</div>}</RequestState>
      </div>
    </Section>}
    {access.production && <Production request={production} options={options} filters={filters} onFiltersChange={onFiltersChange} canViewHarvest={access.harvest} />}
  </div>;
}
