import ExcelJS from 'exceljs';
import { money } from './csv.util';

/** One row of the Sale sheet: one invoice at one GST rate. */
export interface GstrSaleRow {
  invoiceNo: string;
  customer: string;
  orderNo: string;
  gstin: string | null;
  invoiceDate: Date;
  invoiceValue: number;
  rate: number;
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
  cess: number;
  stateOfSupply: string;
  placeOfSupply: string;
  hsn: string;
  qty: number;
  uqc: string;
}

export interface GstrWorkbookInput {
  companyName: string;
  periodLabel: string;
  sales: GstrSaleRow[];
  /** Totals of credit notes (paid orders cancelled in the period). */
  creditNote: { taxable: number; igst: number; cgst: number; sgst: number };
}

export const SALE_HEADER = [
  'Invoice No.', 'Customer Name', 'Order number', 'GSTIN', 'Invoice Date', 'Invoice Value', 'Tax Rate(%)',
  'Taxable value', 'IGST', 'Central Tax', 'State Tax', 'Cess', 'State of supply', 'Place of Supply',
  'HSN CODE', 'QTY', 'UQC',
];
export const PURCHASE_HEADER = [
  'Supplier Name', 'GSTIN', 'Invoice No.', 'Invoice Date', 'Invoice Value', 'Tax Rate(%)', 'Taxable value',
  'IGST', 'Central Tax', 'State Tax', 'Cess', 'State of supply',
];

const ACCOUNTING = '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)';
const HEAD_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };

/**
 * The GSTR-1 / 3B workbook, laid out like the accountant's template:
 * Sale and Purchase ledgers plus a "Working" sheet that rolls them into the
 * month's GST liability. Totals on Working are live Excel formulas over Sale,
 * so a correction the CA makes on a sale row flows through.
 */
export async function buildGstrWorkbook(input: GstrWorkbookInput): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.calcProperties.fullCalcOnLoad = true;

  // ── Sale ──
  const sale = wb.addWorksheet('Sale');
  styleHeader(sale.addRow(SALE_HEADER));
  [20.7, 20.8, 13.7, 19.5, 11.3, 25.3, 11, 14, 11, 11, 11, 8, 16, 16, 12, 8, 8].forEach((w, i) => (sale.getColumn(i + 1).width = w));
  for (const r of input.sales) {
    sale.addRow([
      r.invoiceNo, r.customer, r.orderNo, r.gstin || null, r.invoiceDate, r.invoiceValue, r.rate,
      r.taxable, r.igst, r.cgst, r.sgst, r.cess, r.stateOfSupply, r.placeOfSupply, r.hsn || null, r.qty, r.uqc,
    ]);
  }
  sale.getColumn(5).numFmt = 'dd/mm/yyyy';
  [6, 8, 9, 10, 11, 12].forEach((c) => (sale.getColumn(c).numFmt = '#,##0.00'));
  sale.views = [{ state: 'frozen', ySplit: 1 }];

  // ── Purchase ── (the marketplace keeps no purchase ledger; headers only, for the CA to fill)
  const purchase = wb.addWorksheet('Purchase');
  styleHeader(purchase.addRow(PURCHASE_HEADER));
  [20, 17.7, 10, 11, 11.8, 11.3, 13, 10, 10, 10, 8, 16].forEach((w, i) => (purchase.getColumn(i + 1).width = w));
  purchase.views = [{ state: 'frozen', ySplit: 1 }];

  // ── Working ──
  const w = wb.addWorksheet('Working');
  w.getColumn(1).width = 53.2;
  w.getColumn(2).width = 15.5;
  w.getColumn(3).width = 11.3;
  w.getColumn(4).width = 12.2;
  w.getColumn(5).width = 12.2;
  w.getColumn(6).width = 12.2;

  const b2b = input.sales.filter((r) => r.gstin);
  const b2c = input.sales.filter((r) => !r.gstin);
  const sum = (rows: GstrSaleRow[], k: 'taxable' | 'igst' | 'cgst' | 'sgst') => money(rows.reduce((a, r) => a + r[k], 0));
  // SUMIFS over Sale: GSTIN present = B2B, blank = B2C. Cached results are written too so
  // viewers that do not recalculate (previews, phones) still show numbers.
  const sumifs = (col: string, crit: '"<>"' | '""') => `SUMIFS(Sale!$${col}:$${col},Sale!$D:$D,${crit})`;
  const cols: Array<['B' | 'C' | 'D' | 'E', string, 'taxable' | 'igst' | 'cgst' | 'sgst']> = [
    ['B', 'H', 'taxable'], ['C', 'I', 'igst'], ['D', 'J', 'cgst'], ['E', 'K', 'sgst'],
  ];

  const put = (addr: string, v: ExcelJS.CellValue, bold = false) => {
    const c = w.getCell(addr);
    c.value = v;
    if (bold) c.font = { bold: true };
    if (/^[B-F]\d+$/.test(addr)) c.numFmt = ACCOUNTING;
  };
  const label = (row: number, text: string, bold = false) => {
    const c = w.getCell(`A${row}`);
    c.value = text;
    if (bold) c.font = { bold: true };
  };
  const calc = (addr: string, formula: string, result: number, bold = false) =>
    put(addr, { formula, result: money(result) }, bold);

  label(1, `Company name- ${input.companyName}`);
  label(2, `GST calculaition for the month of ${input.periodLabel}`);
  ['Particulars', 'Taxable Amount', 'IGST', 'CGST ', 'SGST', 'TOTAL Tax'].forEach((t, i) => {
    const c = w.getCell(4, i + 1);
    c.value = t;
    c.font = { bold: true };
    c.fill = HEAD_FILL;
    if (i > 0) c.alignment = { horizontal: 'right' };
  });

  const v = { b2b: {} as Record<string, number>, b2c: {} as Record<string, number>, cn: {} as Record<string, number>, a: {} as Record<string, number> };
  label(5, 'Sals B2B');
  label(6, 'Sales B2C');
  label(7, 'Export sales');
  label(8, 'less : credit note');
  label(9, 'Balance GST Liability -A', true);
  const cn: Record<string, number> = { B: input.creditNote.taxable, C: input.creditNote.igst, D: input.creditNote.cgst, E: input.creditNote.sgst };
  for (const [c, scol, key] of cols) {
    v.b2b[c] = sum(b2b, key);
    v.b2c[c] = sum(b2c, key);
    v.cn[c] = money(cn[c]);
    v.a[c] = money(v.b2b[c] + v.b2c[c] - v.cn[c]);
    calc(`${c}5`, sumifs(scol, '"<>"'), v.b2b[c]);
    calc(`${c}6`, sumifs(scol, '""'), v.b2c[c]);
    put(`${c}7`, 0);
    put(`${c}8`, v.cn[c]);
    calc(`${c}9`, `+${c}5+${c}6-${c}8`, v.a[c], true);
  }
  const tax = (n: Record<string, number>) => money(n.C + n.D + n.E);
  calc('F5', 'C5+D5+E5', tax(v.b2b));
  calc('F6', 'C6+D6+E6', tax(v.b2c));
  put('F7', { formula: 'C7+D7+E7', result: 0 });
  calc('F8', 'C8+D8+E8', tax(v.cn));
  calc('F9', '+F5+F6-F8', tax(v.a), true);

  // ITC block: inputs the CA fills in (zeros as in the template).
  label(12, 'ITC credit');
  label(13, 'Less: debit notes');
  label(14, 'Add: ITC  of preivous period considered in this month (appeared in 2B of this month)');
  label(15, 'Add: ITC credit appeared in 2B not in tally - as per clients requiest');
  label(16, 'Less : ITC credit not appeared in 2B');
  label(17, 'Add : ITC of f.y 21-22 considered in this moth');
  label(18, 'Add : RCM  ');
  label(19, 'Balance GST credit -B', true);
  for (let r = 12; r <= 18; r++) for (const c of ['C', 'D', 'E']) put(`${c}${r}`, 0);
  for (const c of ['C', 'D', 'E', 'F']) put(`${c}19`, { formula: `+${c}12-${c}13+${c}14-${c}16+${c}18`, result: 0 }, true);
  label(20, ' (B) ITC Reversed');
  label(21, '(1) As per rules 38,42 & 43 of CGST Rules and section 17(5)');
  label(22, '(2)   Others');
  label(23, 'TOTAL (B)');
  label(24, 'Net Liablity (A-B)', true);
  for (const c of ['C', 'D', 'E']) put(`${c}24`, { formula: `+${c}9-${c}19`, result: v.a[c] }, true);
  put('F24', { formula: '+F9-F19', result: tax(v.a) }, true);
  label(25, '(D) Other Details');
  label(26, '(1) ITC reclaimed which was reversed under Table 4(B)(2) in earlier tax period');
  label(27, '(2) Ineligible ITC under section 16(4) & ITC restricted due to PoS rules');
  label(29, 'Interhead adjustments');
  for (const c of ['C', 'D', 'E']) put(`${c}30`, { formula: `+${c}24-${c}29`, result: v.a[c] });

  label(32, 'Less: Credit ledger');
  for (const c of ['C', 'D', 'E']) put(`${c}32`, 0);
  put('F32', { formula: '+D32+E32', result: 0 });
  label(34, 'Less : GST on TCS/TDS');
  put('C34', 0);
  put('D34', { formula: '+C50', result: 0 });
  put('E34', { formula: '+D50', result: 0 });
  label(36, 'Less : Electronic cash ledger');
  for (const c of ['C', 'D', 'E']) put(`${c}36`, 0);
  put('F36', { formula: '+D36+E36', result: 0 });
  label(38, 'RCM to be paid in cash');
  put('C38', 0);
  put('D38', { formula: '+C54', result: 0 });
  put('E38', { formula: '+D54', result: 0 });
  label(40, 'Interest to be paid in cash');
  put('C40', 0);
  put('D40', { formula: '+C56', result: 0 });
  put('E40', { formula: '+D56', result: 0 });
  label(42, 'Late fee to be paid in cash');
  put('C42', 0);
  put('D42', { formula: '+C58', result: 0 });
  put('E42', { formula: '+D58', result: 0 });
  label(44, 'GST Payable', true);
  for (const c of ['C', 'D', 'E']) put(`${c}44`, { formula: `${c}30-${c}32-${c}34-${c}36+${c}38+${c}40+${c}42`, result: v.a[c] }, true);
  put('F44', { formula: 'C44+D44+E44', result: tax(v.a) }, true);
  label(46, 'User id :');
  label(47, 'pw:');

  return Buffer.from(await wb.xlsx.writeBuffer());
}

function styleHeader(row: ExcelJS.Row) {
  row.font = { bold: true };
  row.eachCell((c) => {
    c.fill = HEAD_FILL;
  });
}
