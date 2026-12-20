import { randomBytes, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PUT as updateRoute } from '@/app/api/products/[id]/route';
import { DELETE as withdrawRoute, POST as proposeRoute } from '@/app/api/integrations/geststock/products/[id]/price/route';
import { connectDB } from '@/lib/db';
import { GeststockError, type ChannelPriceView } from '@/lib/geststock-client';
import { encryptLinkSecret } from '@/lib/integration-crypto';
import Category from '@/models/category.model';
import GeststockLink from '@/models/geststock-link.model';
import Product from '@/models/product.model';
import User from '@/models/user.model';
import { applyChannelPrice } from '@/services/channel-price.service';
import { geststockClient } from '@/services/geststock-link.service';
import { createShop, jsonRequest } from './helpers';

/**
 * Prix des produits GestStock (lot 3, G22 ; plan § 5.1, D2) : seul le dernier prix approuvé dans GestStock est
 * commercialisable. JCMB le recopie avec sa version (`channelPrice`), affiche ce prix, et le commerçant ne le change
 * qu'en proposant un prix à GestStock (`POST /prices/proposals`), jamais en éditant le produit.
 */

const VARIABLES = [
  'GESTSTOCK_INTEGRATION_ENABLED',
  'GESTSTOCK_LINK_ENCRYPTION_KEY',
  'GESTSTOCK_LINK_ENCRYPTION_KEY_ID',
  'GESTSTOCK_API_ORIGIN',
  'GESTSTOCK_FRONTEND_ORIGIN',
  'GESTSTOCK_CLIENT_ID',
  'GESTSTOCK_CLIENT_SECRET',
  'GESTSTOCK_REDIRECT_URI',
] as const;

let phoneCounter = 0;
function phone(): string {
  phoneCounter += 1;
  return `74${String(phoneCounter).padStart(6, '0')}`;
}

function view(productId: string, overrides: Partial<ChannelPriceView> = {}): ChannelPriceView {
  return {
    productId,
    referencePrice: 6000,
    referenceVersion: 4,
    approved: { price: 6500, currency: 'XOF', priceVersion: 2, approvedAt: new Date('2026-12-01T09:00:00Z') },
    pending: null,
    referenceChangedSinceApproval: false,
    ...overrides,
  };
}

describe('Prix des produits GestStock (lot 3, G22 ; D2)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    await connectDB();
    await GeststockLink.init();
    await Product.init();
    for (const name of VARIABLES) saved[name] = process.env[name];
    process.env.GESTSTOCK_INTEGRATION_ENABLED = 'true';
    process.env.GESTSTOCK_LINK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.GESTSTOCK_LINK_ENCRYPTION_KEY_ID = 'k-prix';
    process.env.GESTSTOCK_API_ORIGIN = 'https://api.geststock.test';
    process.env.GESTSTOCK_FRONTEND_ORIGIN = 'https://app.geststock.test';
    process.env.GESTSTOCK_CLIENT_ID = 'jcmb';
    process.env.GESTSTOCK_CLIENT_SECRET = randomBytes(16).toString('hex');
    process.env.GESTSTOCK_REDIRECT_URI = 'https://www.jecreemaboutique.com/integrations/geststock/callback';
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('appel réseau interdit dans les tests'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of VARIABLES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  /** Boutique avec liaison (ACTIVE par défaut), un produit GestStock et un produit indépendant. */
  async function setup(link: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'NONE' = 'ACTIVE') {
    const shop = await createShop('Boutique Prix', phone());
    await User.updateOne({ _id: shop.id }, { isActive: true });
    const shopOid = new mongoose.Types.ObjectId(shop.id);
    const linkId = randomUUID();
    if (link !== 'NONE') {
      const revoked = link === 'REVOKED';
      await GeststockLink.create({
        shopId: shopOid, ...(revoked ? {} : { activeShopId: shopOid }), linkId, status: link,
        companyCode: 'C', companyName: null, currency: 'XOF', scopes: ['catalog:read', 'price:propose'], warehouses: [],
        linkedAt: new Date(), lastStateSyncAt: null, revokedAt: revoked ? new Date() : null, suspensionReason: null,
        revocationReason: null, pendingSecretCreatedAt: null,
        ...(revoked ? {} : { encryptedSecret: encryptLinkSecret('secret-prix', { linkId, shopId: shop.id }) }),
      });
    }
    const category = await Category.create({ shopId: shopOid, name: 'Cat', normalizedName: 'cat' });
    const externalId = randomUUID();
    const product = await Product.create({
      shopId: shopOid, categoryId: category._id, name: 'Lunettes', price: 6000, externalPrice: 6000,
      external: { source: 'geststock', id: externalId, version: 4 },
    });
    const local = await Product.create({ shopId: shopOid, categoryId: category._id, name: 'Étui', price: 1500 });
    return { shop, linkId, externalId, productId: product._id.toString(), localId: local._id.toString() };
  }

  // --- Application d'un prix reçu --------------------------------------------------------------------

  describe('applyChannelPrice', () => {
    it('prix approuvé → recopié avec sa version ; devient le prix affiché', async () => {
      const { shop, externalId, productId } = await setup();
      expect(await applyChannelPrice(shop.id, view(externalId))).toBe(true);
      const prod = await Product.findById(productId).lean();
      expect(prod?.price).toBe(6500);
      expect(prod?.channelPrice).toMatchObject({
        approvedPrice: 6500, approvedVersion: 2, currency: 'XOF', referencePrice: 6000, referenceVersion: 4,
        pending: null, referenceChangedSinceApproval: false,
      });
      expect(prod?.channelPrice?.approvedAt?.toISOString()).toBe('2026-12-01T09:00:00.000Z');
    });

    it('aucun prix approuvé → prix affiché inchangé, proposition en attente recopiée', async () => {
      const { shop, externalId, productId } = await setup();
      const proposalId = randomUUID();
      await applyChannelPrice(shop.id, view(externalId, {
        approved: null, pending: { proposalId, price: 7000, status: 'PROPOSED', rejectionReason: null },
      }));
      const prod = await Product.findById(productId).lean();
      expect(prod?.price).toBe(6000);
      expect(prod?.channelPrice).toMatchObject({ approvedPrice: null, approvedVersion: null, pending: { proposalId, price: 7000, status: 'PROPOSED' } });
    });

    it('version approuvée plus ancienne que celle connue → ignorée (jamais de retour en arrière)', async () => {
      const { shop, externalId, productId } = await setup();
      await applyChannelPrice(shop.id, view(externalId, { approved: { price: 7000, currency: 'XOF', priceVersion: 5, approvedAt: new Date() } }));
      expect(await applyChannelPrice(shop.id, view(externalId))).toBe(false);
      expect(await applyChannelPrice(shop.id, view(externalId, { approved: null }))).toBe(false);
      expect((await Product.findById(productId).lean())?.price).toBe(7000);
    });

    it('même version approuvée → appliquée (proposition et alerte mises à jour)', async () => {
      const { shop, externalId, productId } = await setup();
      await applyChannelPrice(shop.id, view(externalId));
      await applyChannelPrice(shop.id, view(externalId, {
        referenceChangedSinceApproval: true,
        pending: { proposalId: randomUUID(), price: 6800, status: 'REJECTED', rejectionReason: 'Marge' },
      }));
      expect((await Product.findById(productId).lean())?.channelPrice).toMatchObject({
        referenceChangedSinceApproval: true, pending: { status: 'REJECTED', rejectionReason: 'Marge' },
      });
    });

    it('produit inconnu ou indépendant → rien', async () => {
      const { shop, localId } = await setup();
      expect(await applyChannelPrice(shop.id, view(randomUUID()))).toBe(false);
      expect(await applyChannelPrice(shop.id, view(localId))).toBe(false);
      expect((await Product.findById(localId).lean())?.price).toBe(1500);
    });
  });

  // --- Modification du produit par le commerçant ------------------------------------------------------

  describe('PUT /api/products/[id]', () => {
    async function put(token: string, productId: string, body: Record<string, unknown>) {
      return updateRoute(jsonRequest(`/api/products/${productId}`, body, { token, method: 'PUT' }), { params: Promise.resolve({ id: productId }) });
    }

    it.each(['ACTIVE', 'SUSPENDED'] as const)('produit GestStock, liaison %s : prix, prix barré et promotion ignorés ; autres champs appliqués', async (link) => {
      const { shop, productId } = await setup(link);
      const response = await put(shop.token, productId, { price: 100, originalPrice: 9000, promotion: 50, name: 'Lunettes de soleil' });
      expect(response.status).toBe(200);
      const prod = await Product.findById(productId).lean();
      expect(prod).toMatchObject({ price: 6000, name: 'Lunettes de soleil' });
      expect(prod?.originalPrice).toBeUndefined();
      expect(prod?.promotion).toBeUndefined();
    });

    it('liaison révoquée : le prix redevient géré par la boutique', async () => {
      const { shop, productId } = await setup('REVOKED');
      await put(shop.token, productId, { price: 5500 });
      expect((await Product.findById(productId).lean())?.price).toBe(5500);
    });

    it('produit indépendant : prix modifiable même avec une liaison active', async () => {
      const { shop, localId } = await setup('ACTIVE');
      await put(shop.token, localId, { price: 1800 });
      expect((await Product.findById(localId).lean())?.price).toBe(1800);
    });

    it('channelPrice n’est jamais modifiable par l’API boutique', async () => {
      const { shop, localId } = await setup('NONE');
      await put(shop.token, localId, { channelPrice: { approvedPrice: 1, approvedVersion: 99 } });
      expect((await Product.findById(localId).lean())?.channelPrice ?? null).toBeNull();
    });
  });

  // --- Proposition de prix --------------------------------------------------------------------------

  describe('POST /api/integrations/geststock/products/[id]/price', () => {
    function propose(token: string, productId: string, body: unknown, key?: string) {
      const req = jsonRequest(`/api/integrations/geststock/products/${productId}/price`, body, { token });
      if (key) req.headers.set('idempotency-key', key);
      return proposeRoute(req, { params: Promise.resolve({ id: productId }) });
    }

    it('relit le prix (version de référence courante), propose à GestStock, enregistre la réponse', async () => {
      const { shop, linkId, externalId, productId } = await setup();
      const proposalId = randomUUID();
      const read = vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([view(externalId, { referenceVersion: 7 })]);
      const send = vi.spyOn(geststockClient, 'proposePrice').mockResolvedValueOnce({
        created: true,
        price: view(externalId, { referenceVersion: 7, pending: { proposalId, price: 7200, status: 'PROPOSED', rejectionReason: null } }),
      });

      const response = await propose(shop.token, productId, { price: 7200, note: 'Prix du quartier' }, 'jcmb-ui-0000001');

      expect(response.status).toBe(200);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ linkId }), [externalId]);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ linkId }),
        { productId: externalId, price: 7200, currency: 'XOF', basedOnReferenceVersion: 7, note: 'Prix du quartier' },
        'jcmb-ui-0000001',
      );
      const body = await response.json();
      expect(body.data.channelPrice).toMatchObject({ approvedPrice: 6500, pending: { proposalId, price: 7200, status: 'PROPOSED' } });
      const prod = await Product.findById(productId).lean();
      expect(prod?.price).toBe(6500);
      expect(prod?.channelPrice?.pending).toMatchObject({ proposalId, status: 'PROPOSED' });
    });

    it('sans Idempotency-Key reçue : une clé est générée (format du contrat)', async () => {
      const { shop, externalId, productId } = await setup();
      vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([view(externalId)]);
      const send = vi.spyOn(geststockClient, 'proposePrice').mockResolvedValueOnce({ created: true, price: view(externalId) });
      await propose(shop.token, productId, { price: 7000 });
      expect(send.mock.calls[0][2]).toMatch(/^[A-Za-z0-9._:-]{8,100}$/);
      expect(send.mock.calls[0][1]).not.toHaveProperty('note');
    });

    it.each([
      ['prix nul', { price: 0 }],
      ['prix négatif', { price: -5 }],
      ['trois décimales', { price: 10.123 }],
      ['prix texte', { price: '7000' }],
      ['note trop longue', { price: 7000, note: 'x'.repeat(501) }],
      ['champ inconnu', { price: 7000, currency: 'EUR' }],
    ])('corps invalide (%s) → 400 sans appel à GestStock', async (_name, body) => {
      const { shop, productId } = await setup();
      const read = vi.spyOn(geststockClient, 'getChannelPrices');
      const response = await propose(shop.token, productId, body);
      expect(response.status).toBe(400);
      expect(read).not.toHaveBeenCalled();
    });

    it('Idempotency-Key hors format → 400', async () => {
      const { shop, productId } = await setup();
      expect((await propose(shop.token, productId, { price: 7000 }, 'clé invalide')).status).toBe(400);
    });

    it('produit indépendant ou d’une autre boutique → 404 PRODUCT_NOT_FOUND', async () => {
      const { shop, localId } = await setup();
      const other = await setup();
      expect((await propose(shop.token, localId, { price: 7000 })).status).toBe(404);
      const response = await propose(shop.token, other.productId, { price: 7000 });
      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe('PRODUCT_NOT_FOUND');
    });

    it('sans liaison → 404 LINK_NOT_FOUND', async () => {
      const { shop, productId } = await setup('NONE');
      const response = await propose(shop.token, productId, { price: 7000 });
      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe('LINK_NOT_FOUND');
    });

    it.each([
      ['PRICE_VERSION_MISMATCH', 422, 409, 'REFERENCE_PRICE_CHANGED'],
      ['PRODUCT_ARCHIVED', 422, 409, 'PRODUCT_ARCHIVED'],
      ['PRICE_CURRENCY_MISMATCH', 422, 409, 'CURRENCY_MISMATCH'],
      ['INSUFFICIENT_SCOPE', 403, 403, 'PRICE_PROPOSAL_NOT_ALLOWED'],
      ['LINK_SUSPENDED', 403, 409, 'LINK_SUSPENDED'],
      ['IDEMPOTENCY_KEY_REUSED', 409, 409, 'IDEMPOTENCY_KEY_REUSED'],
    ])('refus GestStock %s → %i côté GestStock, %i %s pour l’écran', async (code, status, expected, routeCode) => {
      const { shop, externalId, productId } = await setup();
      vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([view(externalId)]);
      vi.spyOn(geststockClient, 'proposePrice').mockRejectedValueOnce(new GeststockError('REJECTED', { status, code }));
      const response = await propose(shop.token, productId, { price: 7000 });
      expect(response.status).toBe(expected);
      expect((await response.json()).code).toBe(routeCode);
    });

    it('produit absent de la réponse GestStock (supprimé chez GestStock) → 404 sans proposition', async () => {
      const { shop, productId } = await setup();
      vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([]);
      const send = vi.spyOn(geststockClient, 'proposePrice');
      expect((await propose(shop.token, productId, { price: 7000 })).status).toBe(404);
      expect(send).not.toHaveBeenCalled();
    });

    it('GestStock indisponible → 503 GESTSTOCK_UNAVAILABLE', async () => {
      const { shop, productId } = await setup();
      vi.spyOn(geststockClient, 'getChannelPrices').mockRejectedValueOnce(new GeststockError('UNAVAILABLE', { status: 503 }));
      const response = await propose(shop.token, productId, { price: 7000 });
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('GESTSTOCK_UNAVAILABLE');
    });

    it('non authentifié → 401', async () => {
      const { productId } = await setup();
      expect((await proposeRoute(jsonRequest(`/api/integrations/geststock/products/${productId}/price`, { price: 7000 }), { params: Promise.resolve({ id: productId }) })).status).toBe(401);
    });
  });

  // --- Retrait d'une proposition --------------------------------------------------------------------

  describe('DELETE /api/integrations/geststock/products/[id]/price', () => {
    function withdraw(token: string, productId: string) {
      return withdrawRoute(jsonRequest(`/api/integrations/geststock/products/${productId}/price`, undefined, { token, method: 'DELETE' }), { params: Promise.resolve({ id: productId }) });
    }

    it('proposition en attente → retirée chez GestStock puis prix relu et enregistré', async () => {
      const { shop, externalId, productId } = await setup();
      const proposalId = randomUUID();
      await applyChannelPrice(shop.id, view(externalId, { pending: { proposalId, price: 7200, status: 'PROPOSED', rejectionReason: null } }));
      const remove = vi.spyOn(geststockClient, 'withdrawPriceProposal').mockResolvedValueOnce(undefined);
      vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([
        view(externalId, { pending: { proposalId, price: 7200, status: 'WITHDRAWN', rejectionReason: null } }),
      ]);

      const response = await withdraw(shop.token, productId);

      expect(response.status).toBe(200);
      expect(remove).toHaveBeenCalledWith(expect.anything(), proposalId);
      expect((await Product.findById(productId).lean())?.channelPrice?.pending?.status).toBe('WITHDRAWN');
    });

    it('aucune proposition en attente → 409 NO_PENDING_PROPOSAL sans appel', async () => {
      const { shop, externalId, productId } = await setup();
      await applyChannelPrice(shop.id, view(externalId));
      const remove = vi.spyOn(geststockClient, 'withdrawPriceProposal');
      const response = await withdraw(shop.token, productId);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('NO_PENDING_PROPOSAL');
      expect(remove).not.toHaveBeenCalled();
    });

    it('déjà décidée chez GestStock (409 PRICE_PROPOSAL_NOT_PENDING) → prix relu, 409 NO_PENDING_PROPOSAL', async () => {
      const { shop, externalId, productId } = await setup();
      const proposalId = randomUUID();
      await applyChannelPrice(shop.id, view(externalId, { pending: { proposalId, price: 7200, status: 'PROPOSED', rejectionReason: null } }));
      vi.spyOn(geststockClient, 'withdrawPriceProposal').mockRejectedValueOnce(new GeststockError('REJECTED', { status: 409, code: 'PRICE_PROPOSAL_NOT_PENDING' }));
      vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([
        view(externalId, { approved: { price: 7200, currency: 'XOF', priceVersion: 3, approvedAt: new Date() } }),
      ]);
      const response = await withdraw(shop.token, productId);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('NO_PENDING_PROPOSAL');
      expect((await Product.findById(productId).lean())?.price).toBe(7200);
    });
  });
});
