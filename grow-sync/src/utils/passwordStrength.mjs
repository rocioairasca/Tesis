// Password strength utilities — pure functions, no React dependency.
// Criteria reflect Auth0's "strong" policy (8+ chars + all character classes).
// The backend enforces the actual policy; this is a client-side guide only.

export const CRITERIA = [
  { key: 'length',  label: 'Mínimo 8 caracteres', test: p => p.length >= 8 },
  { key: 'upper',   label: 'Mayúscula',            test: p => /[A-Z]/.test(p) },
  { key: 'lower',   label: 'Minúscula',            test: p => /[a-z]/.test(p) },
  { key: 'number',  label: 'Número',               test: p => /[0-9]/.test(p) },
  { key: 'symbol',  label: 'Símbolo',              test: p => /[^A-Za-z0-9]/.test(p) },
];

// Returns an array of booleans, one per criterion (same order as CRITERIA).
export function checkCriteria(password) {
  return CRITERIA.map(c => c.test(password ?? ''));
}

// Returns { score (0–5), label, level ('none'|'weak'|'medium'|'strong') }.
export function getStrength(password) {
  if (!password) return { score: 0, label: '', level: 'none' };
  const score = checkCriteria(password).filter(Boolean).length;
  if (score <= 2) return { score, label: 'Débil',  level: 'weak' };
  if (score <= 4) return { score, label: 'Media',  level: 'medium' };
  return               { score, label: 'Fuerte', level: 'strong' };
}

// Generates a random password of ~16 chars meeting all five criteria.
// Uses globalThis.crypto (Web Crypto / Node 20+) with Math.random fallback.
export function generatePassword() {
  const upper   = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const lower   = 'abcdefghijklmnopqrstuvwxyz';
  const digits  = '0123456789';
  const symbols = '!@#$%^&*()_+-=[]{}|;:,.<>?';
  const all     = upper + lower + digits + symbols;

  const mandatory = [
    upper[rand(upper.length)],
    lower[rand(lower.length)],
    digits[rand(digits.length)],
    symbols[rand(symbols.length)],
  ];

  const fill = Array.from({ length: 12 }, () => all[rand(all.length)]);
  return shuffle([...mandatory, ...fill]).join('');
}

function rand(max) {
  if (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.crypto?.getRandomValues === 'function'
  ) {
    const a = new Uint32Array(1);
    globalThis.crypto.getRandomValues(a);
    return a[0] % max;
  }
  return Math.floor(Math.random() * max);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
