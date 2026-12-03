import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Input, Select, Table, Tabs } from 'antd';
import { useNavigate } from 'react-router-dom';
import { PageHeader, Metric, EmptyState, ErrorState, LoadingState } from '../../components/ui';
import { getEconomyCampaigns, getEconomySummary } from '../../services/economyService';
import { campaignOptions } from '../../utils/campaigns.mjs';
import HarvestResults from '../harvest/HarvestResults.jsx';
import EconomyByCrop from './EconomyByCrop.jsx';
import { formatArea, formatProductionUnit, formatYield, formatUsd, unclassifiedNote, YIELD_UNIT_OPTIONS } from '../harvest/harvestResults.mjs';
import '../harvest/harvest.css';

export default function Economy() {
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState([]), [campaign, setCampaign] = useState();
  const [tab, setTab] = useState('summary'), [data, setData] = useState(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(null), [retry, setRetry] = useState(0);
  const [page, setPage] = useState(1), [expanded, setExpanded] = useState([]), [selected, setSelected] = useState(null);
  const [unit, setUnit] = useState('kg');
  const [lotCrop, setLotCrop] = useState(undefined);
  const [lotSearch, setLotSearch] = useState('');

  const filters = useMemo(() => ({ campaign, crop: lotCrop, search: lotSearch }), [campaign, lotCrop, lotSearch]);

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

  const changeCampaign = value => {
    setCampaign(value); setData(null); setPage(1); setExpanded([]);
    setSelected(null); setLotCrop(undefined); setLotSearch('');
  };
  const changeTab = newTab => { setTab(newTab); setLotCrop(undefined); setLotSearch(''); setPage(1); setExpanded([]); setSelected(null); };

  const cropOptions = useMemo(
    () => data?.by_crop?.map(r => ({ value: r.crop_id, label: r.crop.name || 'Sin nombre' })) || [],
    [data]
  );

  const columns = [
    { title: 'Cultivo', dataIndex: ['crop', 'name'], key: 'crop' },
    { title: 'Producción', key: 'production', align: 'right', render: (_, row) => formatProductionUnit(row.production_kg, unit) },
    { title: 'Rendimiento', key: 'yield', align: 'right', render: (_, row) => formatYield(row.yield_kg_ha, unit) },
    { title: 'Lotes', dataIndex: 'lots', key: 'lots', align: 'right', responsive: ['sm'] },
    { title: 'Superficie', key: 'surface', align: 'right', responsive: ['md'], render: (_, row) => formatArea(row.surface_ha) },
    { title: 'Cosechada', key: 'area', align: 'right', responsive: ['md'], render: (_, row) => formatArea(row.harvested_area_ha) },
    ...(data?.cost_access ? [{
      title: 'Gastos (USD)', key: 'costs', align: 'right',
      render: (_, row) => <>{formatUsd(row.known_cost_usd)}{row.incomplete_results > 0 && <small> · Incompleto</small>}</>,
    }] : []),
  ];

  const totals = data?.totals;
  const note = unclassifiedNote(totals);

  return (
    <div className="gs-harvest">
      <PageHeader title="Economía" />
      <div className="gs-harvest-toolbar">
        <div className="gs-harvest-viewbar">
          <Tabs activeKey={tab} onChange={changeTab} items={[
            { key: 'summary', label: 'Resumen' },
            { key: 'lots', label: 'Por lote' },
            { key: 'crops', label: 'Por cultivo' },
          ]} />
          <div className="gs-harvest-viewtools gs-harvest-econ-primary">
            <div className="gs-harvest-field">
              <span aria-hidden="true">Campaña</span>
              <Select className="gs-harvest-campaign" aria-label="Campaña"
                options={campaigns} value={campaign} onChange={changeCampaign} />
            </div>
            <div className="gs-harvest-field">
              <span aria-hidden="true">Unidad</span>
              <Select className="gs-harvest-econ-unit" aria-label="Unidad de producción"
                options={YIELD_UNIT_OPTIONS} value={unit} onChange={setUnit} />
            </div>
          </div>
        </div>
        {tab === 'lots' && campaign && (
          <div className="gs-harvest-viewtools gs-harvest-econ-filters">
            <div className="gs-harvest-field">
              <span aria-hidden="true">Cultivo</span>
              <Select allowClear placeholder="Todos" aria-label="Filtrar por cultivo"
                value={lotCrop}
                onChange={v => { setLotCrop(v); setPage(1); setExpanded([]); setSelected(null); }}
                options={cropOptions} />
            </div>
            <div className="gs-harvest-field">
              <span aria-hidden="true">Buscar</span>
              <Input allowClear placeholder="Nombre del lote…" value={lotSearch}
                onChange={e => { setLotSearch(e.target.value); setPage(1); }} />
            </div>
          </div>
        )}
      </div>

      {tab === 'lots'
        ? <HarvestResults key={campaign} filters={filters} page={page} onPage={setPage}
            expanded={expanded} onExpanded={setExpanded} unit={unit}
            selected={selected} onSelect={setSelected}
            onViewRecords={records => navigate('/harvest', { state: { records } })}
            onRegisterExpense={expense => navigate('/harvest', { state: { expense } })} />
        : error
          ? <ErrorState error={error} onRetry={() => setRetry(value => value + 1)} />
          : loading
            ? <LoadingState label="Cargando economía…" rows={4} />
            : !data
              ? <EmptyState title="Seleccioná una campaña" />
              : tab === 'crops'
                ? <EconomyByCrop key={campaign} campaignId={campaign} crops={data.by_crop}
                    unit={unit} onChanged={() => setRetry(value => value + 1)} />
                : <>
                    <div className="gs-harvest-summary gs-harvest-summary--4">
                      <Metric compact label="Producción total" value={formatProductionUnit(totals.production_kg, unit)} />
                      <Metric compact label="Rendimiento" value={formatYield(totals.yield_kg_ha, unit)} />
                      <Metric compact label="Superficie cosechada" value={formatArea(totals.harvested_area_ha)} />
                      <Metric compact label="Lotes" value={totals.lots} />
                      {data.cost_access && (
                        <Metric compact label="Gastos registrados" value={formatUsd(totals.known_cost_usd)}
                          helper={totals.incomplete_results ? 'Algunos costos incompletos' : 'Puede haber gastos aún no imputados'} />
                      )}
                    </div>
                    {note && <Alert type="warning" showIcon message={note} />}
                    {totals.prorated_records > 0 && <p className="gs-harvest-note">Incluye producción prorrateada por superficie.</p>}
                    <div className="gs-harvest-econ-table">
                      <Table rowKey="crop_id" columns={columns} dataSource={data.by_crop} pagination={false}
                        locale={{ emptyText: 'No hay resultados para esta campaña' }} />
                    </div>
                  </>
      }
    </div>
  );
}
