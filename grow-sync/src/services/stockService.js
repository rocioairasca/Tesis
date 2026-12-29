import api from './apiClient';

// Keep the same key when retrying a receipt after a timeout.
export const registerStockReceipt = async (productId, payload, idempotencyKey) => (
  await api.post(`/products/${productId}/receipts`, payload, { headers: { 'Idempotency-Key': idempotencyKey } })
).data;
export const getStockBatches = async (productId, params) => (
  await api.get(`/products/${productId}/batches`, { params })
).data;
export const getStockMovements = async (productId, params) => (
  await api.get(`/products/${productId}/movements`, { params })
).data;
export const registerStockAdjustment = async (productId, payload, idempotencyKey) => (
  await api.post(`/products/${productId}/adjustments`, payload, { headers: { 'Idempotency-Key': idempotencyKey } })
).data;

export const getBatchValuation = async (productId, batchId) => (
  await api.get('/products/' + productId + '/batches/' + batchId + '/valuation')
).data;
export const getBatchValuationHistory = async (productId, batchId, params) => (
  await api.get('/products/' + productId + '/batches/' + batchId + '/valuation/history', { params })
).data;
export const createBatchValuation = async (productId, batchId, payload, idempotencyKey) => (
  await api.post('/products/' + productId + '/batches/' + batchId + '/valuation', payload, {
    headers: { 'Idempotency-Key': idempotencyKey },
  })
).data;

export const registerInventoryReceipt = async (payload, idempotencyKey) => (
  await api.post('/products/receipts', payload, { headers: { 'Idempotency-Key': idempotencyKey } })
).data;

export const getProductPrices = (productId, params) =>
  api.get(`/products/${productId}/prices`, { params }).then(r => r.data);
export const createProductPrice = (productId, payload) =>
  api.post(`/products/${productId}/prices`, payload).then(r => r.data);
export const getProductPriceSuggestion = (productId, date) =>
  api.get(`/products/${productId}/prices/suggestion`, { params: date ? { date } : {} }).then(r => r.data);
