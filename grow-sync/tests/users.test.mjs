import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invStatus, INV_STATUS_TONE, INV_STATUS_LABEL } from '../src/features/users/invitationStatus.mjs';

const future = new Date(Date.now() + 86400000).toISOString();
const past   = new Date(Date.now() - 1000).toISOString();

test('used invitation is usada regardless of expiry', () => {
  assert.equal(invStatus({ used: true, expires_at: future }), 'usada');
  assert.equal(invStatus({ used: true, expires_at: past }),   'usada');
});

test('unused + future expiry is pendiente', () => {
  assert.equal(invStatus({ used: false, expires_at: future }), 'pendiente');
});

test('unused + past expiry is vencida', () => {
  assert.equal(invStatus({ used: false, expires_at: past }), 'vencida');
});

test('unused + expiry exactly now is vencida (boundary)', () => {
  const now = new Date();
  const exactly = now.toISOString();
  assert.equal(invStatus({ used: false, expires_at: exactly }, now), 'vencida');
});

test('tone and label maps cover all four states', () => {
  for (const st of ['pendiente', 'usada', 'vencida', 'cancelada']) {
    assert.ok(INV_STATUS_TONE[st], `tone missing for ${st}`);
    assert.ok(INV_STATUS_LABEL[st], `label missing for ${st}`);
  }
});

test('cancelled invitation is cancelada regardless of expiry', () => {
  assert.equal(invStatus({ used: false, expires_at: future, cancelled_at: new Date().toISOString() }), 'cancelada');
  assert.equal(invStatus({ used: false, expires_at: past,   cancelled_at: new Date().toISOString() }), 'cancelada');
});

test('used beats cancelled when both are set', () => {
  // used=true is checked first, so it wins even if cancelled_at is also set
  assert.equal(invStatus({ used: true, expires_at: future, cancelled_at: new Date().toISOString() }), 'usada');
});

test('unused + no cancelled_at + future expiry is pendiente', () => {
  assert.equal(invStatus({ used: false, expires_at: future, cancelled_at: null }), 'pendiente');
});
