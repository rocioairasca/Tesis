import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, InputNumber, Select, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { DeleteOutlined, EditOutlined } from '../../../components/AppIcons';
import { normalizeQuantity, compatibleUnitOptions, exceedsAvailable } from '../../../utils/inventoryConversion';
import { normalizeUnit, quantityLabel, unitLabel } from '../../../utils/inventoryUnits';
import { calculateRecipeItem } from '../planningRecipe.mjs';
import { getProductPriceSuggestion } from '../../../services/stockService';
import { applySuggestion, buildItem, editPrice, entryFromItem, isSuggestionCurrent } from '../planningProductPrice.mjs';

const CURRENCY_OPTS = [{ value: 'USD', label: 'USD' }, { value: 'ARS', label: 'ARS' }];

const SOURCE_LABEL = { batch_cost: 'Costo real', reference: 'Referencia', manual: 'Manual' };
const STATUS_COLOR = { confirmed: 'green', estimated: 'blue', pending: 'default' };
const STATUS_LABEL = { confirmed: 'confirmado', estimated: 'estimado', pending: 'pendiente' };

const EMPTY_ENTRY = { product_id: null, ui_dose: null, amount: null, unit: null, unit_price: null, price_currency: 'USD', price_source: null, price_status: 'pending', price_reference_id: null };

function fmtNum(n) {
  if (n == null) return '';
  const v = Number(n);
  return v % 1 === 0 ? v.toLocaleString('es-AR') : v.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtPrice(price, currency) {
  if (price == null) return null;
  return `${currency} ${fmtNum(price)}`;
}

function subtotal(item) {
  if (item.unit_price == null || item.amount == null) return null;
  return Number(item.unit_price) * Number(item.amount);
}

function PriceInfo({ item }) {
  if (item.unit_price == null) return <Typography.Text type="secondary">sin precio</Typography.Text>;
  const src = item.price_source;
  const st = item.price_status;
  return (
    <Space size={4} wrap>
      <span>{fmtPrice(item.unit_price, item.price_currency)} / {unitLabel(item.unit)}</span>
      {src && <Tag color={STATUS_COLOR[st]}>{SOURCE_LABEL[src] || src} · {STATUS_LABEL[st]}</Tag>}
    </Space>
  );
}

export default function PlanningFormProducts({ form, products, area, completed, performed, canViewPrices = false }) {
  const [entry, setEntry] = useState(EMPTY_ENTRY);
  const [editIdx, setEditIdx] = useState(null);
  const [entryErrors, setEntryErrors] = useState({});
  const [suggestion, setSuggestion] = useState(null);
  const [loadingSug, setLoadingSug] = useState(false);
  const addRef = useRef(null);
  const removeRef = useRef(null);
  // Control de sugerencias: id de la última solicitud, ediciones de precio y producto actual.
  const sugReq = useRef(0);
  const priceSeq = useRef(0);
  const priceTouched = useRef(false);
  const entryProductRef = useRef(null);
  entryProductRef.current = entry.product_id;
  const dateRange = Form.useWatch('date_range', form);
  const dateKey = dateRange?.[0]?.format?.('YYYY-MM-DD') || null;

  // Items come from Form.List (registered in form for submit/validate)
  const items = Form.useWatch('products', form) || [];

  // Recalculate committed items when area changes
  useEffect(() => {
    const n = Number(area);
    if (!n) return;
    const current = form.getFieldValue('products') || [];
    let changed = false;
    const updated = current.map(item => {
      if (item?.ui_dose == null || !item.unit) return item;
      const p = products.find(pr => (pr.id || pr._id) === item.product_id);
      if (!p) return item;
      try {
        const { amount } = calculateRecipeItem({ dose_amount: item.ui_dose, dose_unit: item.unit, product_unit: p.unit, area_ha: String(area) });
        if (item.amount !== amount) { changed = true; return { ...item, amount }; }
      } catch {}
      return item;
    });
    if (changed) form.setFieldValue('products', updated);
  }, [area, form, products]);

  const currentDate = useCallback(() => form.getFieldValue('date_range')?.[0]?.format?.('YYYY-MM-DD') || null, [form]);

  // Invalida cualquier sugerencia en vuelo: su respuesta tardía se ignora.
  const invalidateSuggestion = useCallback(() => {
    sugReq.current += 1;
    setLoadingSug(false);
  }, []);

  // Trae la sugerencia SOLO para mostrarla. Nunca modifica el precio de la entrada:
  // aplicarla requiere la acción explícita "Usar sugerido".
  const fetchSuggestion = useCallback(async (productId) => {
    const id = ++sugReq.current;
    setSuggestion(null);
    if (!productId || !canViewPrices) { setLoadingSug(false); return; }
    const request = { id, productId, date: currentDate(), priceSeq: priceSeq.current };
    setLoadingSug(true);
    try {
      const data = await getProductPriceSuggestion(productId, request.date);
      const current = {
        id: sugReq.current,
        productId: entryProductRef.current,
        date: currentDate(),
        priceEdited: priceSeq.current !== request.priceSeq,
      };
      if (!isSuggestionCurrent(request, current)) return;
      setSuggestion(data);
    } catch { /* suggestion is optional */ } finally {
      if (id === sugReq.current) setLoadingSug(false);
    }
  }, [currentDate, canViewPrices]);

  // Si cambia la fecha, la sugerencia mostrada y las respuestas en vuelo dejan de valer.
  const lastDate = useRef(dateKey);
  useEffect(() => {
    if (lastDate.current === dateKey) return;
    lastDate.current = dateKey;
    fetchSuggestion(entryProductRef.current);
  }, [dateKey, fetchSuggestion]);

  const resetEntry = () => {
    invalidateSuggestion();
    priceTouched.current = false;
    setEditIdx(null);
    setEntry(EMPTY_ENTRY);
    setSuggestion(null);
    setEntryErrors({});
  };

  const handleProductChange = (id) => {
    const p = products.find(pr => (pr.id || pr._id) === id);
    const unit = normalizeUnit(p?.unit);
    priceTouched.current = true;
    priceSeq.current += 1;
    setEntry(e => ({ ...e, product_id: id, unit, ui_dose: null, amount: null, unit_price: null, price_currency: 'USD', price_source: null, price_status: 'pending', price_reference_id: null }));
    setEntryErrors(err => ({ ...err, product_id: undefined }));
    fetchSuggestion(id);
  };

  const handleApplySuggestion = () => {
    priceTouched.current = true;
    priceSeq.current += 1;
    setEntry(e => applySuggestion(e, suggestion));
  };

  const handleDose = (dose) => {
    setEntry(e => {
      const p = products.find(pr => (pr.id || pr._id) === e.product_id);
      if (dose == null || !p || !area) return { ...e, ui_dose: dose };
      try {
        const { amount } = calculateRecipeItem({ dose_amount: dose, dose_unit: e.unit || normalizeUnit(p.unit), product_unit: p.unit, area_ha: String(area) });
        return { ...e, ui_dose: dose, amount };
      } catch { return { ...e, ui_dose: dose }; }
    });
  };

  const handleAmountChange = (v) => {
    setEntry(e => ({ ...e, amount: v, ui_dose: null }));
    setEntryErrors(err => ({ ...err, amount: undefined }));
  };

  const handlePriceChange = (v) => {
    priceTouched.current = true;
    priceSeq.current += 1;
    invalidateSuggestion();
    setEntry(e => editPrice(e, v));
  };

  const handleCurrencyChange = (v) => {
    priceTouched.current = true;
    priceSeq.current += 1;
    invalidateSuggestion();
    setEntry(e => ({ ...e, price_currency: v }));
  };

  const handleUnitChange = (v) => {
    setEntry(e => ({ ...e, unit: v, ui_dose: null }));
  };

  const validate = () => {
    const errs = {};
    if (!entry.product_id) errs.product_id = 'Seleccioná un producto.';
    if (entry.amount == null || Number(entry.amount) <= 0) errs.amount = 'Ingresá la cantidad.';
    setEntryErrors(errs);
    return !Object.keys(errs).length;
  };

  const handleAdd = () => {
    if (!validate()) return;
    // Al editar un producto existente sin tocar su precio se conservan todos sus campos de precio.
    const item = buildItem(entry, {
      original: editIdx !== null ? items[editIdx] : null,
      priceTouched: priceTouched.current,
    });
    if (editIdx !== null) {
      const updated = [...items];
      updated[editIdx] = item;
      form.setFieldValue('products', updated);
    } else {
      addRef.current?.(item);
    }
    resetEntry();
  };

  const handleEdit = (idx) => {
    const item = items[idx];
    invalidateSuggestion();
    priceTouched.current = false;
    setEntry(entryFromItem(EMPTY_ENTRY, item));
    setEditIdx(idx);
    // La sugerencia se consulta solo para mostrarla; no cambia el precio del producto.
    fetchSuggestion(item.product_id);
  };

  const handleRemove = (idx) => {
    removeRef.current?.(idx);
    if (editIdx === idx) {
      resetEntry();
    } else if (editIdx !== null && idx < editIdx) {
      setEditIdx(editIdx - 1);
    }
  };

  const selectedIds = new Set(items.map((it, i) => i === editIdx ? null : it?.product_id).filter(Boolean));
  const availableProducts = products.filter(p => !selectedIds.has(p.id || p._id));
  const entryProduct = products.find(p => (p.id || p._id) === entry.product_id);
  const entryUnit = entry.unit || normalizeUnit(entryProduct?.unit);

  // Subtotals
  const knownTotals = items.reduce((acc, it) => {
    const st = subtotal(it);
    if (st != null) {
      const currency = it.price_currency || 'USD';
      acc[currency] = (acc[currency] || 0) + st;
    }
    return acc;
  }, {});
  const withoutPrice = items.filter(it => it.unit_price == null).length;

  return (
    <>
      {performed && items.length > 0 && (
        <Alert type="info" style={{ marginBottom: 12 }}
          message="Los productos se descontarán de partidas existentes y vigentes en la fecha efectiva. El stock se valida al guardar." />
      )}

      {/* Entry panel */}
      <div className="planning-product-entry">
        <div className="planning-product-entry-label">
          {editIdx !== null ? <><Tag color="blue">Editando</Tag><span>Modificá los campos y hacé clic en Actualizar.</span></> : <span>Agregá un producto</span>}
        </div>
        <div className="planning-product-entry-row">
          <div className="planning-product-entry-field planning-product-entry-product">
            <label className="planning-product-entry-label-text">Producto</label>
            <Select
              showSearch
              optionFilterProp="label"
              disabled={completed}
              value={entry.product_id}
              onChange={handleProductChange}
              options={[...availableProducts, ...(editIdx !== null && entryProduct ? [entryProduct] : [])].map(p => ({ value: p.id || p._id, label: p.name }))}
              placeholder="Seleccioná..."
              status={entryErrors.product_id ? 'error' : undefined}
              style={{ width: '100%' }}
            />
            {entryErrors.product_id && <div className="planning-product-entry-error">{entryErrors.product_id}</div>}
          </div>
          <div className="planning-product-entry-field">
            <label className="planning-product-entry-label-text">Dosis / ha</label>
            <InputNumber
              stringMode
              decimalSeparator=","
              min="0"
              disabled={completed || !entryProduct || !area}
              value={entry.ui_dose}
              onChange={handleDose}
              style={{ width: '100%' }}
            />
          </div>
          <div className="planning-product-entry-field">
            <label className="planning-product-entry-label-text">{performed ? 'Cantidad utilizada' : 'Cantidad'}</label>
            <InputNumber
              stringMode
              decimalSeparator=","
              min="0"
              disabled={completed}
              value={entry.amount}
              onChange={handleAmountChange}
              status={entryErrors.amount ? 'error' : undefined}
              style={{ width: '100%' }}
              extra={entryProduct ? `Disponible: ${quantityLabel(entryProduct.available_quantity ?? 0, entryUnit)}` : null}
            />
            {entryErrors.amount && <div className="planning-product-entry-error">{entryErrors.amount}</div>}
          </div>
          <div className="planning-product-entry-field">
            <label className="planning-product-entry-label-text">Unidad</label>
            <Select
              disabled={completed || !entryProduct}
              value={entry.unit}
              options={compatibleUnitOptions(entryUnit)}
              onChange={handleUnitChange}
              style={{ width: '100%' }}
            />
          </div>
        </div>

        <div className="planning-product-entry-row planning-product-entry-row-price">
          {canViewPrices && <>
          <div className="planning-product-entry-field planning-product-entry-price">
            <label className="planning-product-entry-label-text">
              Precio unitario
              {loadingSug && <Spin size="small" style={{ marginLeft: 6 }} />}
            </label>
            <InputNumber
              stringMode
              decimalSeparator=","
              min="0"
              disabled={completed}
              value={entry.unit_price}
              onChange={handlePriceChange}
              placeholder="Opcional"
              style={{ width: '100%' }}
            />
          </div>
          <div className="planning-product-entry-field planning-product-entry-currency">
            <label className="planning-product-entry-label-text">Moneda</label>
            <Select
              disabled={completed || entry.unit_price == null}
              value={entry.price_currency}
              options={CURRENCY_OPTS}
              onChange={handleCurrencyChange}
              style={{ width: '100%' }}
            />
          </div>
          </>}
          <div className="planning-product-entry-field planning-product-entry-actions">
            <label className="planning-product-entry-label-text">&nbsp;</label>
            <Space>
              <Button
                type="primary"
                disabled={completed}
                onClick={handleAdd}
              >
                {editIdx !== null ? 'Actualizar' : 'Agregar'}
              </Button>
              {editIdx !== null && (
                <Button disabled={completed} onClick={resetEntry}>
                  Cancelar
                </Button>
              )}
            </Space>
          </div>
        </div>

        {canViewPrices && suggestion?.unit_price != null && (
          <div className="planning-product-entry-suggestion">
            <Typography.Text type="secondary">
              Sugerido: <strong>{fmtPrice(suggestion.unit_price, suggestion.currency)} / {unitLabel(suggestion.unit)}</strong>
              {' · '}{SOURCE_LABEL[suggestion.source] || suggestion.source}
              {' · '}{STATUS_LABEL[suggestion.status] || suggestion.status}
              {suggestion.as_of_date && ` (al ${new Date(suggestion.as_of_date + 'T12:00:00').toLocaleDateString('es-AR')})`}
            </Typography.Text>
            <Button type="link" size="small" disabled={completed} onClick={handleApplySuggestion}>Usar sugerido</Button>
          </div>
        )}
      </div>

      {/* Committed items list — Form.List manages form registration */}
      <Form.List name="products">
        {(fields, { add, remove }) => {
          addRef.current = add;
          removeRef.current = remove;
          return fields.length > 0 ? (
            <div className="planning-product-items">
              <div className={`planning-product-items-head${canViewPrices ? '' : ' no-prices'}`} aria-hidden="true">
                <span>Producto</span><span>Cantidad</span>
                {canViewPrices && <><span>Precio</span><span>Subtotal</span></>}
                <span></span>
              </div>
              {fields.map(({ key, name }) => {
                const item = items[name] || {};
                const p = products.find(pr => (pr.id || pr._id) === item.product_id);
                const st = subtotal(item);
                const isEditing = editIdx === name;
                return (
                  <div key={key} className={`planning-product-item-row${isEditing ? ' planning-product-item-editing' : ''}${canViewPrices ? '' : ' no-prices'}`}>
                    <div className="planning-product-item-name">
                      <strong>{p?.name || item.product_id?.slice(0, 8)}</strong>
                    </div>
                    <div className="planning-product-item-qty">
                      {quantityLabel(item.amount, item.unit)}
                    </div>
                    {canViewPrices && <>
                    <div className="planning-product-item-price">
                      <PriceInfo item={item} />
                    </div>
                    <div className="planning-product-item-subtotal">
                      {st != null
                        ? <Typography.Text>{fmtPrice(st, item.price_currency)}</Typography.Text>
                        : <Typography.Text type="secondary">—</Typography.Text>}
                    </div>
                    </>}
                    <div className="planning-product-item-actions">
                      <Tooltip title={isEditing ? 'En edición' : 'Editar'} trigger={['hover', 'focus']}>
                        <Button type="text" size="small" aria-label="Editar" icon={<EditOutlined />}
                          disabled={completed || isEditing} onClick={() => handleEdit(name)} />
                      </Tooltip>
                      <Tooltip title="Eliminar" trigger={['hover', 'focus']}>
                        <Button danger type="text" size="small" aria-label="Eliminar" icon={<DeleteOutlined />}
                          disabled={completed} onClick={() => handleRemove(name)} />
                      </Tooltip>
                    </div>
                  </div>
                );
              })}
              {/* Subtotal footer */}
              {canViewPrices && Object.keys(knownTotals).length > 0 && (
                <div className="planning-product-subtotal">
                  {Object.entries(knownTotals).map(([currency, total]) => (
                    <span key={currency}>Total estimado: <strong>{currency} {fmtNum(total)}</strong></span>
                  ))}
                  {withoutPrice > 0 && (
                    <Typography.Text type="secondary"> · {withoutPrice} producto{withoutPrice > 1 ? 's' : ''} sin precio</Typography.Text>
                  )}
                </div>
              )}
            </div>
          ) : null;
        }}
      </Form.List>
    </>
  );
}
