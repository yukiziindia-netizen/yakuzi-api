/**
 * The nightly job that replaces moving a pre-order's date forward by hand.
 */
import { PreOrderRollCron } from './pre-order-roll.cron';
import type { PrismaService } from '../../database/prisma.service';

const NOW = new Date('2026-12-13T18:00:00.000Z'); // 11:30 pm IST, 13 Dec

function build(groups: { preOrderLeadDays: number | null }[]) {
  const prisma = {
    sellerOffer: {
      groupBy: jest.fn().mockResolvedValue(groups),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
  };
  return {
    cron: new PreOrderRollCron(prisma as unknown as PrismaService),
    prisma,
  };
}

describe('PreOrderRollCron', () => {
  it('re-derives the date once per distinct lead time', async () => {
    const { cron, prisma } = build([
      { preOrderLeadDays: 3 },
      { preOrderLeadDays: 7 },
    ]);

    const rolled = await cron.rollAll(NOW);

    expect(rolled).toBe(4);
    expect(prisma.sellerOffer.updateMany).toHaveBeenCalledWith({
      where: { preOrderLeadDays: 3, deletedAt: null },
      data: { preOrderDeliveryDate: new Date('2026-12-16T00:00:00.000Z') },
    });
    expect(prisma.sellerOffer.updateMany).toHaveBeenCalledWith({
      where: { preOrderLeadDays: 7, deletedAt: null },
      data: { preOrderDeliveryDate: new Date('2026-12-20T00:00:00.000Z') },
    });
  });

  it('only ever looks at lead-time listings', async () => {
    const { cron, prisma } = build([]);
    await cron.rollAll(NOW);
    expect(prisma.sellerOffer.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { preOrderLeadDays: { not: null }, deletedAt: null },
      }),
    );
    expect(prisma.sellerOffer.updateMany).not.toHaveBeenCalled();
  });

  it('skips a corrupt lead time instead of writing a nonsense date', async () => {
    const { cron, prisma } = build([
      { preOrderLeadDays: 0 },
      { preOrderLeadDays: 99999 },
    ]);
    expect(await cron.rollAll(NOW)).toBe(0);
    expect(prisma.sellerOffer.updateMany).not.toHaveBeenCalled();
  });

  it('never throws from the scheduled entry point', async () => {
    const { cron, prisma } = build([]);
    prisma.sellerOffer.groupBy.mockRejectedValue(new Error('db down'));
    await expect(cron.nightly()).resolves.toBeUndefined();
  });
});
