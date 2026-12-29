// Lógica pura de precios por producto en el formulario de planificación.
// Sin React ni red, para poder probarla con node --test.

export const PRICE_FIELDS = ['unit_price', 'price_currency', 'price_source', 'price_status', 'price_reference_id'];

export const EMPTY_PRICE = {
  unit_price: null,
  price_currency: 'USD',
  price_source: null,
  price_status: 'pending',
  price_reference_id: null,
};

// Copia literal de los campos de precio PRESENTES en `source`. Un null se conserva como null
// y los campos ausentes no se inventan (un usuario sin acceso económico no los recibe).
export function pickPrice(source) {
  const out = {};
  if (!source) return out;
  for (const key of PRICE_FIELDS) if (key in source) out[key] = source[key];
  return out;
}

// "6.000000" (numeric de Postgres) => "6" solo para mostrarlo en el input.
export function displayNumeric(value) {
  if (typeof value !== 'string' || !/^-?\d+\.\d+$/.test(value)) return value;
  return value.replace(/0+$/, '').replace(/\.$/, '');
}

// Entrada de edición a partir de un producto ya cargado. NO consulta ni aplica sugerencias.
export function entryFromItem(emptyEntry, item) {
  const entry = { ...emptyEntry, ...item };
  if ('unit_price' in item) entry.unit_price = displayNumeric(item.unit_price);
  return entry;
}

// El usuario escribió un precio: pasa a ser manual y estimado.
export function editPrice(entry, value) {
  return {
    ...entry,
    unit_price: value,
    price_source: value != null ? 'manual' : null,
    price_status: value != null ? 'estimated' : 'pending',
    price_reference_id: null,
  };
}

// Aplicación EXPLÍCITA de una sugerencia (botón "Usar sugerido"). Nunca se llama sola.
export function applySuggestion(entry, suggestion) {
  if (!suggestion || suggestion.unit_price == null) return entry;
  return {
    ...entry,
    unit_price: suggestion.unit_price,
    price_currency: suggestion.currency || 'USD',
    price_source: suggestion.source,
    price_status: suggestion.status || 'estimated',
    price_reference_id: suggestion.reference_id || null,
  };
}

// Normaliza los campos de precio de una entrada que el usuario tocó o que es nueva.
export function normalizeEntryPrice(entry) {
  const priced = entry.unit_price != null;
  return {
    unit_price: entry.unit_price ?? null,
    price_currency: priced ? entry.price_currency : null,
    price_source: priced ? entry.price_source : null,
    price_status: priced ? entry.price_status : 'pending',
    price_reference_id: priced && entry.price_source === 'reference' ? (entry.price_reference_id ?? null) : null,
  };
}

// Arma el item que se guarda en el formulario.
// Al editar un producto existente cuyo precio el usuario NO tocó, se conservan TODOS sus campos
// de precio tal como estaban (también los vacíos). Una sugerencia nueva nunca los reemplaza.
export function buildItem(entry, { original = null, priceTouched = false } = {}) {
  return {
    product_id: entry.product_id,
    amount: entry.amount,
    unit: entry.unit,
    ui_dose: entry.ui_dose,
    ...(original && !priceTouched ? pickPrice(original) : normalizeEntryPrice(entry)),
  };
}

// Una respuesta tardía solo es válida si es la última solicitud y nada relevante cambió.
export function isSuggestionCurrent(request, current) {
  return request.id === current.id
    && request.productId === current.productId
    && request.date === current.date
    && !current.priceEdited;
}

// Producto del formulario a partir de una fila de la API (al abrir una planificación).
// Los campos de precio se copian literales: lo vacío sigue vacío y lo ausente no se inventa.
export const formProductFromRow = (p, unit) => ({
  planning_product_id: p.planning_product_id || p.id,
  actual_amount: p.actual_amount,
  product_id: p.product_id,
  amount: p.amount,
  unit,
  ...pickPrice(p),
});

// Agrega al producto del payload de guardado los campos de precio del producto del formulario.
export const withPrice = (payloadProduct, formProduct) => ({ ...payloadProduct, ...pickPrice(formProduct) });
