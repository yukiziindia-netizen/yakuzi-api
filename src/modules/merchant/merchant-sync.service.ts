import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { MerchantConfigService, type MerchantConfig } from './merchant.config';
import { MerchantClient, type ListedMerchantProduct } from './merchant.client';
import { mapToMerchantProduct, CatalogProductForFeed } from './merchant-product.mapper';

export interface SyncSummary {
  ran: boolean;
  reason?: string;
  total: number;
  pushed: number;
  skipped: number;
  failed: number;
  /**
   * Listings this integration had created whose product is no longer sellable
   * (deleted, deactivated, renamed to a new slug, or out of offers), removed
   * from Merchant Center this run. In a dry run: how many WOULD be removed.
   */
  removed: number;
  /** A few examples of why products were skipped/failed, for the admin. */
  problems: string[];
  dryRun: boolean;
  finishedAt: string;
}

// Push at most this many per run. The catalogue is ~100 items; the cap is a
// backstop against a future catalogue that grew without anyone revisiting this.
const BATCH_CAP = 1000;
// Products auto-expire from Merchant Center this many days after their last
// push, so anything that stops syncing drops off on its own.
const EXPIRE_DAYS = 28;
// Refuse to remove more than this share of our own listings in one run. A
// sudden mass removal means something upstream is wrong (an empty catalogue
// query, a bad deploy), not that half the shop vanished overnight — so the run
// reports it and leaves Merchant Center alone for a human to look at.
const MAX_PRUNE_SHARE = 0.5;
// ...but always allow a handful, so a tiny catalogue can still be tidied.
const MIN_PRUNE_ALLOWANCE = 10;

@Injectable()
export class MerchantSyncService {
  private readonly logger = new Logger(MerchantSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: MerchantConfigService,
    private readonly client: MerchantClient,
  ) {}

  /**
   * Push every sellable product to Merchant Center.
   *
   * `dryRun` maps everything and reports what WOULD be sent without calling
   * Google — so an admin can see the outcome before turning the integration
   * on, and so this is exercisable without credentials.
   */
  async syncAll(opts: { dryRun?: boolean } = {}): Promise<SyncSummary> {
    const now = new Date();
    const finishedAt = () => new Date().toISOString();
    const cfg = await this.config.load();

    if (!opts.dryRun) {
      if (!cfg.enabled) {
        return this.empty('Merchant sync is switched off in settings.', !!opts.dryRun, finishedAt());
      }
      const problems = await this.config.problems();
      if (problems.length) {
        return this.empty(problems.join(' '), !!opts.dryRun, finishedAt());
      }
    }

    const rows = await this.fetchSellableProducts();
    const expirationDate = new Date(now.getTime() + EXPIRE_DAYS * 86400_000).toISOString();

    let pushed = 0;
    let skipped = 0;
    let failed = 0;
    const problems: string[] = [];
    // Offer ids that are current in the catalogue and must NOT be pruned.
    // A product whose push FAILED stays here too: a failure may be transient,
    // and deleting a live product because Google hiccuped would be worse than
    // leaving its listing one more day.
    const keep = new Set<string>();

    for (const row of rows.slice(0, BATCH_CAP)) {
      const mapped = mapToMerchantProduct(row, { siteUrl: cfg.siteUrl, expirationDate });
      if (!mapped.ok) {
        skipped++;
        if (problems.length < 20) problems.push(`${mapped.offerId}: ${mapped.reason}`);
        continue;
      }
      keep.add(mapped.product.offerId);
      if (opts.dryRun) {
        pushed++;
        continue;
      }
      try {
        await this.client.upsertProduct(cfg, mapped.product);
        pushed++;
      } catch (e) {
        failed++;
        if (problems.length < 20) problems.push(`${mapped.product.offerId}: ${(e as Error).message}`);
        this.logger.error(`merchant push failed for ${mapped.product.offerId}: ${(e as Error).message}`);
      }
    }

    // Remove listings for products that are no longer sellable. Without this
    // they lingered for up to EXPIRE_DAYS pointing at a product page that now
    // 404s, and Google disapproved each one as "Product page unavailable".
    let removed = 0;
    const canList = !opts.dryRun || (await this.config.problems()).length === 0;
    if (pushed > 0 && canList) {
      removed = await this.pruneStale(cfg, keep, !!opts.dryRun, problems);
    }

    const summary: SyncSummary = {
      ran: true,
      total: rows.length,
      pushed,
      skipped,
      failed,
      removed,
      problems,
      dryRun: !!opts.dryRun,
      finishedAt: finishedAt(),
    };

    if (!opts.dryRun) await this.recordRun(summary);
    this.logger.log(
      `merchant sync ${opts.dryRun ? '(dry run) ' : ''}done: ${pushed} pushed, ${skipped} skipped, ${failed} failed of ${rows.length}, ${removed} stale ${opts.dryRun ? 'to remove' : 'removed'}`,
    );
    return summary;
  }

  /**
   * Delete this integration's own listings whose offer id is not in `keep`.
   *
   * Only products whose primary data source is OUR API data source are
   * considered: anything added by hand, by a file feed or by another source is
   * not this integration's to remove. Returns how many were removed (or, in a
   * dry run, would be). Never throws — a failure here must not fail the push
   * that already succeeded; it is reported in `problems` instead.
   */
  private async pruneStale(
    cfg: MerchantConfig,
    keep: Set<string>,
    dryRun: boolean,
    problems: string[],
  ): Promise<number> {
    const ownSource = `accounts/${cfg.accountId}/dataSources/${cfg.dataSourceId}`;
    let listed: ListedMerchantProduct[];
    try {
      listed = await this.client.listProducts(cfg);
    } catch (e) {
      problems.push(`could not list Merchant Center products to remove stale ones: ${(e as Error).message}`);
      return 0;
    }

    const own = listed.filter((p) => p.dataSource === ownSource);
    if (listed.length && !own.length) {
      // Most likely the data source id in settings does not match the one the
      // products were pushed to. Say so rather than silently doing nothing.
      problems.push(
        `none of the ${listed.length} Merchant Center products belong to ${ownSource} — nothing removed`,
      );
      return 0;
    }

    const stale = own.filter((p) => p.offerId && !keep.has(p.offerId));
    if (!stale.length) return 0;

    const allowance = Math.max(MIN_PRUNE_ALLOWANCE, Math.floor(own.length * MAX_PRUNE_SHARE));
    if (stale.length > allowance) {
      problems.push(
        `${stale.length} of ${own.length} listings are no longer in the catalogue — more than the ` +
          `${allowance} allowed in one run, so none were removed. Check the catalogue before syncing again.`,
      );
      return 0;
    }

    if (dryRun) return stale.length;

    let removed = 0;
    for (const p of stale) {
      try {
        await this.client.deleteProduct(cfg, p.offerId, p.contentLanguage, p.feedLabel);
        removed++;
      } catch (e) {
        if (problems.length < 20) problems.push(`remove ${p.offerId}: ${(e as Error).message}`);
        this.logger.error(`merchant remove failed for ${p.offerId}: ${(e as Error).message}`);
      }
    }
    return removed;
  }

  /**
   * Active catalogue products with the storefront's own price rule applied:
   * cheapest live APPROVED offer, finalCustomerPayable falling back to that
   * offer's MRP; stock summed across every live approved offer's unexpired
   * batches. A product with no live approved offer comes back with price null
   * and the mapper drops it.
   */
  private async fetchSellableProducts(): Promise<CatalogProductForFeed[]> {
    const now = new Date();
    const products = await this.prisma.catalogProduct.findMany({
      where: { isActive: true, deletedAt: null },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        manufacturer: true,
        category: { select: { name: true } },
        images: {
          orderBy: [{ order: 'asc' }, { id: 'asc' }],
          take: 1,
          select: { url: true },
        },
        sellerOffers: {
          where: { isActive: true, deletedAt: null, approvalStatus: 'APPROVED' },
          orderBy: { mrp: 'asc' },
          select: {
            mrp: true,
            finalCustomerPayable: true,
            batches: {
              where: {
                stock: { gt: 0 },
                OR: [{ expiryDate: null }, { expiryDate: { gt: now } }],
              },
              select: { stock: true },
            },
          },
        },
      },
    });

    return products.map((p) => {
      const cheapest = p.sellerOffers[0];
      const price = cheapest ? Number(cheapest.finalCustomerPayable ?? cheapest.mrp) : null;
      const stock = p.sellerOffers.reduce(
        (sum, o) => sum + o.batches.reduce((s, b) => s + b.stock, 0),
        0,
      );
      return {
        id: p.id,
        slug: p.slug,
        name: p.name,
        description: p.description,
        manufacturer: p.manufacturer,
        category: p.category?.name ?? null,
        imageUrl: p.images[0]?.url ?? null,
        price,
        stock,
      };
    });
  }

  private empty(reason: string, dryRun: boolean, finishedAt: string): SyncSummary {
    return { ran: false, reason, total: 0, pushed: 0, skipped: 0, failed: 0, removed: 0, problems: [], dryRun, finishedAt };
  }

  /** Persist the last run so the admin panel can show when and how it went. */
  private async recordRun(summary: SyncSummary): Promise<void> {
    await this.prisma.systemSetting
      .upsert({
        where: { key: 'merchant.lastSync' },
        create: { key: 'merchant.lastSync', value: JSON.stringify(summary) },
        update: { value: JSON.stringify(summary) },
      })
      .catch((e) => this.logger.warn(`could not record merchant sync: ${(e as Error).message}`));
  }

  async lastRun(): Promise<SyncSummary | null> {
    const row = await this.prisma.systemSetting
      .findUnique({ where: { key: 'merchant.lastSync' } })
      .catch(() => null);
    if (!row) return null;
    try {
      return JSON.parse(row.value) as SyncSummary;
    } catch {
      return null;
    }
  }
}
