import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connectDB } from '@/lib/db';
import GeststockLink from '@/models/geststock-link.model';
import SyncState from '@/models/syncstate.model';
import {
  GeststockSyncRunner,
  PAUSE_RECHECK_MS,
  isSyncEnabled,
  runSyncLoop,
  syncTimingFromEnv,
} from '@/services/geststock-sync.service';
import type { ConsumeInput } from '@/services/catalog-consumer.service';

/**
 * Passage de synchronisation du catalogue GestStock (lot 3, J7 ; plan Q3 : conteneur dédié) :
 * parcourt les liaisons actives et lance le consommateur pour chacune.
 */

let phoneCounter = 0;

async function shopWithLink(status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' = 'ACTIVE', currency = 'XOF'): Promise<{ shopId: string; linkId: string }> {
  phoneCounter += 1;
  const user = await mongoose.connection.collection('users').insertOne({
    name: 'Boutique Sync', phone: `76${String(phoneCounter).padStart(6, '0')}`, countryCode: '226',
    password: 'hashed', role: 'user', slug: `boutique-sync-${randomUUID()}`,
  });
  const shopId = user.insertedId.toString();
  const linkId = randomUUID();
  await GeststockLink.create({
    shopId: new mongoose.Types.ObjectId(shopId),
    ...(status === 'REVOKED' ? {} : { activeShopId: new mongoose.Types.ObjectId(shopId) }),
    linkId, status, companyCode: 'SYNC', companyName: null, currency, scopes: ['catalog:read'], warehouses: [],
    linkedAt: new Date(), lastStateSyncAt: null, revokedAt: status === 'REVOKED' ? new Date() : null,
    suspensionReason: null, revocationReason: null, pendingSecretCreatedAt: null,
    ...(status === 'REVOKED' ? {} : { encryptedSecret: 'k:iv:tag:data' }),
  });
  return { shopId, linkId };
}

function fakeConsumer() {
  return {
    consume: vi.fn(async (_input: ConsumeInput) => {}),
    consumeImages: vi.fn(async (_input: ConsumeInput) => {}),
  };
}

describe('Passage de synchronisation GestStock', () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await connectDB();
    await GeststockLink.init();
    await SyncState.init();
  });

  // Base vidée avant chaque test par tests/setup.ts : le passage parcourt toute la collection.
  beforeEach(() => {
    for (const name of ['GESTSTOCK_SYNC_ENABLED', 'GESTSTOCK_INTEGRATION_ENABLED']) saved[name] = process.env[name];
    process.env.GESTSTOCK_SYNC_ENABLED = 'true';
    process.env.GESTSTOCK_INTEGRATION_ENABLED = 'true';
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.restoreAllMocks();
  });

  it('désactivé par défaut : sans GESTSTOCK_SYNC_ENABLED=true, ou sans l’intégration, rien n’est lu ni appelé', async () => {
    await shopWithLink();
    for (const [sync, integration] of [[undefined, 'true'], ['false', 'true'], ['true', undefined]] as const) {
      if (sync === undefined) delete process.env.GESTSTOCK_SYNC_ENABLED;
      else process.env.GESTSTOCK_SYNC_ENABLED = sync;
      if (integration === undefined) delete process.env.GESTSTOCK_INTEGRATION_ENABLED;
      else process.env.GESTSTOCK_INTEGRATION_ENABLED = integration;
      expect(isSyncEnabled()).toBe(false);
      const consumer = fakeConsumer();
      const report = await new GeststockSyncRunner({ consumer }).runOnce();
      expect(report.enabled).toBe(false);
      expect(consumer.consume).not.toHaveBeenCalled();
    }
    expect(await SyncState.countDocuments()).toBe(0);
  });

  it('liaisons actives seulement : catalogue puis images, avec la devise de la liaison', async () => {
    const active = await shopWithLink('ACTIVE', 'XOF');
    await shopWithLink('SUSPENDED');
    await shopWithLink('REVOKED');
    const consumer = fakeConsumer();

    const report = await new GeststockSyncRunner({ consumer }).runOnce();

    expect(report).toMatchObject({ enabled: true, links: 1, processed: 1, failed: 0, stoppedByBudget: false });
    expect(consumer.consume).toHaveBeenCalledTimes(1);
    const input = consumer.consume.mock.calls[0][0];
    expect(input).toMatchObject({ linkId: active.linkId, shopId: active.shopId, expectedCurrency: 'XOF' });
    expect(input.credentials.linkId).toBe(active.linkId);
    expect(consumer.consumeImages).toHaveBeenCalledWith(input);
    expect(consumer.consume.mock.invocationCallOrder[0]).toBeLessThan(consumer.consumeImages.mock.invocationCallOrder[0]);
  });

  it('commandes (lot 5) : traitées après le catalogue et les images, avec la même liaison', async () => {
    const active = await shopWithLink('ACTIVE');
    const consumer = fakeConsumer();
    const orders = { run: vi.fn(async (_input: ConsumeInput) => {}) };

    await new GeststockSyncRunner({ consumer, orders }).runOnce();

    expect(orders.run).toHaveBeenCalledTimes(1);
    expect(orders.run.mock.calls[0][0]).toMatchObject({ linkId: active.linkId, shopId: active.shopId });
    expect(consumer.consumeImages.mock.invocationCallOrder[0]).toBeLessThan(orders.run.mock.invocationCallOrder[0]);
  });

  it('nouvelle liaison : état créé en SNAPSHOT_REQUIRED, le catalogue existant est copié par l’instantané initial', async () => {
    const { linkId } = await shopWithLink();
    let statusSeenByConsumer: string | undefined;
    const consumer = fakeConsumer();
    consumer.consume.mockImplementationOnce(async () => {
      statusSeenByConsumer = (await SyncState.findOne({ linkId }).lean())?.status;
    });

    await new GeststockSyncRunner({ consumer }).runOnce();

    expect(statusSeenByConsumer).toBe('SNAPSHOT_REQUIRED');
    const state = await SyncState.findOne({ linkId }).lean();
    expect(state).toMatchObject({ after: 0, acknowledgedSeq: 0 });
  });

  it('état existant : jamais réinitialisé (curseur et statut conservés)', async () => {
    const { linkId } = await shopWithLink();
    await SyncState.create({ linkId, after: 42, acknowledgedSeq: 40, status: 'IDLE' });

    await new GeststockSyncRunner({ consumer: fakeConsumer() }).runOnce();

    expect(await SyncState.findOne({ linkId }).lean()).toMatchObject({ after: 42, acknowledgedSeq: 40, status: 'IDLE' });
  });

  it('PAUSED (liaison suspendue chez GestStock) : relancé en IDLE après le délai de revérification, pas avant', async () => {
    const recent = await shopWithLink();
    const old = await shopWithLink();
    await SyncState.create({ linkId: recent.linkId, after: 5, acknowledgedSeq: 5, status: 'PAUSED' });
    await SyncState.create({ linkId: old.linkId, after: 7, acknowledgedSeq: 7, status: 'PAUSED' });
    // Horodatage ancien posé sans passer par Mongoose (qui remettrait updatedAt à maintenant).
    await SyncState.collection.updateOne({ linkId: old.linkId }, { $set: { updatedAt: new Date(Date.now() - PAUSE_RECHECK_MS - 1000) } });

    const consumer = fakeConsumer();
    await new GeststockSyncRunner({ consumer }).runOnce();

    expect((await SyncState.findOne({ linkId: recent.linkId }).lean())?.status).toBe('PAUSED');
    expect(await SyncState.findOne({ linkId: old.linkId }).lean()).toMatchObject({ status: 'IDLE', after: 7 });
    // En pause depuis peu : ni flux ni images (aucune écriture qui rajeunirait la pause).
    expect(consumer.consume.mock.calls.map((c) => c[0].linkId)).toEqual([old.linkId]);
    expect(consumer.consumeImages.mock.calls.map((c) => c[0].linkId)).toEqual([old.linkId]);
  });

  it('erreur sur une liaison : journalisée, les autres liaisons sont traitées', async () => {
    const first = await shopWithLink();
    const second = await shopWithLink();
    const consumer = fakeConsumer();
    consumer.consume.mockImplementation(async (input) => {
      if (input.linkId === first.linkId) throw new Error('panne simulée');
    });

    const report = await new GeststockSyncRunner({ consumer }).runOnce();

    expect(report).toMatchObject({ links: 2, processed: 1, failed: 1 });
    expect(consumer.consume.mock.calls.map((c) => c[0].linkId).sort()).toEqual([first.linkId, second.linkId].sort());
  });

  it('boucle : un passage par intervalle ; arrêt demandé → fin après le passage en cours, sans nouveau passage', async () => {
    const controller = new AbortController();
    const runOnce = vi.fn(async () => ({ enabled: true, links: 0, processed: 0, failed: 0, stoppedByBudget: false }));
    const waits: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      waits.push(ms);
      if (waits.length === 2) controller.abort();
    });

    await runSyncLoop({ runner: { runOnce }, intervalMs: 60_000, budgetMs: 40_000, signal: controller.signal, sleep });

    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(runOnce).toHaveBeenCalledWith(40_000);
    expect(waits).toEqual([60_000, 60_000]);
  });

  it('boucle : une erreur inattendue d’un passage n’arrête pas la boucle', async () => {
    const controller = new AbortController();
    const runOnce = vi.fn()
      .mockRejectedValueOnce(new Error('Mongo indisponible'))
      .mockResolvedValue({ enabled: true, links: 0, processed: 0, failed: 0, stoppedByBudget: false });
    let turns = 0;
    const sleep = vi.fn(async () => {
      turns += 1;
      if (turns === 2) controller.abort();
    });

    await runSyncLoop({ runner: { runOnce }, intervalMs: 1000, budgetMs: 1000, signal: controller.signal, sleep });

    expect(runOnce).toHaveBeenCalledTimes(2);
  });

  it('intervalle et budget lus dans l’environnement, bornés', () => {
    expect(syncTimingFromEnv({})).toEqual({ intervalMs: 60_000, budgetMs: 50_000 });
    expect(syncTimingFromEnv({ GESTSTOCK_SYNC_INTERVAL_SECONDS: '120' })).toEqual({ intervalMs: 120_000, budgetMs: 50_000 });
    // Trop court ou illisible : valeurs sûres.
    expect(syncTimingFromEnv({ GESTSTOCK_SYNC_INTERVAL_SECONDS: '1' }).intervalMs).toBe(15_000);
    expect(syncTimingFromEnv({ GESTSTOCK_SYNC_INTERVAL_SECONDS: 'abc' }).intervalMs).toBe(60_000);
    expect(syncTimingFromEnv({ GESTSTOCK_SYNC_BUDGET_SECONDS: '0' }).budgetMs).toBe(50_000);
  });

  it('budget du passage dépassé : aucune nouvelle liaison commencée, le reste au passage suivant', async () => {
    await shopWithLink();
    await shopWithLink();
    await shopWithLink();
    let clock = 0;
    const consumer = fakeConsumer();
    consumer.consume.mockImplementation(async () => {
      clock += 30_000;
    });

    const report = await new GeststockSyncRunner({ consumer, now: () => clock }).runOnce(50_000);

    expect(consumer.consume).toHaveBeenCalledTimes(2);
    expect(report).toMatchObject({ links: 3, processed: 2, stoppedByBudget: true });
  });
});
