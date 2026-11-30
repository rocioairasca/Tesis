/**
 * Computes human state from raw invitation fields.
 * @param {{ used: boolean, expires_at: string, cancelled_at?: string|null }} inv
 * @param {Date} [now]
 * @returns {'pendiente'|'usada'|'vencida'|'cancelada'}
 */
export function invStatus(inv, now = new Date()) {
  if (inv.used) return 'usada';
  if (inv.cancelled_at) return 'cancelada';
  if (new Date(inv.expires_at) <= now) return 'vencida';
  return 'pendiente';
}

export const INV_STATUS_TONE = {
  pendiente: 'warning',
  usada:     'success',
  vencida:   'neutral',
  cancelada: 'neutral',
};

export const INV_STATUS_LABEL = {
  pendiente: 'Pendiente',
  usada:     'Usada',
  vencida:   'Vencida',
  cancelada: 'Cancelada',
};
