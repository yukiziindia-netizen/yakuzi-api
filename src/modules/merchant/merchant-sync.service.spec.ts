/**
 * Products deleted, deactivated or renamed on the storefront stopped being
 * pushed, but their Merchant Center listings were never removed. They lingered
 * until expiry pointing at a product page that 404s, and Google disapproved
 * every one as "Product page unavailable" (45 of 263 in December 2026).
 *
 * These pin the pruning that now removes them, and the guards that stop it from
 * ever removing something it should not.
 */
import { MerchantSyncService } from './merchant-sync.service';
import type { PrismaService } from '../../database/prisma.service';
import type { MerchantConfigService } from './merchant.config';
import type { MerchantClient, ListedMerchantProduct } from './merchant.client';

const ACCOUNT = '5858711343';
const SOURCE_ID = '111';
const OWN = `accounts/${ACCOUNT}/dataSources/${SOURCE_ID}`;
const OTHER = `accounts/${ACCOUNT}/dataSources/999`;

function catalogueRow(slug: string) {
  return {
    id: `id-${slug}`,
    slug,
    name: `Product ${slug}`,
    description: 'A figure',
    manufacturer: 'Yukizi',
    category: { name: 'Figures' },
    images: [{ url: `https://cdn.example/${slug}.jpg` }],
    sellerOffers: [
      { mrp: 1000, finalCustomerPayable: 900, batches: [{ stock: 2 }] },
    ],
  };
}

function listed(offerId: string, dataSource = OWN): ListedMerchantProduct {
  return { offerId, contentLanguage: 'en', feedLabel: 'IN', dataSource };
}

function build(opts: {
  catalogue: string[];
  inMerchant: ListedMerchantProduct[];
  listFails?: boolean;
  pushFailsFor?: string[];
}) {
  const prisma = {
    catalogProduct: {
      findMany: jest.fn().mockResolvedValue(opts.catalogue.map(catalogueRow)),
    },
    systemSetting: {
      upsert: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };
  const config = {
    load: jest.fn().mockResolvedValue({
      enabled: true,
      accountId: ACCOUNT,
      dataSourceId: SOURCE_ID,
      credentials: null,
      siteUrl: 'https://yukizi.com',
    }),
    problems: jest.fn().mockResolvedValue([]),
  };
  const client = {
    upsertProduct: jest.fn().mockImplementation(async (_cfg, product) => {
      if (opts.pushFailsFor?.includes(product.offerId))
        throw new Error('Merchant API 503: try later');
    }),
    listProducts: opts.listFails
      ? jest.fn().mockRejectedValue(new Error('Merchant API 403: denied'))
      : jest.fn().mockResolvedValue(opts.inMerchant),
    deleteProduct: jest.fn().mockResolvedValue(undefined),
  };
  const service = new MerchantSyncService(
    prisma as unknown as PrismaService,
    config as unknown as MerchantConfigService,
    client as unknown as MerchantClient,
  );
  return { service, client };
}

describe('MerchantSyncService stale listing removal', () => {
  it('removes our listings for products no longer in the catalogue', async () => {
    const { service, client } = build({
      catalogue: ['naruto', 'goku', 'luffy'],
      inMerchant: [
        listed('naruto'),
        listed('goku'),
        listed('luffy'),
        listed('deleted-iron-man'),
      ],
    });

    const summary = await service.syncAll();

    expect(summary.removed).toBe(1);
    expect(client.deleteProduct).toHaveBeenCalledTimes(1);
    expect(client.deleteProduct).toHaveBeenCalledWith(
      expect.anything(),
      'deleted-iron-man',
      'en',
      'IN',
    );
  });

  it('never touches products from another data source', async () => {
    const { service, client } = build({
      catalogue: ['naruto'],
      inMerchant: [listed('naruto'), listed('added-by-hand', OTHER)],
    });

    const summary = await service.syncAll();

    expect(summary.removed).toBe(0);
    expect(client.deleteProduct).not.toHaveBeenCalled();
  });

  it('keeps a product whose push failed — the failure may be transient', async () => {
    const { service, client } = build({
      catalogue: ['naruto', 'goku'],
      inMerchant: [listed('naruto'), listed('goku')],
      pushFailsFor: ['goku'],
    });

    const summary = await service.syncAll();

    expect(summary.failed).toBe(1);
    expect(client.deleteProduct).not.toHaveBeenCalled();
  });

  it('refuses a mass removal and says why', async () => {
    const catalogue = ['a', 'b'];
    const inMerchant = [
      ...catalogue,
      ...Array.from({ length: 30 }, (_, i) => `gone-${i}`),
    ].map((id) => listed(id));
    const { service, client } = build({ catalogue, inMerchant });

    const summary = await service.syncAll();

    expect(summary.removed).toBe(0);
    expect(client.deleteProduct).not.toHaveBeenCalled();
    expect(summary.problems.join(' ')).toMatch(/none were removed/);
  });

  it('does not prune when nothing was pushed (an empty catalogue query is not an empty shop)', async () => {
    const { service, client } = build({
      catalogue: [],
      inMerchant: [listed('naruto')],
    });

    const summary = await service.syncAll();

    expect(client.listProducts).not.toHaveBeenCalled();
    expect(client.deleteProduct).not.toHaveBeenCalled();
    expect(summary.removed).toBe(0);
  });

  it('a dry run reports what it would remove without removing it', async () => {
    const { service, client } = build({
      catalogue: ['naruto'],
      inMerchant: [listed('naruto'), listed('renamed-old-slug')],
    });

    const summary = await service.syncAll({ dryRun: true });

    expect(summary.removed).toBe(1);
    expect(client.upsertProduct).not.toHaveBeenCalled();
    expect(client.deleteProduct).not.toHaveBeenCalled();
  });

  it('a listing failure is reported, and the push still counts', async () => {
    const { service, client } = build({
      catalogue: ['naruto'],
      inMerchant: [],
      listFails: true,
    });

    const summary = await service.syncAll();

    expect(summary.pushed).toBe(1);
    expect(summary.removed).toBe(0);
    expect(client.deleteProduct).not.toHaveBeenCalled();
    expect(summary.problems.join(' ')).toMatch(/could not list/);
  });
});
