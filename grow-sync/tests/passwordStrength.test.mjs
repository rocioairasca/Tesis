import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CRITERIA, checkCriteria, getStrength, generatePassword,
} from '../src/utils/passwordStrength.mjs';

// ── checkCriteria ────────────────────────────────────────────────────────────

test('checkCriteria: empty string fails all criteria', () => {
  assert.deepEqual(checkCriteria(''), [false, false, false, false, false]);
});

test('checkCriteria: 8-char lowercase only', () => {
  const r = checkCriteria('abcdefgh');
  assert.equal(r[0], true,  'length');
  assert.equal(r[1], false, 'upper');
  assert.equal(r[2], true,  'lower');
  assert.equal(r[3], false, 'number');
  assert.equal(r[4], false, 'symbol');
});

test('checkCriteria: strong password meets all criteria', () => {
  assert.deepEqual(checkCriteria('Abc12345!'), [true, true, true, true, true]);
});

test('checkCriteria: 7-char strong fails length', () => {
  const r = checkCriteria('Ab1!abc');
  assert.equal(r[0], false, 'length < 8 must fail');
  assert.equal(r[1], true);
  assert.equal(r[2], true);
  assert.equal(r[3], true);
  assert.equal(r[4], true);
});

test('checkCriteria: returns one boolean per criterion', () => {
  assert.equal(checkCriteria('x').length, CRITERIA.length);
});

// ── getStrength ──────────────────────────────────────────────────────────────

test('getStrength: null/undefined/empty returns level none', () => {
  assert.equal(getStrength(null).level,      'none');
  assert.equal(getStrength(undefined).level, 'none');
  assert.equal(getStrength('').level,        'none');
});

test('getStrength: length + lower (2 criteria) → weak', () => {
  const { level, label } = getStrength('abcdefgh');
  assert.equal(level, 'weak');
  assert.equal(label, 'Débil');
});

test('getStrength: length + upper + lower (3 criteria) → medium', () => {
  const { level, label } = getStrength('Abcdefgh');
  assert.equal(level, 'medium');
  assert.equal(label, 'Media');
});

test('getStrength: all 5 criteria → strong', () => {
  const { level, label, score } = getStrength('Abcde12!');
  assert.equal(level, 'strong');
  assert.equal(label, 'Fuerte');
  assert.equal(score, 5);
});

test('getStrength: score equals number of met criteria', () => {
  const { score } = getStrength('abc'); // lower only
  assert.equal(score, 1);
});

// ── generatePassword ─────────────────────────────────────────────────────────

test('generatePassword: meets all 5 criteria (runs 20 times)', () => {
  for (let i = 0; i < 20; i++) {
    const pwd = generatePassword();
    const results = checkCriteria(pwd);
    assert.deepEqual(results, [true, true, true, true, true],
      `Generated "${pwd}" failed: ${JSON.stringify(results)}`);
  }
});

test('generatePassword: length is 16', () => {
  assert.equal(generatePassword().length, 16);
});

test('generatePassword: returns a string', () => {
  assert.equal(typeof generatePassword(), 'string');
});

test('generatePassword: produces distinct passwords', () => {
  const passwords = new Set(Array.from({ length: 50 }, generatePassword));
  assert.ok(passwords.size > 1, 'should not produce the same password repeatedly');
});

// ── Auth0 error-mapping patterns ─────────────────────────────────────────────
// Tests verify that the regexes added to KNOWN_BUSINESS_MESSAGES in
// userFriendlyErrors.js correctly match (and don't falsely match) Auth0 errors.
// (userFriendlyErrors.js is Vite-bundled and cannot be imported directly in Node.)

const AUTH0_STRENGTH_PATTERN =
  /PasswordStrengthError|PasswordTooWeak|password.*too.*weak|password.*is.*weak/i;

test('Auth0 strength pattern matches PasswordStrengthError code', () => {
  assert.ok(AUTH0_STRENGTH_PATTERN.test('PasswordStrengthError'));
});

test('Auth0 strength pattern matches backend-mapped PasswordTooWeak code', () => {
  assert.ok(AUTH0_STRENGTH_PATTERN.test('PasswordTooWeak'));
});

test('Auth0 strength pattern matches english description', () => {
  assert.ok(AUTH0_STRENGTH_PATTERN.test('Password is too weak.'));
  assert.ok(AUTH0_STRENGTH_PATTERN.test('password too weak'));
});

test('Auth0 strength pattern does not match unrelated messages', () => {
  assert.ok(!AUTH0_STRENGTH_PATTERN.test('Invalid email'));
  assert.ok(!AUTH0_STRENGTH_PATTERN.test('User already exists'));
  assert.ok(!AUTH0_STRENGTH_PATTERN.test('El stock es insuficiente'));
});
