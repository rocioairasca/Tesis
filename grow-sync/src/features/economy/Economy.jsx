import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Select, Table, Tabs } from 'antd';
import { useNavigate } from 'react-router-dom';
import { PageHeader, Metric, EmptyState, ErrorState, LoadingState } from '../../components/ui';
import { getEconomyCampaigns, getEconomySummary } from '../../services/economyService';
import { campaignOptions } from '../../utils/campaigns.mjs';
import HarvestResults from '../harvest/HarvestResults.jsx';
import { formatArea, formatProductionUnit, formatYield, formatUsd, unclassifiedNote } from '../harvest/harvestResults.mjs';
import '../harvest/harvest.css';

export default function Economy() {
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState([]), [campaign, setCampaign] = useState();
  const [tab, setTab] = useState('summary'), [data, setData] = useState(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(null), [retry, setRetry] = useState(0);
  const [page, setPage] = useState(1), [expanded, setExpanded] = useState([]), [selected, setSelected] = useState(null);
  const filters = useMemo(() => ({ campaign }), [campaign]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError(null);
    getEconomyCampaigns().then(result => {
      if (cancelled) return;
      const options = campaignOptions(result);
      setCampaigns(options); setCampaign(value => value || options[0]?.value);
    }).catch(reason => { if (!cancelled) setError(reason); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [retry]);
  useEffect(() => {
    if (!campaign) return undefined;
    let cancelled = false;
    setData(null); setError(null); setLoading(true);
    getEconomySummary(campaign).then(result => { if (!cancelled) setData(result); })
      .catch(reason => { if (!cancelled) setError(reason); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [campaign, retry]);
  const changeCampaign = value => { setCampaign(value); setData(null); setPage(1); setExpanded([]); setSelected(null); };
  const columns = [
    { title: 'Cultivo', dataIndex: ['crop', 'name'], key: 'crop' },
    { title: 'Lotes', dataIndex: 'lots', key: 'lots' },
    { title: 'Superficie', dataIndex: 'surface_ha', key: 'surface', render: formatArea },
    { title: 'Cosechada', dataIndex: 'harvested_area_ha', key: 'area', render: formatArea },
    { title: 'Producción', dataIndex: 'production_kg', key: 'production', render: value => formatProductionUnit(value, 'kg') },
    { title: 'Rendimiento', dataIndex: 'yield_kg_ha', key: 'yield', render: value => formatYield(value) },
    ...(data?.cost_access ? [{ title: 'Gastos registrados', key: 'costs', render: (_, row) => <>{formatUsd(row.known_cost_usd)}{row.incomplete_results > 0 && <small> · Costos incompletos</small>}</> }] : []),
  ];
  const totals = data?.totals, note = unclassifiedNote(totals);
  return <div className="gs-harvest-page">
    <PageHeader title="Economía" />
    <label>Campaña <Select aria-label="Campaña" style={{ minWidth: 240, maxWidth: '100%' }} options={campaigns} value={campaign} onChange={changeCampaign} /></label>
    <Tabs activeKey={tab} onChange={setTab} items={[{ key: 'summary', label: 'Resumen' }, { key: 'lots', label: 'Por lote' }, { key: 'crops', label: 'Por cultivo' }]} />
    {tab === 'lots' ? <HarvestResults key={campaign} filters={filters} page={page} onPage={setPage} expanded={expanded} onExpanded={setExpanded}
      unit="kg" selected={selected} onSelect={setSelected} onViewRecords={records => navigate('/harvest', { state: { records } })} onRegisterExpense={expense => navigate('/harvest', { state: { expense } })} />
      : error ? <ErrorState error={error} onRetry={() => setRetry(value => value + 1)} />
      : loading ? <LoadingState label="Cargando economía…" rows={4} />
      : !data ? <EmptyState title="Seleccioná una campaña" /> : <>
        {tab === 'summary' && <>
          <h2>{data.campaign.name}</h2>
          <div className="gs-harvest-summary">
            <Metric compact label="Producción total" value={formatProductionUnit(totals.production_kg, 'kg')} />
            <Metric compact label="Superficie cosechada" value={formatArea(totals.harvested_area_ha)} />
            <Metric compact label="Rendimiento" value={formatYield(totals.yield_kg_ha)} />
            <Metric compact label="Lotes" value={totals.lots} />
            {data.cost_access && <Metric compact label="Gastos registrados" value={formatUsd(totals.known_cost_usd)} helper={totals.incomplete_results ? 'Costos incompletos' : undefined} />}
          </div>
        </>}
        {note && <Alert type="warning" showIcon message={note} />}
        {totals.prorated_records > 0 && <p>Incluye producción prorrateada por superficie.</p>}
        <Table rowKey="crop_id" columns={columns} dataSource={data.by_crop} pagination={false} scroll={{ x: 800 }} locale={{ emptyText: 'No hay resultados para esta campaña' }} />
        {data.cost_access && <p className="gs-ui-helper">Gastos registrados en GrowSync. Pueden existir gastos aún no imputados.</p>}
      </>}
    <Button type="link" onClick={() => navigate('/harvest')}>Ver cosechas</Button>
  </div>;
}
