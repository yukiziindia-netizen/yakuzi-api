import ExcelJS from 'exceljs';
import { buildGstrWorkbook, GstrSaleRow, PURCHASE_HEADER, SALE_HEADER } from './gstr-workbook';

const row = (o: Partial<GstrSaleRow>): GstrSaleRow => ({
  invoiceNo: 'INV-1', customer: 'Asha', orderNo: 'AB12CD34', gstin: null, invoiceDate: new Date('2026-04-10T05:00:00Z'),
  invoiceValue: 118, rate: 18, taxable: 100, igst: 0, cgst: 9, sgst: 9, cess: 0, stateOfSupply: 'Karnataka',
  placeOfSupply: 'Karnataka', hsn: '', qty: 2, uqc: 'NOS', ...o,
});

describe('buildGstrWorkbook', () => {
  it('lays out Sale, Purchase and Working like the CA template', async () => {
    const buf = await buildGstrWorkbook({
      companyName: 'Yukizi', periodLabel: '2026-04-01 to 2026-04-30',
      sales: [row({}), row({ invoiceNo: 'INV-2', gstin: '29ABCDE1234F1Z5', taxable: 200, cgst: 0, sgst: 0, igst: 36, invoiceValue: 236 })],
      commission: [row({ invoiceNo: 'YKC/26/27/000001', customer: 'Seller Co', gstin: '19ABCDE1234F1Z5', taxable: 100, igst: 18, cgst: 0, sgst: 0, invoiceValue: 118 })],
      creditNote: { taxable: 50, igst: 0, cgst: 4.5, sgst: 4.5 },
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as any);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Sale', 'Seller Commission', 'Purchase', 'Working']);
    expect((wb.getWorksheet('Sale')!.getRow(1).values as any[]).slice(1)).toEqual(SALE_HEADER);
    expect((wb.getWorksheet('Purchase')!.getRow(1).values as any[]).slice(1)).toEqual(PURCHASE_HEADER);
    const w = wb.getWorksheet('Working')!;
    expect(w.getCell('A4').value).toBe('Particulars');
    expect((w.getCell('B5').value as any).formula).toContain('SUMIFS');
    expect((w.getCell('B5').value as any).result).toBe(200); // B2B
    expect((w.getCell('B6').value as any).result).toBe(100); // B2C
    // Row 7 is the commission line Yukizi adds; the template's rows 7+ sit one lower.
    expect(w.getCell('A7').value).toContain('Commission to sellers');
    expect((w.getCell('B7').value as any).formula).toContain("'Seller Commission'");
    expect((w.getCell('B7').value as any).result).toBe(100);
    expect(w.getCell('A8').value).toBe('Export sales');
    expect(w.getCell('B9').value).toBe(50); // credit note
    expect((w.getCell('B10').value as any).result).toBe(350); // 200 + 100 + 100 - 50
    expect((w.getCell('F10').value as any).result).toBe(63); // (36) + (9+9) + (18) - 9
    expect(w.getCell('A10').value).toBe('Balance GST Liability -A');
    expect((w.getCell('C45').value as any).formula).toBe('C31-C33-C35-C37+C39+C41+C43');
    expect(w.getCell('A45').value).toBe('GST Payable');
    const comm = wb.getWorksheet('Seller Commission')!;
    expect(comm.getCell('B1').value).toBe('Seller Name');
    expect(comm.getCell('A2').value).toBe('YKC/26/27/000001');
  });
});
