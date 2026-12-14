import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service';
import {
  dateFromLeadDays,
  validLeadDays,
} from '../../common/utils/pre-order.util';

/**
 * Keeps "delivered N days after the order" pre-orders honest.
 *
 * Such a listing stores today + N in `preOrderDeliveryDate`, which is what the
 * product page, the cart and the order snapshot show. That date goes stale one
 * day at a time, and moving it forward by hand every day is exactly the chore
 * this feature exists to remove — so this does it, just after midnight IST.
 *
 * Only rows with `preOrderLeadDays` are touched; fixed-date pre-orders and
 * ordinary listings are left alone. Idempotent: running it twice in a day
 * writes the same dates.
 */
@Injectable()
export class PreOrderRollCron {
  private readonly logger = new Logger(PreOrderRollCron.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron('5 0 * * *', { timeZone: 'Asia/Kolkata' })
  async nightly(): Promise<void> {
    try {
      const rolled = await this.rollAll();
      if (rolled)
        this.logger.log(
          `rolled ${rolled} lead-time pre-order listing(s) forward`,
        );
    } catch (e) {
      // A background job must never crash the process.
      this.logger.error(`pre-order roll failed: ${(e as Error).message}`);
    }
  }

  /** Re-derive the date of every lead-time listing. Returns how many rows were written. */
  async rollAll(now: Date = new Date()): Promise<number> {
    const groups = await this.prisma.sellerOffer.groupBy({
      by: ['preOrderLeadDays'],
      where: { preOrderLeadDays: { not: null }, deletedAt: null },
    });
    let rolled = 0;
    // One update per distinct lead time (a handful), not one per listing.
    for (const g of groups) {
      const days = g.preOrderLeadDays;
      if (!validLeadDays(days)) continue;
      const res = await this.prisma.sellerOffer.updateMany({
        where: { preOrderLeadDays: days, deletedAt: null },
        data: { preOrderDeliveryDate: dateFromLeadDays(days, now) },
      });
      rolled += res.count;
    }
    return rolled;
  }
}
