import React, { useEffect, useState } from 'react';
import { Alert, Button, Select, Table } from 'antd';
import { useNavigate } from 'react-router-dom';
import { Metric, EmptyState, ErrorState, LoadingState } from '../../components/ui';
import { getEconomyByCrop } from '../../services/economyService';
import HarvestResultDetail from '../harvest/HarvestResultDetail.jsx';
import { formatArea, formatProductionUnit, formatYield, formatUsd, unclassifiedNote } from '../harvest/harvestResults.mjs';

const percent = value => value == null ? '—' : `${Number(value).toLocaleString('es-AR', { maximumFractionDigits: 2 })} %`;
export default function EconomyByCrop({ campaignId, crops, onChanged }) {
  const navigate = useNavigate();
  const [crop, setCrop] = useState(crops[0]?.crop_id);
  const [data, setData] = useState(null), [error, setError] = useState(null), [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0), [selected, setSelected] = useState(null);
  useEffect(() => {
    if (!crop) return undefined;
    let cancelled = false;
    setData(null); setError(null); setLoading(true);
    getEconomyByCrop(campaignId, crop).then(result => { if (!cancelled) setData(result); })
      .catch(reason => { if (!cancelled) setError(reason); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [campaignId, crop, revision]);
  const changeCrop = value => { setCrop(value); setData(null); setSelected(null); };
  const columns = [
    { title: 'Lote', dataIndex: ['lot', 'name'], key: 'lot' },
    { title: 'Superficie', dataIndex: 'surface_ha', key: 'surface', render: formatArea },
    { title: 'Cosechada', dataIndex: 'harvested_area_ha', key: 'area', render: formatArea },
    { title: 'Producción', dataIndex: 'production_kg', key: 'production', render: value => formatProductionUnit(value, 'kg') },
    { title: 'Rendimiento', dataIndex: 'yield_kg_ha', key: 'yield', render: value => formatYield(value) },
    { title: '% producción del cultivo', dataIndex: 'production_percent', key: 'production_percent', render: percent },
    ...(data?.cost_access ? [
      { title: 'Costo conocido', key: 'cost', render: (_, row) => <>{formatUsd(row.known_cost_usd)}{row.is_minimum && <small> · Mínimo</small>}</> },
      { title: 'USD/ha', dataIndex: 'per_ha_usd', key: 'per_ha', render: formatUsd },
      { title: '% costo conocido del cultivo', dataIndex: 'cost_percent', key: 'cost_percent', render: percent },
    ] : []),
    { title: 'Detalle', key: 'detail', render: (_, row) => <Button type="link" aria-label={`Ver detalle de ${row.lot.name}`} onClick={() => setSelected({ campaign_id: data.campaign.id, crop_id: data.crop.id, lot_id: row.lot.id })}>Ver detalle</Button> },
  ];
  const totals = data?.totals, note = unclassifiedNote(totals);
  return <>
    <label>Cultivo <Select aria-label="Cultivo" style={{ minWidth: 220, maxWidth: '100%' }} value={crop} onChange={changeCrop}
      options={crops.map(row => ({ value: row.crop_id, label: row.crop.name || 'Sin nombre' }))} /></label>
    {!crop ? <EmptyState title="No hay cultivos con resultados en esta campaña" />
      : error ? <ErrorState error={error} onRetry={() => setRevision(value => value + 1)} />
      : loading || !data ? <LoadingState label="Cargando resultados del cultivo…" rows={4} /> : <>
        <h2>{data.crop.name} · {data.campaign.name}</h2>
        <div className="gs-harvest-summary">
          <Metric compact label="Superficie" value={formatArea(totals.surface_ha)} />
          <Metric compact label="Superficie cosechada" value={formatArea(totals.harvested_area_ha)} />
          <Metric compact label="Producción" value={formatProductionUnit(totals.production_kg, 'kg')} />
          <Metric compact label="Rendimiento" value={formatYield(totals.yield_kg_ha)} />
          <Metric compact label="Lotes contribuyentes" value={totals.lots} />
          {data.cost_access && <>
            <Metric compact label="Costo conocido" value={formatUsd(totals.known_cost_usd)} helper={totals.incomplete_results ? 'Costos incompletos' : undefined} />
            <Metric compact label="USD/ha" value={formatUsd(totals.per_ha_usd)} helper="Sobre la superficie total del cultivo" />
          </>}
        </div>
        {note && <Alert type="warning" showIcon message={note} />}
        {totals.prorated_records > 0 && <p>Incluye producción prorrateada por superficie.</p>}
        <div className={`gs-harvest-results-layout ${selected ? 'gs-harvest-results-layout--panel' : ''}`}>
          <div className="gs-harvest-table"><Table rowKey="key" columns={columns} dataSource={data.lots} pagination={false} scroll={{ x: 1000 }} locale={{ emptyText: 'No hay lotes contribuyentes' }} /></div>
          {selected && <HarvestResultDetail params={selected} unit="kg" onClose={() => setSelected(null)}
            onViewRecords={records => navigate('/harvest', { state: { records } })}
            onRegisterExpense={expense => navigate('/harvest', { state: { expense } })}
            onChanged={() => { setRevision(value => value + 1); onChanged?.(); }} />}
        </div>
        {data.cost_access && <p className="gs-ui-helper">Los costos conocidos pueden ser mínimos: pueden existir gastos aún no imputados. Los porcentajes se calculan sobre el total del cultivo seleccionado.</p>}
      </>}
  </>;
}
