class StatutoryError extends Error {
  constructor(code, message) { super(message); this.name = 'StatutoryError'; this.code = code; }
}

const toCents = (v) => Math.round((Number(v) || 0) * 100);
const fromCents = (c) => c / 100;

// rounding = { mode: 'HALF_UP'|'UP'|'DOWN', unit: cents } — unit 1 = 0.01 | 100 = 1.00 | 1000 = 10.00
function roundCents(cents, { mode = 'HALF_UP', unit = 1 } = {}) {
  const q = cents / unit;
  const EPS = 1e-7;
  if (mode === 'DOWN') return Math.floor(q + EPS) * unit;
  if (mode === 'UP') return Math.ceil(q - EPS) * unit;
  return Math.round(q + EPS) * unit;
}

const isoDay = (d) => new Date(d).toISOString().slice(0, 10);

// تاريخ تقويمي فقط: بدون أي timezone (birthDate متخزن UTC midnight)
function referenceDate({ year, month }, ref = 'PERIOD_END', fiscalStartMonth = 1) {
  if (ref === 'PERIOD_START') return new Date(Date.UTC(year, month - 1, 1));
  if (ref === 'YEAR_START') {
    const y = month >= fiscalStartMonth ? year : year - 1;
    return new Date(Date.UTC(y, fiscalStartMonth - 1, 1));
  }
  return new Date(Date.UTC(year, month, 0));
}

function ageAt(birthDate, at) {
  const b = new Date(birthDate);
  let age = at.getUTCFullYear() - b.getUTCFullYear();
  const m = at.getUTCMonth() - b.getUTCMonth();
  if (m < 0 || (m === 0 && at.getUTCDate() < b.getUTCDate())) age--;
  return age;
}

const need = (value, code, message) => {
  if (value === undefined || value === null || value === '') throw new StatutoryError(code, message);
  return value;
};

/**
 * when: { ageMin, ageMax (شاملين), nationalityIn, nationalityNotIn,
 *         firstInsuredFrom, firstInsuredTo ('YYYY-MM-DD'), tagsAny, tagsNone }
 * أي معلومة مطلوبة للشرط وناقصة → error (مش تخطي صامت).
 */
function matches(when, facts, at) {
  if (!when) return true;
  if (when.ageMin != null || when.ageMax != null) {
    const age = ageAt(need(facts.birthDate, 'MISSING_BIRTH_DATE', 'Birth date is required'), at);
    if (when.ageMin != null && age < when.ageMin) return false;
    if (when.ageMax != null && age > when.ageMax) return false;
  }
  if (when.nationalityIn?.length || when.nationalityNotIn?.length) {
    const nat = need(facts.nationality, 'MISSING_NATIONALITY', 'Nationality is required');
    if (when.nationalityIn?.length && !when.nationalityIn.includes(nat)) return false;
    if (when.nationalityNotIn?.includes(nat)) return false;
  }
  if (when.firstInsuredFrom || when.firstInsuredTo) {
    const d = isoDay(need(facts.firstInsuredAt, 'MISSING_FIRST_INSURED_DATE', 'First insurance registration date is required'));
    if (when.firstInsuredFrom && d < when.firstInsuredFrom) return false;
    if (when.firstInsuredTo && d > when.firstInsuredTo) return false;
  }
  const tags = facts.tags || [];
  if (when.tagsAny?.length && !when.tagsAny.some((t) => tags.includes(t))) return false;
  if (when.tagsNone?.some((t) => tags.includes(t))) return false;
  return true;
}

/**
 * الوعاء (بالقروش).
 * earnings: { baseSalary, attendanceDeductions, overtime, bonus, allowances: calcAllowances().breakdown }
 * treatmentKey: 'taxTreatment' | 'insuranceTreatment'
 */
function buildBaseCents(earnings, config = {}, treatmentKey) {
  const on = (k) => config[k] !== false;
  let total = 0;
  if (on('basic')) {
    total += toCents(earnings.baseSalary);
    if (on('attendanceDeductions')) total -= toCents(earnings.attendanceDeductions);
  }
  if (on('overtime')) total += toCents(earnings.overtime);
  if (on('bonus')) total += toCents(earnings.bonus);

  for (const line of earnings.allowances || []) {
    const t = line[treatmentKey] || 'COUNTRY_RULE';
    const included = t === 'SUBJECT' ? true
      : t === 'EXEMPT' ? false
      : config.allowanceCodes?.[line.code] ?? on('allowances');
    if (included) total += toCents(line.amount);
  }
  return Math.max(0, total);
}

module.exports = {
  StatutoryError, toCents, fromCents, roundCents, referenceDate, ageAt, need, matches, buildBaseCents,
};