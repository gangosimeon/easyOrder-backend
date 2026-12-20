import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { describe, expect, it, vi } from 'vitest';

import { POST as createOrderRoute } from '@/app/api/orders/route';
import { PATCH as updateStatusRoute } from '@/app/api/orders/[id]/route';
import { GeststockError, type GeststockClient, type OnlineOrderView } from '@/lib/geststock-client';
import Category from '@/models/category.model';
import GeststockLink from '@/models/geststock-link.model';
import Order from '@/models/order.model';
import Product from '@/models/product.model';
import { GeststockOrderSync, ORDER_RETRY_MAX_MS } from '@/services/geststock-order.service';
import { createShop, jsonRequest } from './helpers';

/**
 * Commandes transmises à GestStock (lot 5, G28 ; plan § 5.4) : instantané figé à la création (`TO_SEND`), envoi par
 * le processus de synchronisation avec renvois espacés, suivi du statut par `GET /online-orders/{id}`, annulation.
 */

let phoneCounter = 0;
function phone(): string {
  phoneCounter += 1;
  return `73${String(phoneCounter).padStart(6, '0')}`;
}

async function setup(options: { link?: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'NONE'; approved?: boolean } = {}) {
  const link = options.link ?? 'ACTIVE';
  const shop = await createShop('Boutique Commandes', phone());
  const shopOid = new mongoose.Types.ObjectId(shop.id);
  const linkId = randomUUID();
  if (link !== 'NONE') {
    const revoked = link === 'REVOKED';
    await GeststockLink.create({
      shopId: shopOid, ...(revoked ? {} : { activeShopId: shopOid }), linkId, status: link,
      companyCode: 'C', companyName: null, currency: 'XOF', scopes: ['catalog:read', 'orders:write'], warehouses: [],
      linkedAt: new Date(), lastStateSyncAt: null, revokedAt: revoked ? new Date() : null, suspensionReason: null,
      revocationReason: null, pendingSecretCreatedAt: null, ...(revoked ? {} : { encryptedSecret: 'k:iv:tag:data' }),
    });
  }
  const category = await Category.create({ shopId: shopOid, name: 'Cat', normalizedName: 'cat' });
  const externalId = randomUUID();
  const approved = options.approved ?? true;
  const geststock = await Product.create({
    shopId: shopOid, categoryId: category._id, name: 'Lunettes\u0007 de soleil', price: 650, externalPrice: 600, unit: 'pièce',
    external: { source: 'geststock', id: externalId, version: 4 },
    channelPrice: {
      approvedPrice: approved ? 650 : null, approvedVersion: approved ? 2 : null, approvedAt: approved ? new Date() : null,
      currency: approved ? 'XOF' : null, referencePrice: 600, referenceVersion: 4, referenceChangedSinceApproval: false,
      pending: null, syncedAt: new Date(),
    },
  });
  const local = await Product.create({ shopId: shopOid, categoryId: category._id, name: 'Étui', price: 1500 });
  return { shop, linkId, externalId, geststockId: geststock._id.toString(), localId: local._id.toString() };
}

function orderBody(items: { productId: string; quantity: number }[], overrides: Record<string, unknown> = {}) {
  return {
    customerName: 'Fatou K.', customerPhone: '22670000099',
    items: items.map((i) => ({ ...i, price: 1 })), total: 1,
    ...overrides,
  };
}

async function placeOrder(slug: string, body: unknown) {
  return createOrderRoute(jsonRequest(`/api/orders?shopSlug=${slug}`, body));
}

function view(overrides: Partial<OnlineOrderView> = {}): OnlineOrderView {
  return {
    orderId: randomUUID(), externalOrderId: 'x', status: 'RESERVED', reason: null,
    reservationExpiresAt: new Date(Date.now() + 30 * 60_000), ...overrides,
  };
}

function fakeClient(overrides: Partial<Record<'createOnlineOrder' | 'getOnlineOrder' | 'cancelOnlineOrder', unknown>> = {}) {
  const client = {
    createOnlineOrder: vi.fn(async () => ({ created: true, order: view() })),
    getOnlineOrder: vi.fn(async () => view()),
    cancelOnlineOrder: vi.fn(async () => view({ status: 'CANCELLED', reservationExpiresAt: null })),
    ...overrides,
  };
  return client as typeof client;
}

function syncInput(shopId: string, linkId: string) {
  return { linkId, shopId, credentials: { linkId, secret: () => 'secret' } };
}

describe('Commandes transmises à GestStock (lot 5)', () => {
  // --- Création de la commande -------------------------------------------------------------------------

  describe('POST /api/orders', () => {
    it('panier mixte, liaison active : instantané figé (lignes GestStock seules, fusionnées, prix validé et version)', async () => {
      const { shop, linkId, externalId, geststockId, localId } = await setup();
      const response = await placeOrder(shop.slug, orderBody(
        [{ productId: geststockId, quantity: 2 }, { productId: localId, quantity: 1 }, { productId: geststockId, quantity: 1 }],
        { note: 'Livrer\u0001 après 18 h\nMerci' },
      ));
      expect(response.status).toBe(201);
      const created = await Order.findById((await response.json()).data._id).lean();
      expect(created?.total).toBe(650 * 3 + 1500);
      expect(created?.geststock).toMatchObject({ linkId, transmission: 'TO_SEND', attempts: 0, cancelRequested: false, orderId: null, status: null });
      expect(created?.geststock?.request).toEqual({
        externalOrderId: created!._id.toString(),
        createdAt: created!.geststock!.request.createdAt,
        currency: 'XOF',
        customer: { name: 'Fatou K.', phone: '22670000099' },
        delivery: { mode: 'pickup' },
        note: 'Livrer après 18 h\nMerci',
        lines: [{ productId: externalId, quantity: 3, unitPrice: '650.00', priceVersion: 2, label: 'Lunettes de soleil' }],
      });
      expect(new Date(created!.geststock!.request.createdAt).toISOString()).toBe(created!.geststock!.request.createdAt);
    });

    it('livraison : mode et adresse transmis', async () => {
      const { shop, geststockId } = await setup();
      const response = await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }], { deliveryMode: 'delivery', deliveryAddress: 'Près du marché de Gounghin' }));
      const created = await Order.findById((await response.json()).data._id).lean();
      expect(created?.geststock?.request.delivery).toEqual({ mode: 'delivery', address: 'Près du marché de Gounghin' });
    });

    it('produit GestStock sans prix validé : commande refusée (400), rien enregistré', async () => {
      const { shop, geststockId } = await setup({ approved: false });
      const response = await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }]));
      expect(response.status).toBe(400);
      expect((await response.json()).message).toContain('prix en attente de validation');
      expect(await Order.countDocuments({ shopId: shop.id })).toBe(0);
    });

    it.each(['NONE', 'REVOKED'] as const)('sans liaison (%s) : commande comme avant, aucune transmission', async (link) => {
      const { shop, geststockId } = await setup({ link, approved: false });
      const response = await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }]));
      expect(response.status).toBe(201);
      expect((await Order.findById((await response.json()).data._id).lean())?.geststock ?? null).toBeNull();
    });

    it('liaison active, produits de la boutique seulement : aucune transmission', async () => {
      const { shop, localId } = await setup();
      const response = await placeOrder(shop.slug, orderBody([{ productId: localId, quantity: 1 }]));
      expect((await Order.findById((await response.json()).data._id).lean())?.geststock ?? null).toBeNull();
    });
  });

  // --- Envoi ---------------------------------------------------------------------------------------------

  describe('envoi par le processus de synchronisation', () => {
    async function pendingOrder(overrides: Record<string, unknown> = {}) {
      const ctx = await setup();
      const response = await placeOrder(ctx.shop.slug, orderBody([{ productId: ctx.geststockId, quantity: 1 }]));
      const id = (await response.json()).data._id as string;
      if (Object.keys(overrides).length) await Order.updateOne({ _id: id }, { $set: overrides });
      return { ...ctx, id };
    }

    it('TO_SEND → instantané envoyé tel quel ; SENT, identifiant GestStock, statut et échéance enregistrés', async () => {
      const { shop, linkId, id } = await pendingOrder();
      const remote = view({ status: 'RESERVED' });
      const client = fakeClient({ createOnlineOrder: vi.fn(async () => ({ created: true, order: remote })) });
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));

      const stored = await Order.findById(id).lean();
      expect(client.createOnlineOrder).toHaveBeenCalledWith(expect.objectContaining({ linkId }), stored!.geststock!.request);
      expect(stored?.geststock).toMatchObject({ transmission: 'SENT', orderId: remote.orderId, status: 'RESERVED', attempts: 1, lastError: null });
      expect(stored?.geststock?.reservationExpiresAt?.toISOString()).toBe(remote.reservationExpiresAt!.toISOString());
    });

    it('stock insuffisant chez GestStock : SENT avec le statut REJECTED_STOCK', async () => {
      const { shop, linkId, id } = await pendingOrder();
      const client = fakeClient({ createOnlineOrder: vi.fn(async () => ({ created: true, order: view({ status: 'REJECTED_STOCK', reservationExpiresAt: null }) })) });
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect((await Order.findById(id).lean())?.geststock).toMatchObject({ transmission: 'SENT', status: 'REJECTED_STOCK' });
    });

    it('GestStock indisponible : reste TO_SEND, renvoi espacé, les commandes suivantes attendent le prochain cycle', async () => {
      const { shop, linkId, geststockId, id } = await pendingOrder();
      const second = (await (await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 2 }]))).json()).data._id;
      const client = fakeClient({ createOnlineOrder: vi.fn(async () => { throw new GeststockError('UNAVAILABLE', { status: 503 }); }) });
      const before = Date.now();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));

      expect(client.createOnlineOrder).toHaveBeenCalledTimes(1);
      const stored = await Order.findById(id).lean();
      expect(stored?.geststock).toMatchObject({ transmission: 'TO_SEND', attempts: 1, lastError: 'UNAVAILABLE' });
      const delay = stored!.geststock!.nextAttemptAt!.getTime() - before;
      expect(delay).toBeGreaterThanOrEqual(55_000);
      expect(delay).toBeLessThanOrEqual(ORDER_RETRY_MAX_MS + 5_000);
      expect((await Order.findById(second).lean())?.geststock?.attempts).toBe(0);
    });

    it('renvois espacés de plus en plus, plafonnés', async () => {
      const { shop, linkId, id } = await pendingOrder({ 'geststock.attempts': 20 });
      const client = fakeClient({ createOnlineOrder: vi.fn(async () => { throw new GeststockError('TIMEOUT'); }) });
      const before = Date.now();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      const next = (await Order.findById(id).lean())!.geststock!.nextAttemptAt!.getTime();
      expect(next - before).toBeLessThanOrEqual(ORDER_RETRY_MAX_MS + 1_000);
      expect(next - before).toBeGreaterThanOrEqual(ORDER_RETRY_MAX_MS - 1_000);
    });

    it('429 : prochaine tentative après le Retry-After', async () => {
      const { shop, linkId, id } = await pendingOrder();
      const client = fakeClient({ createOnlineOrder: vi.fn(async () => { throw new GeststockError('RATE_LIMITED', { status: 429, retryAfterSeconds: 300 }); }) });
      const before = Date.now();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      const next = (await Order.findById(id).lean())!.geststock!.nextAttemptAt!.getTime();
      expect(next - before).toBeGreaterThanOrEqual(299_000);
    });

    it('refus définitif (422 PRICE_VERSION_MISMATCH) : FAILED avec le code ; la commande suivante est envoyée', async () => {
      const { shop, linkId, geststockId, id } = await pendingOrder();
      const second = (await (await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 2 }]))).json()).data._id;
      const createOnlineOrder = vi.fn()
        .mockRejectedValueOnce(new GeststockError('REJECTED', { status: 422, code: 'PRICE_VERSION_MISMATCH' }))
        .mockResolvedValueOnce({ created: true, order: view() });
      await new GeststockOrderSync(fakeClient({ createOnlineOrder }) as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect((await Order.findById(id).lean())?.geststock).toMatchObject({ transmission: 'FAILED', lastError: 'PRICE_VERSION_MISMATCH', attempts: 1 });
      expect((await Order.findById(second).lean())?.geststock?.transmission).toBe('SENT');
    });

    it('liaison suspendue chez GestStock : reste TO_SEND, nouvel essai plus tard', async () => {
      const { shop, linkId, id } = await pendingOrder();
      const client = fakeClient({ createOnlineOrder: vi.fn(async () => { throw new GeststockError('REJECTED', { status: 403, code: 'LINK_SUSPENDED' }); }) });
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect((await Order.findById(id).lean())?.geststock).toMatchObject({ transmission: 'TO_SEND', lastError: 'LINK_SUSPENDED' });
    });

    it('prochaine tentative dans le futur : rien envoyé', async () => {
      const { shop, linkId } = await pendingOrder({ 'geststock.nextAttemptAt': new Date(Date.now() + 60_000) });
      const client = fakeClient();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect(client.createOnlineOrder).not.toHaveBeenCalled();
    });

    it('commande d’une autre liaison : jamais envoyée avec celle-ci', async () => {
      const { shop, id } = await pendingOrder();
      const client = fakeClient();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, randomUUID()));
      expect(client.createOnlineOrder).not.toHaveBeenCalled();
      expect((await Order.findById(id).lean())?.geststock?.transmission).toBe('TO_SEND');
    });
  });

  // --- Suivi du statut ---------------------------------------------------------------------------------------

  describe('suivi du statut', () => {
    async function sentOrder(status: string, checkedAgoMs: number) {
      const ctx = await setup();
      const id = (await (await placeOrder(ctx.shop.slug, orderBody([{ productId: ctx.geststockId, quantity: 1 }]))).json()).data._id;
      const orderId = randomUUID();
      await Order.updateOne({ _id: id }, { $set: {
        'geststock.transmission': 'SENT', 'geststock.orderId': orderId, 'geststock.status': status,
        'geststock.statusCheckedAt': new Date(Date.now() - checkedAgoMs),
      } });
      return { ...ctx, id, orderId };
    }

    it('RESERVED vérifiée il y a plus d’une minute : relue par identifiant GestStock (expiration constatée)', async () => {
      const { shop, linkId, id, orderId } = await sentOrder('RESERVED', 120_000);
      const client = fakeClient({ getOnlineOrder: vi.fn(async () => view({ orderId, status: 'EXPIRED' })) });
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect(client.getOnlineOrder).toHaveBeenCalledWith(expect.objectContaining({ linkId }), orderId);
      const stored = await Order.findById(id).lean();
      expect(stored?.geststock?.status).toBe('EXPIRED');
      expect(Date.now() - stored!.geststock!.statusCheckedAt!.getTime()).toBeLessThan(5_000);
    });

    it('vérifiée récemment, ou statut final : pas relue', async () => {
      const recent = await sentOrder('RESERVED', 5_000);
      const final = await sentOrder('REJECTED_STOCK', 3_600_000);
      const client = fakeClient();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(recent.shop.id, recent.linkId));
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(final.shop.id, final.linkId));
      expect(client.getOnlineOrder).not.toHaveBeenCalled();
    });

    it('commande introuvable chez GestStock : statut NOT_FOUND, plus relue', async () => {
      const { shop, linkId, id } = await sentOrder('RESERVED', 120_000);
      const client = fakeClient({ getOnlineOrder: vi.fn(async () => { throw new GeststockError('REJECTED', { status: 404, code: 'ORDER_NOT_FOUND' }); }) });
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect((await Order.findById(id).lean())?.geststock?.status).toBe('NOT_FOUND');
    });
  });

  // --- Annulation ----------------------------------------------------------------------------------------

  describe('annulation par le commerçant', () => {
    async function cancel(token: string, id: string) {
      return updateStatusRoute(jsonRequest(`/api/orders/${id}`, { status: 'cancelled' }, { token, method: 'PATCH' }), { params: Promise.resolve({ id }) });
    }

    it('pas encore envoyée : jamais envoyée (ABANDONED)', async () => {
      const { shop, linkId, geststockId } = await setup();
      const id = (await (await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }]))).json()).data._id;
      expect((await cancel(shop.token, id)).status).toBe(200);
      const client = fakeClient();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect(client.createOnlineOrder).not.toHaveBeenCalled();
      expect((await Order.findById(id).lean())?.geststock).toMatchObject({ transmission: 'ABANDONED', cancelRequested: false });
    });

    it('envoyée et réservée : annulée chez GestStock (motif), statut CANCELLED', async () => {
      const { shop, linkId, geststockId } = await setup();
      const id = (await (await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }]))).json()).data._id;
      const orderId = randomUUID();
      await Order.updateOne({ _id: id }, { $set: { 'geststock.transmission': 'SENT', 'geststock.orderId': orderId, 'geststock.status': 'RESERVED', 'geststock.statusCheckedAt': new Date() } });
      await cancel(shop.token, id);
      expect((await Order.findById(id).lean())?.geststock?.cancelRequested).toBe(true);

      const client = fakeClient();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect(client.cancelOnlineOrder).toHaveBeenCalledWith(expect.objectContaining({ linkId }), orderId, 'Annulée par la boutique');
      expect((await Order.findById(id).lean())?.geststock).toMatchObject({ status: 'CANCELLED', cancelRequested: false });
    });

    it('non annulable chez GestStock (409) : statut relu, demande close', async () => {
      const { shop, linkId, geststockId } = await setup();
      const id = (await (await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }]))).json()).data._id;
      const orderId = randomUUID();
      await Order.updateOne({ _id: id }, { $set: { 'geststock.transmission': 'SENT', 'geststock.orderId': orderId, 'geststock.status': 'RESERVED', 'geststock.cancelRequested': true, 'geststock.statusCheckedAt': new Date() } });
      const client = fakeClient({
        cancelOnlineOrder: vi.fn(async () => { throw new GeststockError('REJECTED', { status: 409, code: 'ORDER_NOT_CANCELLABLE' }); }),
        getOnlineOrder: vi.fn(async () => view({ orderId, status: 'EXPIRED' })),
      });
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect((await Order.findById(id).lean())?.geststock).toMatchObject({ status: 'EXPIRED', cancelRequested: false });
    });

    it('annulation après un refus de stock : rien à annuler chez GestStock', async () => {
      const { shop, linkId, geststockId } = await setup();
      const id = (await (await placeOrder(shop.slug, orderBody([{ productId: geststockId, quantity: 1 }]))).json()).data._id;
      await Order.updateOne({ _id: id }, { $set: { 'geststock.transmission': 'SENT', 'geststock.orderId': randomUUID(), 'geststock.status': 'REJECTED_STOCK' } });
      await cancel(shop.token, id);
      const client = fakeClient();
      await new GeststockOrderSync(client as unknown as GeststockClient).run(syncInput(shop.id, linkId));
      expect(client.cancelOnlineOrder).not.toHaveBeenCalled();
      expect((await Order.findById(id).lean())?.geststock?.cancelRequested).toBe(false);
    });
  });
});
