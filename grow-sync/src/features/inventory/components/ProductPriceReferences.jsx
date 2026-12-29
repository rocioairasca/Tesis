import React, { useCallback, useEffect, useState } from 'react';
import { Button, DatePicker, Form, Input, InputNumber, Modal, Select, Space, Spin, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { getProductPrices, createProductPrice } from '../../../services/stockService';
import { unitLabel } from '../../../utils/inventoryUnits';
import { getUserFriendlyError } from '../../../utils/userFriendlyErrors';

const SOURCE_OPTS = [
  { value: 'list',     label: 'Lista de precios' },
  { value: 'contract', label: 'Contrato' },
  { value: 'quote',    label: 'Cotización' },
  { value: 'invoice',  label: 'Factura' },
  { value: 'other',    label: 'Otro' },
];
const SOURCE_LABEL = { list: 'Lista', contract: 'Contrato', quote: 'Cotización', invoice: 'Factura', other: 'Otro' };
const CURRENCY_OPTS = [{ value: 'USD', label: 'USD' }, { value: 'ARS', label: 'ARS' }];

function fmtPrice(unit_price, currency) {
  if (unit_price == null) return '—';
  const n = Number(unit_price);
  return `${currency} ${n % 1 === 0 ? n.toLocaleString('es-AR') : n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function AddPriceModal({ open, productUnit, onClose, onCreated, productId }) {
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const handleOk = async () => {
    let vals;
    try { vals = await form.validateFields(); } catch { return; }
    setSaving(true);
    setError(null);
    try {
      const payload = {
        ...vals,
        unit: productUnit,
        reference_date: vals.reference_date.format('YYYY-MM-DD'),
        iva_rate: vals.iva_rate != null ? vals.iva_rate / 100 : null,
      };
      const row = await createProductPrice(productId, payload);
      onCreated(row);
      form.resetFields();
      onClose();
    } catch (e) {
      setError(getUserFriendlyError(e) || 'No se pudo registrar el precio.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Registrar precio de referencia"
      okText="Guardar"
      cancelText="Cancelar"
      onOk={handleOk}
      onCancel={() => { form.resetFields(); onClose(); }}
      confirmLoading={saving}
      destroyOnHidden
    >
      {error && <Typography.Text type="danger" style={{ display: 'block', marginBottom: 12 }}>{error}</Typography.Text>}
      <Form form={form} layout="vertical" initialValues={{ currency: 'USD', source: 'list' }}>
        <Form.Item label={`Precio unitario (por ${unitLabel(productUnit)})`} name="unit_price" rules={[{ required: true, message: 'Ingresá el precio.' }]}>
          <InputNumber min={0} decimalSeparator="," style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item label="Moneda" name="currency" rules={[{ required: true }]}>
          <Select options={CURRENCY_OPTS} />
        </Form.Item>
        <Form.Item label="Fuente" name="source" rules={[{ required: true, message: 'Seleccioná la fuente.' }]}>
          <Select options={SOURCE_OPTS} />
        </Form.Item>
        <Form.Item label="Fecha de referencia" name="reference_date" rules={[{ required: true, message: 'Indicá la fecha.' }]}>
          <DatePicker format="DD/MM/YYYY" style={{ width: '100%' }} disabledDate={d => d && d.isAfter(dayjs())} />
        </Form.Item>
        <Form.Item label="Condición (ej: a 30 días)" name="condition">
          <Input maxLength={200} />
        </Form.Item>
        <Form.Item label="IVA (%)" name="iva_rate" extra="Dejá vacío si el precio ya incluye IVA o no aplica.">
          <InputNumber min={0} max={99} decimalSeparator="," style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item label="Observaciones" name="notes">
          <Input.TextArea rows={2} maxLength={500} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

export default function ProductPriceReferences({ productId, productUnit, canEdit }) {
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  const [addOpen, setAddOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { data } = await getProductPrices(productId);
      setRows(data || []);
    } catch (e) {
      setError(getUserFriendlyError(e) || 'No se pudieron cargar los precios.');
    } finally {
      setLoading(false);
    }
  }, [productId]);

  useEffect(() => { load(); }, [load]);

  const cols = [
    {
      title: 'Fecha', dataIndex: 'reference_date', width: 110,
      render: v => dayjs(v).format('DD/MM/YYYY'),
    },
    {
      title: 'Precio', key: 'price',
      render: (_, r) => <strong>{fmtPrice(r.unit_price, r.currency)} / {unitLabel(r.unit)}</strong>,
    },
    {
      title: 'Fuente', dataIndex: 'source', width: 110,
      render: v => <Tag>{SOURCE_LABEL[v] || v}</Tag>,
    },
    {
      title: 'Condición', dataIndex: 'condition', responsive: ['md'],
      render: v => v || <Typography.Text type="secondary">—</Typography.Text>,
    },
    {
      title: 'IVA', dataIndex: 'iva_rate', width: 70, responsive: ['lg'],
      render: v => v != null ? `${(Number(v) * 100).toFixed(0)} %` : '—',
    },
  ];

  return (
    <Spin spinning={loading}>
      {error && <Typography.Text type="danger">{error}</Typography.Text>}
      {canEdit && (
        <Space style={{ marginBottom: 12 }}>
          <Button onClick={() => setAddOpen(true)}>Registrar precio</Button>
        </Space>
      )}
      <Table
        dataSource={rows}
        columns={cols}
        rowKey="id"
        size="small"
        pagination={rows.length > 15 ? { pageSize: 15, size: 'small' } : false}
        locale={{ emptyText: 'Sin precios registrados para este producto.' }}
      />
      <AddPriceModal
        open={addOpen}
        productId={productId}
        productUnit={productUnit}
        onClose={() => setAddOpen(false)}
        onCreated={row => setRows(prev => [row, ...prev])}
      />
    </Spin>
  );
}
