import { BadRequestException } from '@nestjs/common';
import { TaxReportsService } from './tax-reports.service';

const invoice = (over: any = {}) => ({
  invoiceNumber: 'INV-1',
  sellerId: 's1',
  orderReference: 'YKZ/ORD/2026-27/ABCD1234',
  seller: { name: 'Seller One', gstin: '29AAAAA0000A1Z5' },
  buyer: { name: 'Buyer, Inc', gstin: null },
  placeOfSupply: 'Karnataka',
  isIntraState: true,
  subtotal: 100,
  totalAmount: 118,
  taxBreakdown: [{ rate: 18, componentRate: 9, taxableValue: 100, cgst: 9, sgst: 9, igst: 0 }],
  ...over,
});

const build = (orders: any[]) => {
  const prisma: any = {
    sellerProfile: { findMany: jest.fn().mockResolvedValue([{ id: 's1', companyName: 'Seller One', gstNumber: '29AAAAA0000A1Z5', panNumber: 'AAAAA0000A', state: 'Karnataka', city: 'Bengaluru' }]) },
    order: { findMany: jest.fn().mockResolvedValue(orders.map((o) => ({ id: o.orderId }))) },
  };
  const invoices: any = { buildInvoicesForReport: jest.fn().mockResolvedValue(orders) };
  const numbering: any = { resolveForSettlements: jest.fn().mockResolvedValue(new Map()) };
  const admin: any = { notTestOrderWhere: jest.fn().mockResolvedValue({}) };
  return new TaxReportsService(prisma, invoices, numbering, admin);
};

describe('TaxReportsService', () => {
  const order = (over: any = {}) => ({
    orderId: 'o1', createdAt: new Date('2026-04-10T05:00:00Z'), orderStatus: 'DELIVERED', paymentStatus: 'SUCCESS',
    invoices: [invoice()], ...over,
  });

  it('requires a valid date range', async () => {
    await expect(build([]).generate('sales-register', undefined, undefined)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('writes one sales-register row per invoice per rate, with the tax split', async () => {
    const res = await build([order()]).generate('sales-register', '2026-04-01', '2026-04-30');
    const lines = res.csv.replace('﻿', '').trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(res.rowCount).toBe(1);
    expect(lines[1]).toContain('INV-1');
    expect(lines[1]).toContain('Intra-state');
    expect(lines[1]).toContain('B2C');
    expect(lines[1]).toContain(',100,9,9,0,18,118,');
    expect(res.filename).toBe('sales-register_2026-04-01_to_2026-04-30.csv');
  });

  it('gst-summary totals match and drop nothing', async () => {
    const orders = [order(), order({ orderId: 'o2', invoices: [invoice({ invoiceNumber: 'INV-2' })] })];
    const res = await build(orders).generate('gst-summary', '2026-04-01', '2026-04-30');
    const lines = res.csv.replace('﻿', '').trim().split('\r\n');
    expect(lines[1]).toBe('2026-04,18,Intra-state,2,200,18,18,0,36,236');
    expect(lines[2]).toBe('TOTAL,,,2,200,18,18,0,36,236');
  });

  it('seller-supplies subtracts cancelled orders from the TCS base', async () => {
    const orders = [order(), order({ orderId: 'o2', orderStatus: 'CANCELLED', invoices: [invoice({ invoiceNumber: 'INV-2' })] })];
    const res = await build(orders).generate('seller-supplies', '2026-04-01', '2026-04-30');
    const row = res.csv.replace('﻿', '').trim().split('\r\n')[1];
    // gross taxable 200, cancelled 100, net 100
    expect(row).toContain(',200,100,100,');
  });

  it('refuses a range with too many orders instead of loading them', async () => {
    const prisma: any = { order: { findMany: jest.fn().mockResolvedValue(Array.from({ length: 20001 }, (_, i) => ({ id: String(i) }))) } };
    const svc = new TaxReportsService(prisma, {} as any, {} as any, { notTestOrderWhere: async () => ({}) } as any);
    await expect(svc.generate('sales-register', '2026-04-01', '2026-04-30')).rejects.toThrow(/shorter range/);
  });
});
