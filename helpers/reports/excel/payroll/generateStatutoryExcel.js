const ExcelJS = require('exceljs');
const { fill, thinBorder } = require('../shared/styles');
const { NAVY } = require('../shared/constants');

function sheet(wb, name, headers, widths, rows, moneyFrom) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = widths.map((width) => ({ width }));
  ws.addRow(headers).eachCell((c) => {
    c.fill = fill(NAVY); c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.border = thinBorder();
  });
  rows.forEach((r) => {
    const row = ws.addRow(r);
    for (let i = moneyFrom; i <= headers.length; i++) row.getCell(i).numFmt = '#,##0.00';
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };
}

module.exports = async function generateStatutoryExcel(runs, codes, periodLabel,scope = []) {
  const detail = []; const totals = new Map();
  for (const run of runs) {
    const s = run.statutory;
    const lines = [...(s.insurance || []), ...(s.tax ? [{ schemeCode: s.tax.schemeCode, name: 'Income tax',
      base: s.tax.monthTaxable, employee: s.tax.amount, employer: 0 }] : [])];
    for (const l of lines) {
      detail.push([`${run.period.month}/${run.period.year}`, codes.get(String(run.user)) || '',
        run.employeeSnapshot?.name || '', run.currency, l.schemeCode, l.name, l.base, l.employee, l.employer]);
      const key = `${run.currency}|${l.schemeCode}|${l.name}`;
      const t = totals.get(key) || { row: [run.currency, l.schemeCode, l.name], e: 0, r: 0 };
      t.e += Math.round(l.employee * 100); t.r += Math.round(l.employer * 100);
      totals.set(key, t);
    }
  }
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkGuard';
  sheet(wb, `Summary ${periodLabel.replace('/', '-')}`, ['Currency', 'Scheme', 'Item', 'Employee share', 'Employer share', 'Total'],
    [12, 16, 28, 18, 18, 18],
    [...totals.values()].map((t) => [...t.row, t.e / 100, t.r / 100, (t.e + t.r) / 100]), 4);
  sheet(wb, 'Employees', ['Month', 'Code', 'Employee', 'Currency', 'Scheme', 'Item', 'Base', 'Employee share', 'Employer share'],
    [10, 14, 28, 10, 14, 24, 16, 16, 16], detail, 7);


    const info = wb.addWorksheet('Filters');
info.columns = [{ width: 18 }, { width: 36 }];
info.addRows(scope);

  return wb.xlsx.writeBuffer();
};