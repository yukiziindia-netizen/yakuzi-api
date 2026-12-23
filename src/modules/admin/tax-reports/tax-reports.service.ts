import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { InvoiceService, Invoice } from '../../orders/invoice.service';
import { InvoiceNumberingService } from '../../invoicing/invoice-numbering.service';
import { AdminService } from '../admin.service';
import { CommissionInvoiceService } from '../../settlements/commission-invoice.service';
import { buildCommissionInvoice } from '../../settlements/commission-invoice';
import { buildGstrWorkbook, GstrSaleRow } from './gstr-workbook';
import { CsvCell, istDate, istMonth, money, parseIstRange, toCsv } from './csv.util';

export const TAX_REPORT_TYPES = [
  'sales-register',
  'gst-summary',
  'seller-supplies',
  'platform-fees',
  'seller-payouts',
  'credit-notes',
  'receipts',
  'parties',
  'gstr-workbook',
] as const;
export type TaxReportType = (typeof TAX_REPORT_TYPES)[number];

export interface TaxReportFile {
  filename: string;
  csv: string;
  /** Set for Excel reports; the controller sends this instead of `csv`. */
  xlsx?: Buffer;
  rowCount: number;
}

/** Orders pulled for one report. A year of this marketplace is far below it; the cap exists so a typo'd range cannot exhaust memory. */
const MAX_ORDERS = 20000;
const CHUNK = 400;

const PAID: PaymentStatus[] = [PaymentStatus.SUCCESS, PaymentStatus.PARTIAL];

const supplyType = (inv: Invoice) => (inv.isIntraState ? 'Intra-state' : 'Inter-state');
const refOf = (orderId: string) => orderId.slice(0, 8).toUpperCase();

/**
 * Tax and accounts exports for the admin's GST filing and bookkeeping.
 *
 * Figures come from InvoiceService.build — the code that renders the invoice a
 * buyer is sent — so a report row and the invoice it describes cannot disagree.
 * Nothing here writes to the database or allocates an invoice number.
 */
@Injectable()
export class TaxReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoiceService,
    private readonly numbering: InvoiceNumberingService,
    private readonly admin: AdminService,
    // Optional so the CSV reports (and their tests) need not supply it; the Excel
    // workbook's seller-commission sheet does.
    @Optional() private readonly commissionInvoices?: CommissionInvoiceService,
  ) {}

  async generate(type: TaxReportType, from?: string, to?: string): Promise<TaxReportFile> {
    if (type === 'parties') return this.parties();

    const range = parseIstRange(from, to);
    if (!range) {
      throw new BadRequestException('Choose a start and end date (YYYY-MM-DD), start on or before end.');
    }
    const tag = `${from}_to_${to}`;
    switch (type) {
      case 'sales-register':
        return this.salesRegister(range, tag);
      case 'gst-summary':
        return this.gstSummary(range, tag);
      case 'seller-supplies':
        return this.sellerSupplies(range, tag);
      case 'platform-fees':
        return this.settlementReport(range, tag, 'fees');
      case 'seller-payouts':
        return this.settlementReport(range, tag, 'payouts');
      case 'credit-notes':
        return this.creditNotes(range, tag);
      case 'receipts':
        return this.receipts(range, tag);
      case 'gstr-workbook':
        return this.gstrWorkbook(range, tag, from!, to!);
      default:
        throw new BadRequestException('Unknown report');
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** Real (non-test) paid orders created in range, with their invoices. */
  private async paidInvoices(range: { gte: Date; lte: Date }, extra: Prisma.OrderWhereInput = {}) {
    const notTest = await this.admin.notTestOrderWhere();
    const where: Prisma.OrderWhereInput = {
      createdAt: { gte: range.gte, lte: range.lte },
      paymentStatus: { in: PAID },
      AND: [notTest, extra],
    };
    return this.invoicesFor(where);
  }

  private async invoicesFor(where: Prisma.OrderWhereInput) {
    const ids = await this.prisma.order.findMany({
      where,
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: MAX_ORDERS + 1,
    });
    if (ids.length > MAX_ORDERS) {
      throw new BadRequestException(
        `That range holds more than ${MAX_ORDERS} orders. Pick a shorter range (one month at a time works well).`,
      );
    }
    const out: Awaited<ReturnType<InvoiceService['buildInvoicesForReport']>> = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      out.push(...(await this.invoices.buildInvoicesForReport(ids.slice(i, i + CHUNK).map((r) => r.id))));
    }
    return out;
  }

  private async sellerInfo(ids: string[]) {
    const rows = await this.prisma.sellerProfile.findMany({
      where: { id: { in: Array.from(new Set(ids)) } },
      select: { id: true, companyName: true, gstNumber: true, panNumber: true, state: true, city: true },
    });
    return new Map(rows.map((r) => [r.id, r]));
  }

  // ── 1. Sales register (invoice × GST rate) ───────────────────────────────

  private async salesRegister(range: { gte: Date; lte: Date }, tag: string): Promise<TaxReportFile> {
    const orders = await this.paidInvoices(range);
    const sellers = await this.sellerInfo(orders.flatMap((o) => o.invoices.map((i) => i.sellerId)));

    const header = [
      'Invoice No', 'Invoice Date', 'Order Ref', 'Order ID', 'Seller', 'Seller GSTIN', 'Seller State',
      'Buyer', 'Buyer GSTIN', 'Buyer Type', 'Place of Supply', 'Supply Type', 'GST Rate %',
      'Taxable Value', 'CGST', 'SGST', 'IGST', 'Total Tax', 'Value incl. Tax',
      'Order Status', 'Payment Status',
    ];
    const rows: CsvCell[][] = [];
    for (const o of orders) {
      for (const inv of o.invoices) {
        const seller = sellers.get(inv.sellerId);
        for (const t of inv.taxBreakdown) {
          const tax = money(t.cgst + t.sgst + t.igst);
          rows.push([
            inv.invoiceNumber, istDate(o.createdAt), inv.orderReference, o.orderId,
            inv.seller.name, inv.seller.gstin, seller?.state ?? '',
            inv.buyer.name, inv.buyer.gstin, inv.buyer.gstin ? 'B2B' : 'B2C',
            inv.placeOfSupply, supplyType(inv), t.rate,
            t.taxableValue, t.cgst, t.sgst, t.igst, tax, money(t.taxableValue + tax),
            o.orderStatus, o.paymentStatus,
          ]);
        }
      }
    }
    return { filename: `sales-register_${tag}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
  }

  // ── 2. GST summary (month × rate × supply type), net of cancellations ────

  private async gstSummary(range: { gte: Date; lte: Date }, tag: string): Promise<TaxReportFile> {
    const orders = await this.paidInvoices(range, { orderStatus: { not: OrderStatus.CANCELLED } });
    const buckets = new Map<string, { month: string; rate: number; type: string; invoices: Set<string>; taxable: number; cgst: number; sgst: number; igst: number }>();
    for (const o of orders) {
      const month = istMonth(o.createdAt);
      for (const inv of o.invoices) {
        for (const t of inv.taxBreakdown) {
          const key = `${month}|${t.rate}|${supplyType(inv)}`;
          const b = buckets.get(key) ?? { month, rate: t.rate, type: supplyType(inv), invoices: new Set<string>(), taxable: 0, cgst: 0, sgst: 0, igst: 0 };
          b.invoices.add(inv.invoiceNumber);
          b.taxable += t.taxableValue;
          b.cgst += t.cgst;
          b.sgst += t.sgst;
          b.igst += t.igst;
          buckets.set(key, b);
        }
      }
    }
    const sorted = Array.from(buckets.values()).sort(
      (a, b) => a.month.localeCompare(b.month) || a.rate - b.rate || a.type.localeCompare(b.type),
    );
    const header = ['Month', 'GST Rate %', 'Supply Type', 'Invoices', 'Taxable Value', 'CGST', 'SGST', 'IGST', 'Total Tax', 'Value incl. Tax'];
    const total = { inv: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
    const rows: CsvCell[][] = sorted.map((b) => {
      const tax = money(b.cgst + b.sgst + b.igst);
      total.inv += b.invoices.size; total.taxable += b.taxable; total.cgst += b.cgst; total.sgst += b.sgst; total.igst += b.igst;
      return [b.month, b.rate, b.type, b.invoices.size, money(b.taxable), money(b.cgst), money(b.sgst), money(b.igst), tax, money(b.taxable + tax)];
    });
    if (rows.length) {
      const tax = money(total.cgst + total.sgst + total.igst);
      rows.push(['TOTAL', '', '', total.inv, money(total.taxable), money(total.cgst), money(total.sgst), money(total.igst), tax, money(total.taxable + tax)]);
    }
    return { filename: `gst-summary_${tag}.csv`, csv: toCsv(header, rows), rowCount: sorted.length };
  }

  // ── 3. Seller-wise supplies per month (GST TCS / TDS base) ───────────────

  private async sellerSupplies(range: { gte: Date; lte: Date }, tag: string): Promise<TaxReportFile> {
    const orders = await this.paidInvoices(range);
    const sellers = await this.sellerInfo(orders.flatMap((o) => o.invoices.map((i) => i.sellerId)));
    type Agg = { month: string; sellerId: string; intra: number; inter: number; returned: number; grossInc: number; returnedInc: number; invoices: number };
    const map = new Map<string, Agg>();
    for (const o of orders) {
      const month = istMonth(o.createdAt);
      const cancelled = o.orderStatus === OrderStatus.CANCELLED;
      for (const inv of o.invoices) {
        const key = `${month}|${inv.sellerId}`;
        const a = map.get(key) ?? { month, sellerId: inv.sellerId, intra: 0, inter: 0, returned: 0, grossInc: 0, returnedInc: 0, invoices: 0 };
        a.invoices += 1;
        a.grossInc += inv.totalAmount;
        if (inv.isIntraState) a.intra += inv.subtotal; else a.inter += inv.subtotal;
        if (cancelled) { a.returned += inv.subtotal; a.returnedInc += inv.totalAmount; }
        map.set(key, a);
      }
    }
    const header = [
      'Month', 'Seller', 'Seller GSTIN', 'Seller PAN', 'Seller State', 'Invoices',
      'Intra-state Taxable', 'Inter-state Taxable', 'Gross Taxable Supplies',
      'Cancelled / Returned Taxable', 'Net Taxable Supplies (TCS base)',
      'Gross Invoice Value incl. GST', 'Cancelled Value incl. GST', 'Net Invoice Value incl. GST',
    ];
    const rows = Array.from(map.values())
      .sort((a, b) => a.month.localeCompare(b.month) || (sellers.get(a.sellerId)?.companyName ?? '').localeCompare(sellers.get(b.sellerId)?.companyName ?? ''))
      .map((a): CsvCell[] => {
        const s = sellers.get(a.sellerId);
        const gross = money(a.intra + a.inter);
        return [
          a.month, s?.companyName ?? a.sellerId, s?.gstNumber ?? '', s?.panNumber ?? '', s?.state ?? '', a.invoices,
          money(a.intra), money(a.inter), gross, money(a.returned), money(gross - a.returned),
          money(a.grossInc), money(a.returnedInc), money(a.grossInc - a.returnedInc),
        ];
      });
    return { filename: `seller-supplies_${tag}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
  }

  // ── 4 & 5. Platform fees (our income) and seller payouts (money out) ─────

  private async settlementReport(range: { gte: Date; lte: Date }, tag: string, kind: 'fees' | 'payouts'): Promise<TaxReportFile> {
    const notTest = await this.admin.notTestOrderWhere();
    const settlements = await this.prisma.sellerSettlement.findMany({
      where: { createdAt: { gte: range.gte, lte: range.lte }, orderItem: { order: notTest } },
      select: {
        id: true, createdAt: true, grossAmount: true, commissionableAmount: true, commission: true,
        commissionGst: true, fixedFee: true, fixedFeeGst: true, withholdingTax: true, netPayout: true,
        payoutStatus: true, payoutDate: true, payoutReference: true,
        seller: { select: { companyName: true, gstNumber: true, panNumber: true, state: true } },
        orderItem: { select: { orderId: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: MAX_ORDERS + 1,
    });
    if (settlements.length > MAX_ORDERS) {
      throw new BadRequestException(`That range holds more than ${MAX_ORDERS} settlements. Pick a shorter range.`);
    }
    const n = (d: Prisma.Decimal | null | undefined) => Number(d ?? 0);

    if (kind === 'fees') {
      const invNos = await this.numbering.resolveForSettlements(settlements.map((s) => s.id));
      const header = [
        'Date', 'Commission Invoice No', 'Settlement ID', 'Order Ref', 'Seller', 'Seller GSTIN', 'Seller State',
        'Commission Base', 'Commission', 'Commission GST', 'Fixed Fee', 'Fixed Fee GST',
        'Total Fee (ex GST)', 'Total GST on Fees', 'Total Fee incl. GST',
      ];
      const rows = settlements.map((s): CsvCell[] => {
        const base = s.commissionableAmount !== null ? n(s.commissionableAmount) : n(s.grossAmount);
        const fee = money(n(s.commission) + n(s.fixedFee));
        const gst = money(n(s.commissionGst) + n(s.fixedFeeGst));
        return [
          istDate(s.createdAt), invNos.get(s.id) ?? '', s.id, refOf(s.orderItem.orderId), s.seller.companyName,
          s.seller.gstNumber ?? '', s.seller.state ?? '', base, n(s.commission), n(s.commissionGst),
          n(s.fixedFee), n(s.fixedFeeGst), fee, gst, money(fee + gst),
        ];
      });
      return { filename: `platform-fees_${tag}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
    }

    const header = [
      'Date', 'Settlement ID', 'Order Ref', 'Seller', 'Seller GSTIN', 'Seller PAN',
      'Gross Amount', 'Commission', 'Commission GST', 'Fixed Fee', 'Fixed Fee GST',
      'Withholding Tax', 'Net Payout', 'Payout Status', 'Payout Date', 'Payout Reference',
    ];
    const rows = settlements.map((s): CsvCell[] => [
      istDate(s.createdAt), s.id, refOf(s.orderItem.orderId), s.seller.companyName, s.seller.gstNumber ?? '', s.seller.panNumber ?? '',
      n(s.grossAmount), n(s.commission), n(s.commissionGst), n(s.fixedFee), n(s.fixedFeeGst),
      n(s.withholdingTax), n(s.netPayout), s.payoutStatus, istDate(s.payoutDate), s.payoutReference ?? '',
    ]);
    return { filename: `seller-payouts_${tag}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
  }

  // ── 6. Credit notes: paid orders that were cancelled / refunded ──────────

  private async creditNotes(range: { gte: Date; lte: Date }, tag: string): Promise<TaxReportFile> {
    const notTest = await this.admin.notTestOrderWhere();
    const where: Prisma.OrderWhereInput = {
      orderStatus: OrderStatus.CANCELLED,
      paymentStatus: { in: PAID },
      cancelledAt: { gte: range.gte, lte: range.lte },
      AND: [notTest],
    };
    const orders = await this.invoicesFor(where);
    const meta = await this.prisma.order.findMany({
      where: { id: { in: orders.map((o) => o.orderId) } },
      select: { id: true, cancelledAt: true, cancellationReason: true, refundAmount: true, refundedAt: true, refundReference: true, totalAmount: true },
    });
    const m = new Map(meta.map((r) => [r.id, r]));

    const header = [
      'Cancelled On', 'Original Invoice No', 'Original Invoice Date', 'Order Ref', 'Seller', 'Seller GSTIN',
      'Buyer', 'Buyer GSTIN', 'Supply Type', 'GST Rate %', 'Taxable Value', 'CGST', 'SGST', 'IGST',
      'Reason', 'Refund Amount (order)', 'Refunded On', 'Refund Reference',
    ];
    const rows: CsvCell[][] = [];
    for (const o of orders) {
      const r = m.get(o.orderId);
      let first = true;
      for (const inv of o.invoices) {
        for (const t of inv.taxBreakdown) {
          rows.push([
            istDate(r?.cancelledAt), inv.invoiceNumber, istDate(o.createdAt), inv.orderReference, inv.seller.name, inv.seller.gstin,
            inv.buyer.name, inv.buyer.gstin, supplyType(inv), t.rate, t.taxableValue, t.cgst, t.sgst, t.igst,
            r?.cancellationReason ?? '',
            // Order-level figures once per order, so a column sum is not doubled.
            first ? (r?.refundAmount !== null && r?.refundAmount !== undefined ? Number(r.refundAmount) : '') : '',
            first ? istDate(r?.refundedAt) : '', first ? (r?.refundReference ?? '') : '',
          ]);
          first = false;
        }
      }
    }
    return { filename: `credit-notes_${tag}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
  }

  // ── 7. Receipts: money received from buyers ──────────────────────────────

  private async receipts(range: { gte: Date; lte: Date }, tag: string): Promise<TaxReportFile> {
    const notTest = await this.admin.notTestOrderWhere();
    const payments = await this.prisma.payment.findMany({
      where: { createdAt: { gte: range.gte, lte: range.lte }, order: notTest },
      select: {
        id: true, createdAt: true, amount: true, method: true, referenceNumber: true, verificationStatus: true,
        order: { select: { id: true, orderStatus: true, paymentStatus: true, address: { select: { name: true } }, buyer: { select: { phone: true } } } },
      },
      orderBy: { createdAt: 'asc' },
      take: MAX_ORDERS + 1,
    });
    if (payments.length > MAX_ORDERS) {
      throw new BadRequestException(`That range holds more than ${MAX_ORDERS} payments. Pick a shorter range.`);
    }
    const header = ['Date', 'Payment ID', 'Order Ref', 'Buyer', 'Buyer Phone', 'Method', 'Amount', 'Reference', 'Verification', 'Order Payment Status', 'Order Status'];
    const rows = payments.map((p): CsvCell[] => [
      istDate(p.createdAt), p.id, refOf(p.order.id), p.order.address?.name ?? '', p.order.buyer?.phone ?? '',
      p.method, Number(p.amount), p.referenceNumber ?? '', p.verificationStatus, p.order.paymentStatus, p.order.orderStatus,
    ]);
    return { filename: `receipts_${tag}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
  }

  // ── 9. GSTR-1 / 3B workbook (Sale, Purchase, Working) in the CA's template layout ──

  private async gstrWorkbook(range: { gte: Date; lte: Date }, tag: string, from: string, to: string): Promise<TaxReportFile> {
    const orders = await this.paidInvoices(range, { orderStatus: { not: OrderStatus.CANCELLED } });
    const sellers = await this.sellerInfo(orders.flatMap((o) => o.invoices.map((i) => i.sellerId)));
    const sales: GstrSaleRow[] = [];
    for (const o of orders) {
      for (const inv of o.invoices) {
        for (const t of inv.taxBreakdown) {
          const qty = inv.lines.filter((l) => l.gstRate === t.rate).reduce((a, l) => a + l.quantity, 0);
          sales.push({
            invoiceNo: inv.invoiceNumber,
            customer: inv.buyer.name,
            orderNo: inv.orderReference,
            gstin: inv.buyer.gstin,
            invoiceDate: o.createdAt,
            invoiceValue: money(t.taxableValue + t.cgst + t.sgst + t.igst),
            rate: t.rate,
            taxable: t.taxableValue,
            igst: t.igst,
            cgst: t.cgst,
            sgst: t.sgst,
            cess: 0,
            stateOfSupply: sellers.get(inv.sellerId)?.state ?? '',
            placeOfSupply: inv.placeOfSupply,
            hsn: '', // not recorded on products today
            qty,
            uqc: 'NOS',
          });
        }
      }
    }

    // Credit notes: paid orders cancelled in the period, taken from the same invoices.
    const notTest = await this.admin.notTestOrderWhere();
    const cancelled = await this.invoicesFor({
      orderStatus: OrderStatus.CANCELLED,
      paymentStatus: { in: PAID },
      cancelledAt: { gte: range.gte, lte: range.lte },
      AND: [notTest],
    });
    const creditNote = { taxable: 0, igst: 0, cgst: 0, sgst: 0 };
    for (const o of cancelled) {
      for (const inv of o.invoices) {
        for (const t of inv.taxBreakdown) {
          creditNote.taxable += t.taxableValue;
          creditNote.igst += t.igst;
          creditNote.cgst += t.cgst;
          creditNote.sgst += t.sgst;
        }
      }
    }

    const commission = await this.commissionRows(range);

    const xlsx = await buildGstrWorkbook({
      companyName: 'Yukizi',
      periodLabel: from === to ? from : `${from} to ${to}`,
      sales,
      commission,
      creditNote,
    });
    return { filename: `GSTR-1_3B_${tag}.xlsx`, csv: '', xlsx, rowCount: sales.length };
  }

  /**
   * Yukizi's own supply: the commission it invoices sellers for, one row per
   * settlement in the range, built by the same function that renders the PDF so
   * the sheet and the invoice cannot disagree. Taxable value is the commission,
   * tax is the GST on it, split CGST/SGST for a seller in the issuer's state and
   * IGST otherwise.
   */
  private async commissionRows(range: { gte: Date; lte: Date }): Promise<GstrSaleRow[]> {
    if (!this.commissionInvoices) return [];
    const notTest = await this.admin.notTestOrderWhere();
    const settlements = await this.prisma.sellerSettlement.findMany({
      where: { createdAt: { gte: range.gte, lte: range.lte }, orderItem: { order: notTest } },
      include: { seller: true, orderItem: { select: { orderId: true } } },
      orderBy: { createdAt: 'asc' },
      take: MAX_ORDERS + 1,
    });
    if (settlements.length > MAX_ORDERS) {
      throw new BadRequestException(`That range holds more than ${MAX_ORDERS} settlements. Pick a shorter range.`);
    }
    const issuer = await this.commissionInvoices.issuer();
    const numbers = await this.numbering.resolveForSettlements(settlements.map((x) => x.id));
    const numberingOn = await this.numbering.isEnabled();
    return settlements.map((x): GstrSaleRow => {
      const inv = buildCommissionInvoice(x, issuer, numbers.get(x.id));
      return {
        // With numbering on, a number exists only once the payout is made; showing the
        // fallback would put a number in a filing that the real invoice never carries.
        invoiceNo: numbers.get(x.id) ?? (numberingOn ? 'Pending payout' : inv.invoiceNumber),
        customer: inv.seller.name,
        orderNo: inv.orderReference,
        gstin: inv.seller.gstin,
        invoiceDate: x.createdAt,
        invoiceValue: inv.totalCharged,
        rate: inv.gstRate ?? 0,
        taxable: inv.commission,
        igst: inv.igst,
        cgst: inv.cgst,
        sgst: inv.sgst,
        cess: 0,
        stateOfSupply: inv.issuer.state ?? '',
        placeOfSupply: inv.seller.state ?? '',
        hsn: '', // the service accounting code is not recorded
        qty: 1,
        uqc: 'NOS',
      };
    });
  }

  // ── 8. Parties: sellers and GST-registered buyers ────────────────────────

  private async parties(): Promise<TaxReportFile> {
    const [sellers, buyers] = await Promise.all([
      this.prisma.sellerProfile.findMany({
        select: { id: true, companyName: true, gstNumber: true, panNumber: true, address: true, city: true, state: true, pincode: true, user: { select: { phone: true, email: true, status: true } } },
        orderBy: { companyName: 'asc' },
      }),
      this.prisma.buyerProfile.findMany({
        where: { gstNumber: { not: null } },
        select: { userId: true, legalName: true, gstNumber: true, panNumber: true, city: true, state: true, pincode: true, user: { select: { phone: true, email: true, status: true } } },
        orderBy: { legalName: 'asc' },
      }),
    ]);
    const header = ['Party Type', 'ID', 'Name', 'GSTIN', 'PAN', 'Address', 'City', 'State', 'Pincode', 'Phone', 'Email', 'Account Status'];
    const rows: CsvCell[][] = [
      ...sellers.map((s): CsvCell[] => ['Seller', s.id, s.companyName, s.gstNumber ?? '', s.panNumber ?? '', s.address ?? '', s.city ?? '', s.state ?? '', s.pincode ?? '', s.user?.phone ?? '', s.user?.email ?? '', s.user?.status ?? '']),
      ...buyers.map((b): CsvCell[] => ['Buyer (GST registered)', b.userId, b.legalName, b.gstNumber ?? '', b.panNumber ?? '', '', b.city ?? '', b.state ?? '', b.pincode ?? '', b.user?.phone ?? '', b.user?.email ?? '', b.user?.status ?? '']),
    ];
    return { filename: `parties_${new Date().toISOString().slice(0, 10)}.csv`, csv: toCsv(header, rows), rowCount: rows.length };
  }
}
