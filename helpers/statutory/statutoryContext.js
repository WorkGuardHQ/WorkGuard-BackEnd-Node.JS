const StatutoryScheme = require('../../models/StatutoryScheme');
const StatutoryAssignment = require('../../models/StatutoryAssignment');
const User = require('../../models/User');

const Profile = require('../../models/EmployeeStatutoryProfile');
const PayrollRun = require('../../models/PayrollRun');
const { toYM } = require('../allowances/allowanceShared');
const { normalizeDay } = require('../normalizeDay');
const { calcStatutory } = require('./calcStatutory');
const { StatutoryError, toCents, fromCents } = require('./statutoryShared');


const USER_TAGS = ['FULL_TIME', 'PART_TIME', 'TEMPORARY', 'DISABLED'];
const buildTags = (profileTags = [], u) => [
  ...profileTags.filter((t) => !USER_TAGS.includes(t)),
  u?.employmentType || 'FULL_TIME',
  ...(u?.hasDisability ? ['DISABLED'] : []),
];


const empty = (warnings = []) => ({
  employeeTotal: 0, employerTotal: 0, insurance: [], tax: null,
  codes: [], ytd: null, warnings, stale: false,
});

const effective = (doc, ym) => doc && (doc.toYM == null || doc.toYM >= ym);

async function loadStatutoryContext({ tenantId, year, month }) {
  const ym = toYM(year, month);
  const ctx = { ym, year: Number(year), month: Number(month), assignments: new Map(), schemes: new Map(), enabled: {} };
  if (!tenantId) return ctx;

  const rows = await StatutoryAssignment.find({ tenantId, active: true, fromYM: { $lte: ym } })
    .sort({ fromYM: -1 }).lean();
  if (!rows.length) return ctx;

  for (const a of rows) {
    const key = `${a.kind}|${a.scopeKey}`;
    if (!ctx.assignments.has(key)) ctx.assignments.set(key, a);
  }
  for (const a of ctx.assignments.values())
    if (effective(a, ym) && !a.excluded) ctx.enabled[a.kind] = true;

  const schemes = await StatutoryScheme.find({ tenantId, active: true, fromYM: { $lte: ym } })
    .sort({ fromYM: -1 }).lean();
  for (const s of schemes)
    if (!ctx.schemes.has(s.code)) ctx.schemes.set(s.code, { ...s, version: s.fromYM });

  return ctx;
}

function resolveAssignment(ctx, kind, user) {
  const branch = user.payrollBranch || user.branches?.[0];
  for (const key of [`user:${user._id}`, branch && `branch:${branch}`, 'global']) {
    if (!key) continue;
    const a = ctx.assignments.get(`${kind}|${key}`);
    if (effective(a, ctx.ym)) return a;
  }
  return null;
}

function schemeFor(ctx, kind, code) {
  const s = ctx.schemes.get(code);
  if (!s || s.kind !== kind || !effective(s, ctx.ym))
    throw new StatutoryError('SCHEME_NOT_EFFECTIVE', `Scheme ${code} is not effective for this period`);
  return s;
}

async function buildYtd({ ctx, tenantId, user, scheme, profile }) {
  const start = scheme.rules.fiscalStartMonth || 1;
  const { year, month } = ctx;
  const elapsedBefore = (month - start + 12) % 12;
  const startYear = month >= start ? year : year - 1;
  const startIdx = startYear * 12 + start - 1;
  const currentIdx = year * 12 + month - 1;

  const runs = await PayrollRun.find({
    tenantId, user: user._id, status: 'approved',
    'statutory.tax.schemeCode': scheme.code,
    'period.year': { $in: [startYear, year] },
  }).select('period statutory.tax').lean();

  const prior = runs.filter((r) => {
    const i = r.period.year * 12 + r.period.month - 1;
    return i >= startIdx && i < currentIdx;
  });

  const opening = profile?.openingBalances?.find(
    (o) => o.schemeCode === scheme.code && o.fiscalStartYM === toYM(startYear, start));

  // تاريخ التعيين instant حقيقي → يتحول ليوم محلي بتوقيته المحفوظ
  let beforeHire = 0;
  const hired = user.originalEmploymentStartDate || user.employmentStartDate;
  if (hired) {
    const tz = user.employmentHistory?.[0]?.startTimezoneSnapshot || user.workTimezone || 'UTC';
    const day = normalizeDay(hired, tz);
    const hiredIdx = day.getUTCFullYear() * 12 + day.getUTCMonth();
    beforeHire = Math.min(Math.max(hiredIdx - startIdx, 0), elapsedBefore);
  }

  const completed = prior.length + (opening?.months || 0);
  if (completed !== elapsedBefore - beforeHire)
    throw new StatutoryError('INCOMPLETE_YTD',
      `${scheme.code}: expected ${elapsedBefore - beforeHire} previous month(s), found ${completed}. Approve earlier months or set opening balances.`);

  const sum = (key, openingValue) => fromCents(
    prior.reduce((s, r) => s + toCents(r.statutory.tax[key]), toCents(openingValue)));

  return {
    months: scheme.rules.cumulativeMonths === 'EMPLOYED' ? completed : completed + beforeHire,
    employedMonths: completed,
    taxable: sum('monthTaxable', opening?.taxable),
    tax: sum('amount', opening?.tax),
  };
}

async function applyStatutory({ ctx, tenantId, user, earnings, employmentRatio }) {
  if (!ctx.enabled.INSURANCE && !ctx.enabled.TAX) return empty();

  const ins = resolveAssignment(ctx, 'INSURANCE', user);
  const taxA = resolveAssignment(ctx, 'TAX', user);

  const warnings = [];
  if (!ins && ctx.enabled.INSURANCE) warnings.push('INSURANCE_NOT_ASSIGNED');
  if (!taxA && ctx.enabled.TAX) warnings.push('TAX_NOT_ASSIGNED');

  const insCodes = ins && !ins.excluded ? ins.schemeCodes : [];
  const taxCode = taxA && !taxA.excluded ? taxA.schemeCodes[0] : null;
  if (!insCodes.length && !taxCode) return empty(warnings);

  const insuranceSchemes = insCodes.map((c) => schemeFor(ctx, 'INSURANCE', c));
  const taxScheme = taxCode ? schemeFor(ctx, 'TAX', taxCode) : null;
  const profile = await Profile.findOne({ tenantId, user: user._id }).lean();

  const flags = await User.findOne({ _id: user._id, tenantId }).select('employmentType +hasDisability').lean();

  const declaredWages = {};
  const history = [...(profile?.declaredWages || [])].sort((a, b) => b.fromYM - a.fromYM);
  for (const w of history)
    if (w.fromYM <= ctx.ym && declaredWages[w.schemeCode] === undefined) declaredWages[w.schemeCode] = w.amount;

  const ytd = taxScheme?.rules.method === 'CUMULATIVE'
    ? await buildYtd({ ctx, tenantId, user, scheme: taxScheme, profile })
    : null;

  const result = calcStatutory({
    earnings, employmentRatio, insuranceSchemes, taxScheme, ytd,
    period: { year: ctx.year, month: ctx.month },
    currency: user.currency,
    facts: {
      birthDate: user.birthDate,
      nationality: user.nationality,
      firstInsuredAt: profile?.firstInsuredAt,
    //   tags: profile?.tags || [],
      tags: buildTags(profile?.tags, flags),

      declaredWages,
    },
  });

  return {
    ...result, ytd, warnings, stale: false,
    codes: [...insCodes, ...(taxCode ? [taxCode] : [])],
  };
}

module.exports = { loadStatutoryContext, applyStatutory , resolveAssignment};