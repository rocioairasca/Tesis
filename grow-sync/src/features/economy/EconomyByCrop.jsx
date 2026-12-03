import React, { useEffect, useState } from 'react';
import { Alert, Button, Select, Table } from 'antd';
import { useNavigate } from 'react-router-dom';
import { Metric, EmptyState, ErrorState, LoadingState } from '../../components/ui';
import { getEconomyByCrop } from '../../services/economyService';
import HarvestResultDetail from '../harvest/HarvestResultDetail.jsx';
import { formatArea, formatProductionUnit, formatYield, formatUsd, unclassifiedNote } from '../harvest/harvestResults.mjs';

const percent = value => value == null ? '—' : `${Number(value).toLocaleString('es-AR', { maximumFractionDigits: 2 })} %`;

export default function EconomyByCrop({ campaignId, crops, unit = 'kg', onChanged }) {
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
    { title: 'Producción', key: 'production', align: 'right', render: (_, row) => formatProductionUnit(row.production_kg, unit) },
    { title: 'Rendimiento', key: 'yield', align: 'right', render: (_, row) => formatYield(row.yield_kg_ha, unit) },
    { title: 'Superficie', dataIndex: 'surface_ha', key: 'surface', align: 'right', responsive: ['sm'], render: formatArea },
    { title: 'Cosechada', dataIndex: 'harvested_area_ha', key: 'area', align: 'right', responsive: ['sm'], render: formatArea },
    { title: '% prod.', dataIndex: 'production_percent', key: 'production_percent', align: 'right', responsive: ['lg'], render: percent },
    ...(data?.cost_access ? [
      { title: 'Costo USD', key: 'cost', align: 'right', render: (_, row) => <>{formatUsd(row.known_cost_usd)}{row.is_minimum && <small> · Mín.</small>}</> },
      { title: 'USD/ha', dataIndex: 'per_ha_usd', key: 'per_ha', align: 'right', responsive: ['sm'], render: formatUsd },
      { title: '% costo', dataIndex: 'cost_percent', key: 'cost_percent', align: 'right', responsive: ['lg'], render: percent },
    ] : []),
    { title: '', key: 'detail', render: (_, row) => <Button type="link" aria-label={`Ver detalle de ${row.lot.name}`} onClick={() => setSelected({ campaign_id: data.campaign.id, crop_id: data.crop.id, lot_id: row.lot.id })}>Detalle</Button> },
  ];

  const totals = data?.totals;
  const note = unclassifiedNote(totals);

  return <>
    <div className="gs-harvest-field">
      <span aria-hidden="true">Cultivo</span>
      <Select aria-label="Cultivo" style={{ minWidth: 220, maxWidth: '100%' }} value={crop} onChange={changeCrop}
        options={crops.map(row => ({ value: row.crop_id, label: row.crop.name || 'Sin nombre' }))} />
    </div>

    {!crop ? <EmptyState title="No hay cultivos con resultados en esta campaña" />
      : error ? <ErrorState error={error} onRetry={() => setRevision(value => value + 1)} />
      : loading || !data ? <LoadingState label="Cargando resultados del cultivo…" rows={4} /> : <>
        <div className="gs-harvest-econ-metrics">
          <Metric compact label="Producción" value={formatProductionUnit(totals.production_kg, unit)} />
          <Metric compact label="Rendimiento" value={formatYield(totals.yield_kg_ha, unit)} />
          {data.cost_access && <>
            <Metric compact label="Costo conocido" value={formatUsd(totals.known_cost_usd)}
              helper={totals.incomplete_results ? 'Costos incompletos · pueden existir gastos aún no imputados' : 'Puede haber gastos aún no imputados'} />
            <Metric compact label="USD/ha" value={formatUsd(totals.per_ha_usd)} helper="Sobre la superficie total del cultivo" />
          </>}
        </div>
        <p className="gs-harvest-economy-info">
          <span>Superficie: {formatArea(totals.surface_ha)}</span>
          <span>Cosechada: {formatArea(totals.harvested_area_ha)}</span>
          <span>{totals.lots} {totals.lots === 1 ? 'lote contribuyente' : 'lotes contribuyentes'}</span>
        </p>

        {note && <Alert type="warning" showIcon message={note} />}
        {totals.prorated_records > 0 && <p className="gs-harvest-note">Incluye producción prorrateada por superficie. Los porcentajes se calculan sobre el total del cultivo seleccionado.</p>}

        <div className={`gs-harvest-results-layout ${selected ? 'gs-harvest-results-layout--panel' : ''}`}>
          <div className="gs-harvest-econ-table">
            <Table rowKey="key" columns={columns} dataSource={data.lots} pagination={false}
              locale={{ emptyText: 'No hay lotes contribuyentes' }} />
          </div>
          {selected && <HarvestResultDetail params={selected} unit={unit} onClose={() => setSelected(null)}
            onViewRecords={records => navigate('/harvest', { state: { records } })}
            onRegisterExpense={expense => navigate('/harvest', { state: { expense } })}
            onChanged={() => { setRevision(value => value + 1); onChanged?.(); }} />}
        </div>
      </>}
  </>;
}
