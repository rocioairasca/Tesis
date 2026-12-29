import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRICE_FIELDS, pickPrice, displayNumeric, entryFromItem, editPrice, applySuggestion,
  buildItem, isSuggestionCurrent,
} from '../src/features/planning/planningProductPrice.mjs';

const EMPTY_ENTRY = {
  product_id: null, ui_dose: null, amount: null, unit: null,
  unit_price: null, price_currency: 'USD', price_source: null, price_status: 'pending', price_reference_id: null,
};

// Lo que devuelve la API (Postgres devuelve numeric como string).
const apiRow = (over = {}) => ({
  id: 'pp1', planning_product_id: 'pp1', product_id: 'prod1', amount: '10', unit: 'L',
  unit_price: '6.000000', price_currency: 'USD', price_source: 'manual', price_status: 'estimated', price_reference_id: null,
  ...over,
});
// Mapeo de Planning.jsx al abrir la planificación.
const toFormItem = (p) => ({ planning_product_id: p.id, product_id: p.product_id, amount: p.amount, unit: p.unit, ...pickPrice(p) });
// Lo que Planning.jsx envía al guardar (planningProductPayload + pickPrice).
const toPayload = (p) => ({ product_id: p.product_id, amount: String(p.amount), unit: p.unit, ...pickPrice(p) });
// Backend simulado: persiste lo recibido y lo devuelve como la API (numeric => string con 6 decimales).
const persist = (payload) => ({
  id: 'pp1', ...payload,
  ...('unit_price' in payload && payload.unit_price != null ? { unit_price: Number(payload.unit_price).toFixed(6) } : {}),
});

test('USD 6/L manual con sugerencia 5/L: editar solo la cantidad, guardar y recargar sigue en USD 6/L', () => {
  const suggestion = { unit_price: 5, currency: 'USD', source: 'reference', status: 'confirmed', reference_id: 'ref1' };

  // Abrir la planificación y entrar a editar el producto.
  const formItem = toFormItem(apiRow());
  let entry = entryFromItem(EMPTY_ENTRY, formItem);
  assert.equal(entry.unit_price, '6');            // solo display: sin ceros de más
  assert.equal(entry.price_source, 'manual');

  // Llega la sugerencia (5/L): se muestra, pero NO toca la entrada.
  const shown = suggestion;
  assert.equal(entry.unit_price, '6');
  assert.equal(entry.price_currency, 'USD');
  assert.equal(shown.unit_price, 5);

  // El usuario cambia únicamente la cantidad.
  entry = { ...entry, amount: '12', ui_dose: null };

  // Actualizar => el precio original se conserva LITERAL (no pasa por el input).
  const saved = buildItem(entry, { original: formItem, priceTouched: false });
  assert.equal(saved.amount, '12');
  assert.deepEqual(pickPrice(saved), { unit_price: '6.000000', price_currency: 'USD', price_source: 'manual', price_status: 'estimated', price_reference_id: null });

  // Guardar y recargar.
  const reloaded = persist(toPayload(saved));
  assert.equal(Number(reloaded.unit_price), 6);
  assert.equal(reloaded.price_currency, 'USD');
  assert.equal(reloaded.price_source, 'manual');
  assert.equal(reloaded.amount, '12');

  // Segunda vuelta: abrir de nuevo y volver a guardar sin tocar nada tampoco cambia el precio.
  const again = buildItem(entryFromItem(EMPTY_ENTRY, toFormItem(reloaded)), { original: toFormItem(reloaded), priceTouched: false });
  assert.equal(Number(persist(toPayload(again)).unit_price), 6);
});

test('precio vacío: se conservan todos sus campos tal cual, sin defaults inventados', () => {
  const empty = apiRow({ unit_price: null, price_currency: null, price_source: null, price_status: 'pending', price_reference_id: null });
  const formItem = toFormItem(empty);
  const entry = { ...entryFromItem(EMPTY_ENTRY, formItem), amount: '3' };
  const saved = buildItem(entry, { original: formItem, priceTouched: false });
  assert.deepEqual(pickPrice(saved), { unit_price: null, price_currency: null, price_source: null, price_status: 'pending', price_reference_id: null });
});

test('referencia confirmada conserva currency, estado y referencia al editar solo la cantidad', () => {
  const ref = apiRow({ unit_price: '4.500000', price_currency: 'ARS', price_source: 'reference', price_status: 'confirmed', price_reference_id: 'ref9' });
  const formItem = toFormItem(ref);
  const saved = buildItem({ ...entryFromItem(EMPTY_ENTRY, formItem), amount: '1' }, { original: formItem });
  assert.deepEqual(pickPrice(saved), pickPrice(ref));
});

test('sin acceso económico no hay campos de precio: no se inventan ni se envían', () => {
  const stripped = { id: 'pp1', product_id: 'prod1', amount: '10', unit: 'L' };
  const formItem = toFormItem(stripped);
  assert.deepEqual(pickPrice(formItem), {});
  const saved = buildItem({ ...entryFromItem(EMPTY_ENTRY, formItem), amount: '2' }, { original: formItem });
  assert.equal(PRICE_FIELDS.some(k => k in toPayload(saved)), false);
});

test('la sugerencia solo se aplica con acción explícita y entonces cuenta como precio tocado', () => {
  const suggestion = { unit_price: 5, currency: 'USD', source: 'reference', status: 'confirmed', reference_id: 'ref1' };
  const formItem = toFormItem(apiRow());
  const entry = entryFromItem(EMPTY_ENTRY, formItem);
  assert.equal(applySuggestion(entry, null), entry);
  assert.equal(applySuggestion(entry, { unit_price: null }), entry);

  const applied = applySuggestion(entry, suggestion);          // botón "Usar sugerido"
  assert.deepEqual(pickPrice(applied), { unit_price: 5, price_currency: 'USD', price_source: 'reference', price_status: 'confirmed', price_reference_id: 'ref1' });
  const saved = buildItem({ ...applied, amount: '10' }, { original: formItem, priceTouched: true });
  assert.equal(saved.unit_price, 5);
  assert.equal(saved.price_source, 'reference');
});

test('un precio escrito por el usuario es manual/estimado y se normaliza', () => {
  const formItem = toFormItem(apiRow());
  const entry = editPrice(entryFromItem(EMPTY_ENTRY, formItem), '7');
  const saved = buildItem({ ...entry, amount: '10' }, { original: formItem, priceTouched: true });
  assert.deepEqual(pickPrice(saved), { unit_price: '7', price_currency: 'USD', price_source: 'manual', price_status: 'estimated', price_reference_id: null });
  const cleared = buildItem({ ...editPrice(entry, null), amount: '10' }, { original: formItem, priceTouched: true });
  assert.deepEqual(pickPrice(cleared), { unit_price: null, price_currency: null, price_source: null, price_status: 'pending', price_reference_id: null });
});

test('producto nuevo normaliza el precio desde la entrada', () => {
  const item = buildItem({ ...EMPTY_ENTRY, product_id: 'p', amount: '1', unit: 'L' });
  assert.deepEqual(pickPrice(item), { unit_price: null, price_currency: null, price_source: null, price_status: 'pending', price_reference_id: null });
});

test('respuestas tardías se ignoran si cambió la solicitud, el producto, la fecha o el precio', () => {
  const request = { id: 3, productId: 'prod1', date: '2026-12-29' };
  const same = { id: 3, productId: 'prod1', date: '2026-12-29', priceEdited: false };
  assert.equal(isSuggestionCurrent(request, same), true);
  assert.equal(isSuggestionCurrent(request, { ...same, id: 4 }), false);                 // llegó otra solicitud
  assert.equal(isSuggestionCurrent(request, { ...same, productId: 'prod2' }), false);    // cambió el producto
  assert.equal(isSuggestionCurrent(request, { ...same, productId: null }), false);       // se limpió la entrada
  assert.equal(isSuggestionCurrent(request, { ...same, date: '2026-12-30' }), false);    // cambió la fecha
  assert.equal(isSuggestionCurrent(request, { ...same, date: null }), false);
  assert.equal(isSuggestionCurrent(request, { ...same, priceEdited: true }), false);     // el usuario editó el precio
});

test('displayNumeric solo recorta ceros decimales de strings numéricos', () => {
  assert.equal(displayNumeric('6.000000'), '6');
  assert.equal(displayNumeric('5.500000'), '5.5');
  assert.equal(displayNumeric('0.250000'), '0.25');
  assert.equal(displayNumeric(6), 6);
  assert.equal(displayNumeric(null), null);
  assert.equal(displayNumeric('100'), '100');
});
