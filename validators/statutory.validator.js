const mongoose = require('mongoose');
const { isValidYM } = require('../helpers/allowances/allowanceShared');
const { normalizeCurrency } = require('../helpers/currency');
const { progressiveCents } = require('../helpers/statutory/calcStatutory');
const { StatutoryError } = require('../helpers/statutory/statutoryShared');

const fail = (m) => { throw new StatutoryError('VALIDATION', m); };
const CODE = /^[A-Z0-9_]{2,32}$/;

const oneOf = (v, list, d, name) => {
  const x = v ?? d;
  if (!list.includes(x)) fail(`${name} must be one of: ${list.join(', ')}`);
  return x;
};
const num = (v, name, { min = 0, max = 1e12, optional = false } = {}) => {
  if (v === undefined || v === null || v === '') return optional ? null : fail(`${name} is required`);
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) fail(`${name} is invalid`);
  return n;
};
const int = (v, name, o) => {
  const n = num(v, name, o);
  if (n !== null && !Number.isInteger(n)) fail(`${name} must be an integer`);
  return n;
};
const ym = (v, name, optional) => {
  if (optional && (v === undefined || v === null || v === '')) return null;
  return isValidYM(Number(v)) ? Number(v) : fail(`${name} must be YYYYMM`);
};
const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : fail('Expected an array'));
const strings = (v) => list(v).map((x) => String(x).trim().toUpperCase()).filter(Boolean);

function when(w) {
  if (!w) return undefined;
  const out = {};
  for (const k of ['ageMin', 'ageMax']) if (w[k] != null) out[k] = int(w[k], k, { max: 120 });
  for (const k of ['nationalityIn', 'nationalityNotIn', 'tagsAny', 'tagsNone'])
    if (w[k]?.length) out[k] = strings(w[k]);
  for (const k of ['firstInsuredFrom', 'firstInsuredTo'])
    if (w[k]) out[k] = /^\d{4}-\d{2}-\d{2}$/.test(w[k]) ? w[k] : fail(`${k} must be YYYY-MM-DD`);
  return out;
}

const rounding = (r = {}) => ({
  mode: oneOf(r.mode, ['HALF_UP', 'UP', 'DOWN'], 'HALF_UP', 'rounding.mode'),
  unit: int(r.unit ?? 1, 'rounding.unit', { min: 1 }),
});

function base(b = {}) {
  const out = {};
  for (const k of ['basic', 'allowances', 'overtime', 'bonus', 'attendanceDeductions']) out[k] = b[k] !== false;
  out.allowanceCodes = {};
  for (const [k, v] of Object.entries(b.allowanceCodes || {}))
    if (CODE.test(k)) out.allowanceCodes[k] = v === true;
  return out;
}

const limits = (x) => {
  const minWage = num(x.minWage, 'minWage', { optional: true });
  const maxWage = num(x.maxWage, 'maxWage', { optional: true });
  if (minWage !== null && maxWage !== null && minWage > maxWage) fail('minWage cannot exceed maxWage');
  return { minWage, maxWage };
};

function insuranceRules(r) {
  const components = list(r.components).map((c) => {
    const code = String(c.code || '').toUpperCase();
    if (!CODE.test(code)) fail('component.code is invalid');
    return {
      code, name: String(c.name || code).slice(0, 80),
      employeeRate: num(c.employeeRate ?? 0, 'employeeRate', { max: 100 }),
      employerRate: num(c.employerRate ?? 0, 'employerRate', { max: 100 }),
      employeeFixed: num(c.employeeFixed ?? 0, 'employeeFixed'),
      employerFixed: num(c.employerFixed ?? 0, 'employerFixed'),
      deductibleFromTax: c.deductibleFromTax === true,
      when: when(c.when),
      ...limits(c),
    };
  });
  if (!components.length) fail('At least one component is required');
  return {
    ageReference: oneOf(r.ageReference, ['PERIOD_START', 'PERIOD_END'], 'PERIOD_END', 'ageReference'),
    wageSource: oneOf(r.wageSource, ['ACTUAL', 'DECLARED'], 'ACTUAL', 'wageSource'),
    partialMonth: oneOf(r.partialMonth, ['prorate', 'none', 'full'], 'prorate', 'partialMonth'),
    rounding: rounding(r.rounding), base: base(r.base), components, ...limits(r),
  };
}

function taxRules(r) {
  const amounts = (v) => list(v).map((x) => ({ amount: num(x.amount, 'amount'), when: when(x.when) }));
  let prev = -1;
  const sets = list(r.bracketSets);
  if (!sets.length) fail('bracketSets is required');
  const bracketSets = sets.map((s, i) => {
    const upToIncome = num(s.upToIncome, 'upToIncome', { optional: true });
    if ((upToIncome === null) !== (i === sets.length - 1)) fail('Only the last bracket set must be open');
    if (upToIncome !== null && upToIncome <= prev) fail('bracket sets must be ascending');
    prev = upToIncome;
    const brackets = list(s.brackets).map((b) => ({
      upTo: num(b.upTo, 'upTo', { optional: true }), rate: num(b.rate, 'rate', { max: 100 }),
    }));
    if (!brackets.length) fail('brackets are required');
    progressiveCents(0, brackets); // يتحقق من الترتيب
    return { upToIncome, brackets };
  });
  return {
    method: oneOf(r.method, ['PERIODIC', 'ANNUALIZED', 'CUMULATIVE'], undefined, 'method'),
    ageReference: oneOf(r.ageReference, ['PERIOD_START', 'PERIOD_END', 'YEAR_START'], 'PERIOD_END', 'ageReference'),
    fiscalStartMonth: int(r.fiscalStartMonth ?? 1, 'fiscalStartMonth', { min: 1, max: 12 }),
    cumulativeMonths: oneOf(r.cumulativeMonths, ['FISCAL_ELAPSED', 'EMPLOYED'], 'FISCAL_ELAPSED', 'cumulativeMonths'),
    allowRefund: r.allowRefund === true,
    taxableRoundingUnit: int(r.taxableRoundingUnit ?? 1, 'taxableRoundingUnit', { min: 1 }),
    rounding: rounding(r.rounding), base: base(r.base),
    exemptions: amounts(r.exemptions), credits: amounts(r.credits), bracketSets,
  };
}

exports.scheme = (b = {}) => {
  const kind = oneOf(b.kind, ['INSURANCE', 'TAX'], undefined, 'kind');
  const code = String(b.code || '').trim().toUpperCase();
  if (!CODE.test(code)) fail('code must be 2-32 chars: A-Z 0-9 _');
  const name = String(b.name || '').trim().slice(0, 80) || fail('name is required');
  const currency = normalizeCurrency(b.currency) || fail('Invalid currency');
  const fromYM = ym(b.fromYM, 'fromYM');
  const toYM = ym(b.toYM, 'toYM', true);
  if (toYM !== null && toYM < fromYM) fail('toYM must be >= fromYM');
  return {
    kind, code, name, currency, fromYM, toYM,
    countryCode: b.countryCode ? String(b.countryCode).toUpperCase().slice(0, 2) : null,
    rules: kind === 'TAX' ? taxRules(b.rules || {}) : insuranceRules(b.rules || {}),
  };
};

exports.assignment = (b = {}) => {
  const kind = oneOf(b.kind, ['INSURANCE', 'TAX'], undefined, 'kind');
  const scope = oneOf(b.scope, ['global', 'branch', 'user'], undefined, 'scope');
  if (scope !== 'global' && !mongoose.Types.ObjectId.isValid(b.scopeId)) fail('scopeId is required');
  const excluded = b.excluded === true;
  const schemeCodes = excluded ? [] : [...new Set(strings(b.schemeCodes))];
  if (!excluded && !schemeCodes.length) fail('schemeCodes is required');
  if (kind === 'TAX' && schemeCodes.length > 1) fail('Only one tax scheme per assignment');
  const fromYM = ym(b.fromYM, 'fromYM');
  const toYM = ym(b.toYM, 'toYM', true);
  if (toYM !== null && toYM < fromYM) fail('toYM must be >= fromYM');
  return { kind, scope, scopeId: scope === 'global' ? null : b.scopeId, excluded, schemeCodes, fromYM, toYM };
};

exports.profile = (b = {}) => {
//   const nationality = b.nationality ? String(b.nationality).toUpperCase() : null;
//   if (nationality && !/^[A-Z]{2}$/.test(nationality)) fail('nationality must be ISO-2');
  let firstInsuredAt = null;
  if (b.firstInsuredAt) {
    const s = String(b.firstInsuredAt).slice(0, 10);
    firstInsuredAt = new Date(`${s}T00:00:00.000Z`);
    if (Number.isNaN(firstInsuredAt.getTime()) || firstInsuredAt.toISOString().slice(0, 10) !== s)
      fail('Invalid firstInsuredAt');
  }
  const code = (v) => (CODE.test(String(v)) ? String(v) : fail('Invalid schemeCode'));
  return {
  //  nationality, 
    
    firstInsuredAt, tags: strings(b.tags),
    declaredWages: list(b.declaredWages).map((w) => ({
      schemeCode: code(w.schemeCode), amount: num(w.amount, 'amount'), fromYM: ym(w.fromYM, 'fromYM'),
    })),
    openingBalances: list(b.openingBalances).map((o) => ({
      schemeCode: code(o.schemeCode), fiscalStartYM: ym(o.fiscalStartYM, 'fiscalStartYM'),
      months: int(o.months, 'months', { max: 11 }),
      taxable: num(o.taxable, 'taxable'), tax: num(o.tax, 'tax'),
    })),
  };
};