import {
  GST_INVOICE_NUMBER_MAX,
  InvoiceNumberingService,
  formatInvoiceNumber,
  nextInSeries,
} from './invoice-numbering.service';

describe('nextInSeries', () => {
  it('issues the admin-set number exactly, not one after it', () => {
    // The whole point of the feature: type 1000, the next invoice IS 1000.
    expect(
      nextInSeries({ storedPeriod: '2026', currentPeriod: '2026', next: 1000, resetStart: 1 }),
    ).toBe(1000);
  });

  it('restarts at the start number when the reset window rolls over', () => {
    expect(
      nextInSeries({ storedPeriod: '2025', currentPeriod: '2026', next: 4821, resetStart: 1 }),
    ).toBe(1);
  });

  it('restarts at a non-1 start number when configured', () => {
    expect(
      nextInSeries({ storedPeriod: '2025', currentPeriod: '2026', next: 9999, resetStart: 500 }),
    ).toBe(500);
  });
});

describe('InvoiceNumberingService.periodFor', () => {
  const svc = new InvoiceNumberingService({} as never);

  it('opens the window on the reset day (default 1 April = Indian FY)', () => {
    // 31 March 2027 still belongs to the window that opened 1 April 2026.
    expect(svc.periodFor(new Date(2027, 2, 31), 4, 1)).toBe(2026);
    // 1 April 2027 opens the next window.
    expect(svc.periodFor(new Date(2027, 3, 1), 4, 1)).toBe(2027);
  });

  it('honours a custom reset date', () => {
    // Reset on 1 January: a December date is still the year it falls in.
    expect(svc.periodFor(new Date(2026, 11, 31), 1, 1)).toBe(2026);
    expect(svc.periodFor(new Date(2026, 0, 1), 1, 1)).toBe(2026);
    // The day before the reset belongs to the previous window.
    expect(svc.periodFor(new Date(2026, 5, 30), 7, 1)).toBe(2025);
    expect(svc.periodFor(new Date(2026, 6, 1), 7, 1)).toBe(2026);
  });
});

describe('InvoiceNumberingService gating', () => {
  it('does nothing and assigns no number when numbering is disabled', async () => {
    const prisma = {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue({ key: 'invoiceNumbering.enabled', value: 'false' }),
        findMany: jest.fn(),
        upsert: jest.fn(),
        createMany: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    const svc = new InvoiceNumberingService(prisma as never);

    await svc.assignForOrder('order-1', ['seller-1'], new Date(2026, 5, 1));
    expect(await svc.resolveForOrder('order-1')).toEqual(new Map());
    expect(await svc.peekForSettlement('settle-1')).toBeNull();

    // No allocation, no ledger write, ever, while disabled.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('formatInvoiceNumber', () => {
  it('uses two-digit years, no full year and no random suffix', () => {
    expect(formatInvoiceNumber('YKZ', 2026, 123)).toBe('YKZ/26/27/000123');
  });

  it('fits the GST portal limit of 16 characters with a short prefix', () => {
    const out = formatInvoiceNumber('YKZ', 2026, 1);
    expect(out).toBe('YKZ/26/27/000001');
    expect(out.length).toBeLessThanOrEqual(GST_INVOICE_NUMBER_MAX);
  });

  it('pads less when the prefix is longer, so the number still fits', () => {
    const out = formatInvoiceNumber('YKZIN', 2026, 7);
    expect(out).toBe('YKZIN/26/27/0007');
    expect(out.length).toBe(16);
  });

  it('rolls the year label over at the financial-year boundary', () => {
    expect(formatInvoiceNumber('YKZ', 2027, 1)).toBe('YKZ/27/28/000001');
    expect(formatInvoiceNumber('YKZ', 2099, 1)).toBe('YKZ/99/00/000001');
  });

  it('strips characters the portal rejects and never doubles the separator', () => {
    expect(formatInvoiceNumber(' ykz_inv. ', 2026, 5)).toBe('ykzinv/26/27/005');
    expect(formatInvoiceNumber('/YKZ/', 2026, 5)).toBe('YKZ/26/27/000005');
  });

  it('works with no prefix at all', () => {
    expect(formatInvoiceNumber('', 2026, 42)).toBe('26/27/000042');
  });

  it('cannot shrink an over-long prefix; the number grows past 16 (caller logs it)', () => {
    expect(formatInvoiceNumber('YKZ/INV', 2026, 150).length).toBeGreaterThan(GST_INVOICE_NUMBER_MAX);
  });
});

describe('InvoiceNumberingService.previewNextForSeller', () => {
  const settings = (rows: Record<string, string>) => ({
    systemSetting: {
      findUnique: jest.fn(async ({ where }: any) => (where.key in rows ? { key: where.key, value: rows[where.key] } : null)),
      upsert: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  });

  it('shows the next number in the admin format and writes nothing', async () => {
    const prisma = settings({
      'invoiceNumbering.enabled': 'true',
      'invoiceNumbering.seller.prefix': 'YKC',
      'invoiceNumbering.seller.next': '45',
      'invoiceNumbering.seller.period': '2026',
    });
    const svc = new InvoiceNumberingService(prisma as never);
    expect(await svc.previewNextForSeller(new Date(2026, 11, 8))).toBe('YKC/26/27/000045');
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
    expect(prisma.systemSetting.createMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('is null when numbering is off', async () => {
    const svc = new InvoiceNumberingService(settings({ 'invoiceNumbering.enabled': 'false' }) as never);
    expect(await svc.previewNextForSeller(new Date())).toBeNull();
  });
});
