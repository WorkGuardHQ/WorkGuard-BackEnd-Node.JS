const mongoose = require('mongoose');
const Scheme = require('../models/StatutoryScheme');
const Assignment = require('../models/StatutoryAssignment');
const Profile = require('../models/EmployeeStatutoryProfile');
const PayrollRun = require('../models/PayrollRun');
const Branch = require('../models/Branch');
const User = require('../models/User');
const Log = require('../models/Log');
const v = require('../validators/statutory.validator');
const { buildScopeKey, splitYM } = require('../helpers/allowances/allowanceShared');

const Department = require('../models/Department');

const { loadStatutoryContext, resolveAssignment } = require('../helpers/statutory/statutoryContext');
const { calcStatutory } = require('../helpers/statutory/calcStatutory');
const { toCents, fromCents } = require('../helpers/statutory/statutoryShared');
const generateStatutoryExcel = require('../helpers/reports/excel/payroll/generateStatutoryExcel');

const KINDS = ['INSURANCE', 'TAX'];
const listFilter = (req) => {
  const { kind, scope, status = 'active', q } = req.query;
  const f = { tenantId: req.tenantId };
  if (status !== 'all') f.active = status !== 'cancelled';
  if (KINDS.includes(kind)) f.kind = kind;
  if (['global', 'branch', 'user'].includes(scope)) f.scope = scope;
  if (typeof q === 'string' && q.trim()) {
    const rx = { $regex: q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    f.$or = [{ code: rx }, { name: rx }];
  }
  return f;
};



const httpError = (status, message) => Object.assign(new Error(message), { status });
const isId = (id) => mongoose.Types.ObjectId.isValid(id);

const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    if (err.name === 'StatutoryError') return res.status(400).json({ code: err.code, message: err.message });
    if (err.code === 11000) return res.status(409).json({ message: 'A version with the same start month already exists' });
    console.error('[Statutory]', err);
    res.status(500).json({ message: 'Statutory operation failed' });
  }
};

const fromPeriod = (ymValue) => {
  const { year, month } = splitYM(ymValue);
  return { $or: [{ 'period.year': { $gt: year } }, { 'period.year': year, 'period.month': { $gte: month } }] };
};

const cancelFields = (userId) => ({ active: false, cancelledAt: new Date(), cancelledBy: userId });
const historyFilter = (req) => ({ tenantId: req.tenantId, ...(req.query.history === 'true' ? {} : { active: true }) });

// يأرشف النسخة اللي بنفس البداية (لو موجودة) وينشئ الجديدة
async function supersede(Model, match, data, userId) {
  const session = await mongoose.startSession();
  try {
    let doc;
    await session.withTransaction(async () => {
      await Model.updateOne({ ...match, active: true }, { $set: cancelFields(userId) }, { session });
      [doc] = await Model.create([data], { session });
    });
    return doc;
  } finally { await session.endSession(); }
}
async function assertNotLocked(tenantId, ymValue, extra = {}) {
  if (await PayrollRun.exists({ tenantId, status: 'approved', ...extra, ...fromPeriod(ymValue) }))
    throw httpError(409, 'Payroll is already approved for this period. Choose a later start month.');
}

// الـ drafts المتأثرة لازم يتعملها regenerate قبل الاعتماد
const markDraftsStale = (tenantId, ymValue, extra = {}) =>
  PayrollRun.updateMany(
    { tenantId, status: 'draft', ...extra, ...fromPeriod(ymValue) },
    { $set: { 'statutory.stale': true } });

const scopeFilter = ({ scope, scopeId }) =>
  scope === 'user' ? { user: scopeId } : scope === 'branch' ? { payrollBranch: scopeId } : {};

const audit = (req, action, metadata) =>
  Log.create({ tenantId: req.tenantId, userId: req.user._id, action, status: 'success', metadata }).catch(() => {});


async function paged(Model, req, filter, sort) {
  const query = Model.find(filter).sort(sort).populate('createdBy cancelledBy', 'name');
  if (!req.query.page) return { data: await query.lean() };
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 50);
  const [data, total] = await Promise.all([
    query.skip((page - 1) * limit).limit(limit).lean(), Model.countDocuments(filter)]);
  return { data, pagination: { page, total, pages: Math.max(1, Math.ceil(total / limit)) } };
}

exports.listSchemes = handle(async (req, res) => {
  res.json(await paged(Scheme, req, listFilter(req), { code: 1, fromYM: -1, createdAt: -1 }));
});

exports.createScheme = handle(async (req, res) => {
  const data = v.scheme(req.body);
  const tenantId = req.tenantId;
  const other = await Scheme.findOne({ tenantId, code: data.code, active: true }).select('kind').lean();
  if (other && other.kind !== data.kind) throw httpError(409, 'This code is used by another scheme kind');
  const extra = { 'statutory.codes': data.code };
  await assertNotLocked(tenantId, data.fromYM, extra);
  await markDraftsStale(tenantId, data.fromYM, extra);
//   const doc = await Scheme.create({ ...data, tenantId, createdBy: req.user._id });

const doc = await supersede(Scheme, { tenantId, code: data.code, fromYM: data.fromYM },
  { ...data, tenantId, createdBy: req.user._id }, req.user._id);

  audit(req, 'createStatutoryScheme', { id: doc._id, code: doc.code, fromYM: doc.fromYM });
  res.status(201).json({ data: doc });
});

exports.cancelScheme = handle(async (req, res) => {
  if (!isId(req.params.id)) throw httpError(400, 'Invalid id');
  const tenantId = req.tenantId;
  const doc = await Scheme.findOne({ _id: req.params.id, tenantId, active: true });
  if (!doc) throw httpError(404, 'Scheme not found');
  const extra = { 'statutory.codes': doc.code };
  await assertNotLocked(tenantId, doc.fromYM, extra);
  const hasOther = await Scheme.exists({ tenantId, code: doc.code, active: true, _id: { $ne: doc._id } });
  if (!hasOther && await Assignment.exists({ tenantId, active: true, schemeCodes: doc.code }))
    throw httpError(409, 'Scheme is assigned. Cancel its assignments first.');
  await markDraftsStale(tenantId, doc.fromYM, extra);
  await Scheme.updateOne({ _id: doc._id, tenantId },
    // { $set: { active: false } }
    { $set: cancelFields(req.user._id) }
    );
  audit(req, 'cancelStatutoryScheme', { id: doc._id, code: doc.code });
  res.json({ message: 'Cancelled' });
});

exports.listAssignments = handle(async (req, res) => {
  const tenantId = req.tenantId;
  const out = await paged(Assignment, req, listFilter(req), { fromYM: -1, createdAt: -1 });
  const ids = (s) => out.data.filter((r) => r.scope === s).map((r) => r.scopeId);
  const [branches, users] = await Promise.all([
    Branch.find({ tenantId, _id: { $in: ids('branch') } }).select('name').lean(),
    User.find({ tenantId, _id: { $in: ids('user') } }).select('name').lean(),
  ]);
  const names = new Map([...branches, ...users].map((d) => [String(d._id), d.name]));
  out.data = out.data.map((r) => ({ ...r, scopeName: names.get(String(r.scopeId)) || null }));
  res.json(out);
});

exports.lookupScheme = handle(async (req, res) => {
  const { id, code } = req.query;
  const doc = isId(id)
    ? await Scheme.findOne({ _id: id, tenantId: req.tenantId }).lean()
    : await Scheme.findOne({ tenantId: req.tenantId, code: String(code), active: true,
        fromYM: { $lte: Number(req.query.ym) || 999999 } }).sort({ fromYM: -1 }).lean();
  if (!doc) throw httpError(404, 'Scheme not found');
  res.json({ data: doc });
});


// ما المطبق على الموظف في شهر معين ومن أين
exports.effective = handle(async (req, res) => {
  const { userId } = req.params;
  if (!isId(userId)) throw httpError(400, 'Invalid userId');
  const now = new Date();
  const year = Number(req.query.year) || now.getUTCFullYear();
  const month = Number(req.query.month) || now.getUTCMonth() + 1;
  const user = await User.findOne({ _id: userId, tenantId: req.tenantId }).select('payrollBranch branches').lean();
  if (!user) throw httpError(404, 'User not found');
  const ctx = await loadStatutoryContext({ tenantId: req.tenantId, year, month });

  res.json({ data: KINDS.map((kind) => {
    const a = resolveAssignment(ctx, kind, user);
    return { kind, source: a?.scope || null, excluded: !!a?.excluded,
      schemes: (a && !a.excluded ? a.schemeCodes : []).map((code) => {
        const s = ctx.schemes.get(code);
        return { code, name: s?.name || code, schemeId: s?._id || null };
      }) };
  }) });
});


// حاسبة اختبار: لا تحفظ أي شيء
exports.simulate = handle(async (req, res) => {
  const b = req.body || {};
  const year = Number(b.year); const month = Number(b.month);
  if (!Number.isInteger(year) || !(month >= 1 && month <= 12)) throw httpError(400, 'Choose the month');
  const codes = Array.isArray(b.codes) ? b.codes.map(String) : [];
  if (!codes.length) throw httpError(400, 'Choose a scheme');
  const money = (v) => {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, 'Invalid amount');
    return n;
  };

  const ym = year * 100 + month;
  const schemes = await Promise.all(codes.map(async (code) => {
    const s = await Scheme.findOne({ tenantId: req.tenantId, code, active: true, fromYM: { $lte: ym } })
      .sort({ fromYM: -1 }).lean();
    if (!s || (s.toYM != null && s.toYM < ym)) throw httpError(400, `Scheme ${code} is not effective`);
    return { ...s, version: s.fromYM };
  }));
  const insuranceSchemes = schemes.filter((s) => s.kind === 'INSURANCE');
  const taxes = schemes.filter((s) => s.kind === 'TAX');
  if (taxes.length > 1) throw httpError(400, 'Choose one tax scheme only');
  const taxScheme = taxes[0] || null;

  const declared = b.declaredWage
    ? Object.fromEntries(insuranceSchemes.map((s) => [s.code, money(b.declaredWage)])) : {};
  const input = {
    insuranceSchemes, taxScheme, currency: schemes[0].currency,
    earnings: {
      baseSalary: money(b.baseSalary), attendanceDeductions: money(b.attendanceDeductions),
      overtime: money(b.overtime), bonus: money(b.bonus),
      allowances: [{ code: 'TEST', amount: money(b.allowances) }],
    },
    facts: { birthDate: b.birthDate || null, nationality: b.nationality || null,
      firstInsuredAt: b.firstInsuredAt || null, tags: Array.isArray(b.tags) ? b.tags : [],
      declaredWages: declared },
  };

  // التراكمي: يفترض ثبات نفس الأرقام من أول السنة المالية
  const start = taxScheme?.rules.fiscalStartMonth || 1;
  const previous = taxScheme?.rules.method === 'CUMULATIVE' ? (month - start + 12) % 12 : 0;
  let taxable = 0; let paid = 0; let result;
  for (let i = 0; i <= previous; i++) {
    const idx = year * 12 + month - 1 - previous + i;
    result = calcStatutory({ ...input,
      period: { year: Math.floor(idx / 12), month: (idx % 12) + 1 },
      ytd: { months: i, employedMonths: i, taxable: fromCents(taxable), tax: fromCents(paid) } });
    taxable += toCents(result.tax?.monthTaxable);
    paid += toCents(result.tax?.amount);
  }
  const e = input.earnings;
  const gross = e.baseSalary - e.attendanceDeductions + e.overtime + e.bonus + e.allowances[0].amount;
  res.json({ data: { ...result, currency: input.currency,
    gross: fromCents(toCents(gross)), net: fromCents(toCents(gross) - toCents(result.employeeTotal)) } });
});



function reportQuery(req) {
  const year = Number(req.query.year);
  const month = req.query.month ? Number(req.query.month) : null;
  if (!Number.isInteger(year) || (month !== null && !(month >= 1 && month <= 12))) throw httpError(400, 'Invalid period');
  const oid = (v) => {
    if (!isId(v)) throw httpError(400, 'Invalid filter');
    return new mongoose.Types.ObjectId(String(v));
  };
  const { userId, branchId, departmentId } = req.query;
  return { year, month, match: {
    tenantId: oid(req.tenantId), status: 'approved', 'period.year': year, 'statutory.codes.0': { $exists: true },
    ...(month ? { 'period.month': month } : {}),
    ...(userId ? { user: oid(userId) } : {}),
    ...(branchId ? { payrollBranch: oid(branchId) } : {}),
    ...(departmentId ? { 'employeeSnapshot.departments._id': oid(departmentId) } : {}),
  } };
}

exports.report = handle(async (req, res) => {
  const { match } = reportQuery(req);
  const rows = await PayrollRun.aggregate([
    { $match: match },
    { $project: { user: 1, currency: 1, lines: { $concatArrays: [
      { $ifNull: ['$statutory.insurance', []] },
      { $cond: [{ $ne: [{ $ifNull: ['$statutory.tax', null] }, null] },
        [{ schemeCode: '$statutory.tax.schemeCode', code: 'TAX', name: 'Income tax',
           employee: '$statutory.tax.amount', employer: 0 }], []] },
    ] } } },
    { $unwind: '$lines' },
    { $group: {
      _id: { currency: '$currency', scheme: '$lines.schemeCode', code: '$lines.code' },
      name: { $first: '$lines.name' }, users: { $addToSet: '$user' },
      employee: { $sum: '$lines.employee' }, employer: { $sum: '$lines.employer' },
    } },
    { $sort: { '_id.currency': 1, '_id.scheme': 1, '_id.code': 1 } },
  ]);
  const r2 = (n) => Math.round(n * 100) / 100;
  res.json({ data: rows.map((r) => ({ ...r._id, name: r.name, employees: r.users.length,
    employee: r2(r.employee), employer: r2(r.employer) })) });
});

exports.exportReport = handle(async (req, res) => {
  const { year, month, match } = reportQuery(req);
  const tenantId = req.tenantId;
  const runs = await PayrollRun.find(match)
    .select('user period currency employeeSnapshot.name statutory').sort({ 'period.month': 1 }).lean();
  if (!runs.length) throw httpError(404, 'No approved data for these filters');

  const { userId, branchId, departmentId } = req.query;
  const [users, branch, dept] = await Promise.all([
    User.find({ tenantId, _id: { $in: runs.map((r) => r.user) } }).select('employeeCode').lean(),
    branchId ? Branch.findOne({ _id: branchId, tenantId }).select('name').lean() : null,
    departmentId ? Department.findOne({ _id: departmentId, tenantId }).select('name').lean() : null,
  ]);
  const scope = [
    ['Period', month ? `${month}/${year}` : String(year)],
    ['Payroll branch', branch?.name || 'All'],
    ['Department', dept?.name || 'All'],
    ['Employee', userId ? runs[0].employeeSnapshot?.name || '—' : 'All'],
  ];
  const buffer = await generateStatutoryExcel(runs,
    new Map(users.map((u) => [String(u._id), u.employeeCode])), scope[0][1], scope);
  audit(req, 'exportStatutoryReport', { year, month, userId, branchId, departmentId });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="tax_insurance_${year}${month ? `-${month}` : ''}.xlsx"` });
  res.end(Buffer.from(buffer));
});

// exports.exportReport = handle(async (req, res) => {
//   const year = Number(req.query.year);
//   const month = req.query.month ? Number(req.query.month) : null;
//   if (!Number.isInteger(year) || (month !== null && !(month >= 1 && month <= 12))) throw httpError(400, 'Invalid period');
//   const runs = await PayrollRun.find({
//     tenantId: req.tenantId, status: 'approved', 'period.year': year,
//     ...(month ? { 'period.month': month } : {}), 'statutory.codes.0': { $exists: true },
//   }).select('user period currency employeeSnapshot.name statutory').sort({ 'period.month': 1 }).lean();
//   if (!runs.length) throw httpError(404, 'No approved data for this period');
//   const users = await User.find({ tenantId: req.tenantId, _id: { $in: runs.map((r) => r.user) } })
//     .select('employeeCode').lean();
//   const buffer = await generateStatutoryExcel(runs,
//     new Map(users.map((u) => [String(u._id), u.employeeCode])), month ? `${month}/${year}` : String(year));
//   audit(req, 'exportStatutoryReport', { year, month });
//   res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
//     'Content-Disposition': `attachment; filename="tax_insurance_${year}${month ? `-${month}` : ''}.xlsx"` });
//   res.end(Buffer.from(buffer));
// });

// exports.report = handle(async (req, res) => {
//   const year = Number(req.query.year); const month = Number(req.query.month);
//   if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12)
//     throw httpError(400, 'Valid year and month are required');

//   const rows = await PayrollRun.aggregate([
//     { $match: {
//       tenantId: new mongoose.Types.ObjectId(String(req.tenantId)),
//       status: 'approved', 'period.year': year, 'period.month': month,
//       'statutory.codes.0': { $exists: true },
//     } },
//     { $project: { currency: 1, lines: { $concatArrays: [
//       { $ifNull: ['$statutory.insurance', []] },
//       { $cond: [
//         { $ne: [{ $ifNull: ['$statutory.tax', null] }, null] },
//         [{ schemeCode: '$statutory.tax.schemeCode', code: 'TAX', name: 'Income tax',
//            employee: '$statutory.tax.amount', employer: 0 }],
//         [],
//       ] },
//     ] } } },
//     { $unwind: '$lines' },
//     { $group: {
//       _id: { currency: '$currency', scheme: '$lines.schemeCode', code: '$lines.code' },
//       name: { $first: '$lines.name' }, employees: { $sum: 1 },
//       employee: { $sum: '$lines.employee' }, employer: { $sum: '$lines.employer' },
//     } },
//     { $sort: { '_id.currency': 1, '_id.scheme': 1, '_id.code': 1 } },
//   ]);

//   const r2 = (n) => Math.round(n * 100) / 100;
//   res.json({ data: rows.map((r) => ({ ...r._id, name: r.name, employees: r.employees,
//     employee: r2(r.employee), employer: r2(r.employer) })) });
// });

exports.createAssignment = handle(async (req, res) => {
  const data = v.assignment(req.body);
  const tenantId = req.tenantId;
  if (data.scope === 'branch' && !(await Branch.exists({ _id: data.scopeId, tenantId })))
    throw httpError(404, 'Branch not found');
  if (data.scope === 'user' && !(await User.exists({ _id: data.scopeId, tenantId })))
    throw httpError(404, 'User not found');

  for (const code of data.schemeCodes) {
    const s = await Scheme.findOne({ tenantId, code, kind: data.kind, active: true, fromYM: { $lte: data.fromYM } })
      .sort({ fromYM: -1 }).lean();
    if (!s || (s.toYM != null && s.toYM < data.fromYM))
      throw httpError(400, `Scheme ${code} is not effective at ${data.fromYM}`);
  }

  await assertNotLocked(tenantId, data.fromYM, scopeFilter(data));
  await markDraftsStale(tenantId, data.fromYM, scopeFilter(data));
//   const doc = await Assignment.create({ ...data, tenantId, scopeKey: buildScopeKey(data), createdBy: req.user._id });
const scopeKey = buildScopeKey(data);
const doc = await supersede(Assignment, { tenantId, kind: data.kind, scopeKey, fromYM: data.fromYM },
  { ...data, tenantId, scopeKey, createdBy: req.user._id }, req.user._id);


  audit(req, 'createStatutoryAssignment', { id: doc._id, scopeKey: doc.scopeKey, fromYM: doc.fromYM });
  res.status(201).json({ data: doc });
});

exports.cancelAssignment = handle(async (req, res) => {
  if (!isId(req.params.id)) throw httpError(400, 'Invalid id');
  const tenantId = req.tenantId;
  const doc = await Assignment.findOne({ _id: req.params.id, tenantId, active: true });
  if (!doc) throw httpError(404, 'Assignment not found');
  await assertNotLocked(tenantId, doc.fromYM, scopeFilter(doc));
  await markDraftsStale(tenantId, doc.fromYM, scopeFilter(doc));
  await Assignment.updateOne({ _id: doc._id, tenantId },
    // { $set: { active: false } }
{ $set: cancelFields(req.user._id) }
  );
  audit(req, 'cancelStatutoryAssignment', { id: doc._id });
  res.json({ message: 'Cancelled' });
});

exports.getProfile = handle(async (req, res) => {
  if (!isId(req.params.userId)) throw httpError(400, 'Invalid userId');
  res.json({ data: await Profile.findOne({ tenantId: req.tenantId, user: req.params.userId }).lean() });
});

// PUT = استبدال كامل للبروفايل
exports.saveProfile = handle(async (req, res) => {
  const { userId } = req.params;
  const tenantId = req.tenantId;
  if (!isId(userId)) throw httpError(400, 'Invalid userId');
  if (!(await User.exists({ _id: userId, tenantId }))) throw httpError(404, 'User not found');
  const data = v.profile(req.body);
  const prev = await Profile.findOne({ tenantId, user: userId }).lean();

  const changed = (a = [], b = [], keys) => {
    const k = (x) => keys.map((f) => x[f]).join('|');
    const A = new Set(a.map(k)); const B = new Set(b.map(k));
    return [...a.filter((x) => !B.has(k(x))), ...b.filter((x) => !A.has(k(x)))];
  };
  for (const w of changed(prev?.declaredWages, data.declaredWages, ['schemeCode', 'amount', 'fromYM']))
    await assertNotLocked(tenantId, w.fromYM, { user: userId, 'statutory.codes': w.schemeCode });
  for (const o of changed(prev?.openingBalances, data.openingBalances, ['schemeCode', 'fiscalStartYM', 'months', 'taxable', 'tax']))
    await assertNotLocked(tenantId, o.fiscalStartYM, { user: userId, 'statutory.codes': o.schemeCode });

  await PayrollRun.updateMany({ tenantId, user: userId, status: 'draft' }, { $set: { 'statutory.stale': true } });
  const doc = await Profile.findOneAndUpdate(
    { tenantId, user: userId }, { $set: data },
    { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
//   audit(req, 'updateStatutoryProfile', { targetUserId: userId });

  audit(req, 'updateStatutoryProfile', { targetUserId: userId, before: prev, after: data });
  res.json({ data: doc });
});


