// Pure — بدون DB وبدون timezone.
const { partialMonthFactor } = require('../payroll/partialMonthFactor');
const {
  StatutoryError, toCents, fromCents, roundCents, referenceDate, need, matches, buildBaseCents,
} = require('./statutoryShared');

const assertCurrency = (scheme, currency) => {
  if (scheme.currency !== currency)
    throw new StatutoryError('CURRENCY_MISMATCH', `${scheme.code}: scheme currency ${scheme.currency} != employee currency ${currency}`);
};

/* ───────────── Social insurance ───────────── */
function calcInsuranceScheme(scheme, { earnings, facts, period, employmentRatio }) {
  const r = scheme.rules;
  const at = referenceDate(period, r.ageReference);

  const matched = new Map();
  for (const c of r.components) {
    if (!matches(c.when, facts, at)) continue;
    if (matched.has(c.code))
      throw new StatutoryError('AMBIGUOUS_COMPONENT', `${scheme.code}: more than one "${c.code}" rule matches`);
    matched.set(c.code, c);
  }
  if (!matched.size || employmentRatio <= 0) return [];

  const factor = partialMonthFactor(r, employmentRatio);
  if (factor === 0) return [];

  const declared = r.wageSource === 'DECLARED';
  const wage = declared
    ? Math.round(toCents(need(facts.declaredWages?.[scheme.code], 'MISSING_DECLARED_WAGE',
        `${scheme.code}: declared insurable wage is required`)) * factor)
    : buildBaseCents(earnings, r.base, 'insuranceTreatment');
  if (wage <= 0) return [];

  return [...matched.values()].map((c) => {
    const min = c.minWage ?? r.minWage;
    const max = c.maxWage ?? r.maxWage;
    let base = wage;
    if (min != null) base = Math.max(base, Math.round(toCents(min) * factor));
    if (max != null) base = Math.min(base, Math.round(toCents(max) * factor));

    const share = (rate = 0, fixed = 0) =>
      roundCents((base * rate) / 100 + toCents(fixed) * factor, r.rounding);

    return {
        schemeId: scheme._id,
      schemeCode: scheme.code, schemeVersion: scheme.version,
      code: c.code, name: c.name,
      base: fromCents(base),
      employeeRate: c.employeeRate || 0, employerRate: c.employerRate || 0,
      employee: fromCents(share(c.employeeRate, c.employeeFixed)),
      employer: fromCents(share(c.employerRate, c.employerFixed)),
      deductibleFromTax: c.deductibleFromTax === true,
    };
  });
}

/* ───────────── Income tax ───────────── */
function progressiveCents(amount, brackets) {
  let tax = 0;
  let prev = 0;
  for (let i = 0; i < brackets.length; i++) {
    const { upTo, rate } = brackets[i];
    const last = i === brackets.length - 1;
    const top = upTo == null ? Infinity : toCents(upTo);
    if (top <= prev || (last !== (upTo == null)) || !(rate >= 0 && rate <= 100))
      throw new StatutoryError('INVALID_BRACKETS', 'Brackets must be ascending and end with an open bracket');
    if (amount > prev) tax += ((Math.min(amount, top) - prev) * rate) / 100;
    prev = top;
  }
  return tax;
}

// أول set حدّه (upToIncome) يستوعب الدخل الخاضع؛ لازم آخر set يكون مفتوح
function pickBrackets(bracketSets, taxable) {
  const set = bracketSets.find((s) => s.upToIncome == null || taxable <= toCents(s.upToIncome));
  if (!set) throw new StatutoryError('INVALID_BRACKETS', 'No bracket set covers this income');
  return set.brackets;
}

const sumMatching = (list, facts, at) =>
  (list || []).reduce((s, x) => (matches(x.when, facts, at) ? s + toCents(x.amount) : s), 0);

/**
 * PERIODIC   : الشرائح والإعفاءات شهرية.
 * ANNUALIZED : سنوية، الشهر × 12 ثم الضريبة ÷ 12.
 * CUMULATIVE : سنوية، تراكمي على السنة المالية. ytd = { months, employedMonths, taxable, tax }
 *              (الشهور السابقة فقط؛ taxable قبل الإعفاءات).
 */
function calcTax(scheme, { earnings, facts, period, insuranceDeductibleCents, ytd }) {
  const r = scheme.rules;
  const fiscalStart = r.fiscalStartMonth || 1;
  const at = referenceDate(period, r.ageReference, fiscalStart);

  const monthTaxable = Math.max(
    0, buildBaseCents(earnings, r.base, 'taxTreatment') - insuranceDeductibleCents);
  const exemption = sumMatching(r.exemptions, facts, at);
  const credit = sumMatching(r.credits, facts, at);

  const taxOn = (gross) => {
    const taxable = roundCents(Math.max(0, gross - exemption), { mode: 'DOWN', unit: r.taxableRoundingUnit || 1 });
    return { taxable, tax: Math.max(0, progressiveCents(taxable, pickBrackets(r.bracketSets, taxable)) - credit) };
  };

  let due;
  let detail;
  if (r.method === 'PERIODIC') {
    detail = taxOn(monthTaxable);
    due = detail.tax;
  } else if (r.method === 'ANNUALIZED') {
    detail = taxOn(monthTaxable * 12);
    due = detail.tax / 12;
  } else if (r.method === 'CUMULATIVE') {
    need(ytd, 'MISSING_YTD', `${scheme.code}: year-to-date figures are required`);
    const elapsed = ((period.month - fiscalStart + 12) % 12) + 1;
    const months = r.cumulativeMonths === 'EMPLOYED' ? (ytd.employedMonths || 0) + 1 : elapsed;
    // شهر سابق ناقص = ضريبة غلط
    if ((ytd.months || 0) !== (r.cumulativeMonths === 'EMPLOYED' ? ytd.employedMonths || 0 : elapsed - 1))
      throw new StatutoryError('INCOMPLETE_YTD', `${scheme.code}: previous months of the fiscal year are missing`);
    const cumulative = toCents(ytd.taxable) + monthTaxable;
    detail = taxOn(Math.round((cumulative * 12) / months));
    due = (detail.tax * months) / 12 - toCents(ytd.tax);
    if (!r.allowRefund) due = Math.max(0, due);
  } else {
    throw new StatutoryError('INVALID_METHOD', `${scheme.code}: unknown tax method`);
  }

  const sign = due < 0 ? -1 : 1;

  return {
    schemeId: scheme._id,
    schemeCode: scheme.code, schemeVersion: scheme.version, method: r.method,
    monthTaxable: fromCents(monthTaxable),
    computedTaxable: fromCents(detail.taxable),
    exemption: fromCents(exemption), credit: fromCents(credit),
    amount: fromCents(sign * roundCents(Math.abs(due), r.rounding)),
  };
}

/* ───────────── Orchestrator ───────────── */
function calcStatutory({
  earnings, facts = {}, period, currency, employmentRatio = 1,
  insuranceSchemes = [], taxScheme = null, ytd = null,
}) {
  insuranceSchemes.forEach((s) => assertCurrency(s, currency));
  if (taxScheme) assertCurrency(taxScheme, currency);

  const ctx = { earnings, facts, period, employmentRatio };
  const insurance = insuranceSchemes.flatMap((s) => calcInsuranceScheme(s, ctx));

  const sum = (rows, key) => rows.reduce((s, x) => s + toCents(x[key]), 0);
  const tax = taxScheme
    ? calcTax(taxScheme, {
        ...ctx, ytd,
        insuranceDeductibleCents: sum(insurance.filter((l) => l.deductibleFromTax), 'employee'),
      })
    : null;

  return {
    insurance,
    tax,
    employeeTotal: fromCents(sum(insurance, 'employee') + toCents(tax?.amount)),
    employerTotal: fromCents(sum(insurance, 'employer')),
  };
}

module.exports = { calcStatutory, calcInsuranceScheme, calcTax, progressiveCents };