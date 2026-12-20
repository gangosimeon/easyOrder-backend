import { randomBytes, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DELETE as detachRoute, POST as matchRoute } from '@/app/api/integrations/geststock/products/[id]/match/route';
import { GET as searchRoute } from '@/app/api/integrations/geststock/products/search/route';
import { connectDB } from '@/lib/db';
import { GeststockError, type CatalogProductView, type ChannelPriceView } from '@/lib/geststock-client';
import { encryptLinkSecret } from '@/lib/integration-crypto';
import Category from '@/models/category.model';
import GeststockLink from '@/models/geststock-link.model';
import Product from '@/models/product.model';
import User from '@/models/user.model';
import { geststockClient } from '@/services/geststock-link.service';
import { createShop, jsonRequest } from './helpers';

/**
 * Rapprochement assisté (lot 3, J11 ; plan § 5.3) : un produit créé par le commerçant est associé à un produit
 * GestStock choisi dans la recherche (`GET /catalog/products/search`, portée `catalog:match`). Les champs détenus par
 * GestStock remplacent ceux de la boutique ; la fiche importée en double par la synchronisation est masquée, jamais
 * supprimée, et retrouve sa liaison si le commerçant détache son produit.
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
  return `75${String(phoneCounter).padStart(6, '0')}`;
}

describe('Rapprochement des produits GestStock (lot 3, J11)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    await connectDB();
    await GeststockLink.init();
    await Product.init();
    for (const name of VARIABLES) saved[name] = process.env[name];
    process.env.GESTSTOCK_INTEGRATION_ENABLED = 'true';
    process.env.GESTSTOCK_LINK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.GESTSTOCK_LINK_ENCRYPTION_KEY_ID = 'k-match';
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

  /**
   * Boutique liée ; catégorie GestStock synchronisée ; fiche importée par la synchronisation (`importedId`, produit
   * GestStock `gid`, version 5, prix approuvé et disponibilité) ; produit du commerçant (`localId`).
   */
  async function setup(options: { link?: boolean; imported?: boolean } = {}) {
    const shop = await createShop('Boutique Rapprochement', phone());
    await User.updateOne({ _id: shop.id }, { isActive: true });
    const shopOid = new mongoose.Types.ObjectId(shop.id);
    const linkId = randomUUID();
    if (options.link !== false) {
      await GeststockLink.create({
        shopId: shopOid, activeShopId: shopOid, linkId, status: 'ACTIVE',
        companyCode: 'C', companyName: null, currency: 'XOF',
        scopes: ['catalog:read', 'catalog:match', 'price:propose'], warehouses: [],
        linkedAt: new Date(), lastStateSyncAt: null, revokedAt: null, suspensionReason: null,
        revocationReason: null, pendingSecretCreatedAt: null,
        encryptedSecret: encryptLinkSecret('secret-match', { linkId, shopId: shop.id }),
      });
    }
    const geststockCategoryId = randomUUID();
    const syncedCategory = await Category.create({
      shopId: shopOid, name: 'Céréales', normalizedName: 'cereales',
      external: { source: 'geststock', id: geststockCategoryId, version: 1 },
    });
    const localCategory = await Category.create({ shopId: shopOid, name: 'Épicerie', normalizedName: 'epicerie' });
    const gid = randomUUID();
    let importedId: string | null = null;
    if (options.imported !== false) {
      const imported = await Product.create({
        shopId: shopOid, categoryId: syncedCategory._id, name: 'Riz parfumé 25 kg', unit: 'UNIT',
        price: 18000, externalPrice: 18500, stock: 12, inStock: true, availabilityAt: new Date('2026-12-20T08:00:00Z'),
        image: 'https://cdn.test/geststock.jpg', imageSha256: 'sha-gs', imageVersion: 2, imageETag: 'sha-gs',
        external: { source: 'geststock', id: gid, version: 5 },
        channelPrice: {
          approvedPrice: 18000, approvedVersion: 3, approvedAt: new Date('2026-12-01T00:00:00Z'), currency: 'XOF',
          referencePrice: 18500, referenceVersion: 5, referenceChangedSinceApproval: false, pending: null,
          syncedAt: new Date(),
        },
      });
      importedId = imported._id.toString();
    }
    const local = await Product.create({
      shopId: shopOid, categoryId: localCategory._id, name: 'Riz 25kg', description: 'Mon riz', unit: 'sac',
      price: 19000, stock: 3, image: 'https://cdn.test/mine.jpg',
    });
    const candidate: CatalogProductView = {
      id: gid, sku: 'RIZ-25', name: 'Riz parfumé 25 kg', description: 'Sac de 25 kg', categoryId: geststockCategoryId,
      unit: 'UNIT', referencePrice: 18500, version: 7,
    };
    return {
      shop, linkId, gid, importedId, candidate, geststockCategoryId,
      syncedCategoryId: syncedCategory._id.toString(), localId: local._id.toString(), shopOid,
    };
  }

  function search(token: string, q: string | null) {
    const url = q === null ? '/api/integrations/geststock/products/search' : `/api/integrations/geststock/products/search?q=${encodeURIComponent(q)}`;
    return searchRoute(jsonRequest(url, undefined, { token, method: 'GET' }));
  }

  function match(token: string, productId: string, body: unknown) {
    return matchRoute(
      jsonRequest(`/api/integrations/geststock/products/${productId}/match`, body, { token }),
      { params: Promise.resolve({ id: productId }) }
    );
  }

  function detach(token: string, productId: string) {
    return detachRoute(
      jsonRequest(`/api/integrations/geststock/products/${productId}/match`, undefined, { token, method: 'DELETE' }),
      { params: Promise.resolve({ id: productId }) }
    );
  }

  // --- Recherche ------------------------------------------------------------------------------------------

  describe('GET /api/integrations/geststock/products/search', () => {
    it('candidats GestStock, avec la catégorie de la boutique et le produit déjà associé', async () => {
      const { shop, candidate, gid } = await setup();
      const other: CatalogProductView = { ...candidate, id: randomUUID(), name: 'Riz brisé', categoryId: randomUUID() };
      const spy = vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([candidate, other]);
      const response = await search(shop.token, ' riz ');
      expect(response.status).toBe(200);
      expect(spy.mock.calls[0][1]).toBe('riz');
      const { data } = await response.json();
      expect(data.items).toHaveLength(2);
      expect(data.items[0]).toMatchObject({ id: gid, name: 'Riz parfumé 25 kg', referencePrice: 18500, categoryName: 'Céréales', matchedProduct: null });
      expect(data.items[1]).toMatchObject({ categoryName: null, matchedProduct: null });
    });

    it('terme absent ou trop court → 400 sans appel à GestStock', async () => {
      const { shop } = await setup();
      const spy = vi.spyOn(geststockClient, 'searchCatalogProducts');
      expect((await search(shop.token, null)).status).toBe(400);
      expect((await search(shop.token, 'r')).status).toBe(400);
      expect(spy).not.toHaveBeenCalled();
    });

    it('liaison sans la portée catalog:match → 403 MATCH_NOT_ALLOWED', async () => {
      const { shop } = await setup();
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockRejectedValueOnce(new GeststockError('REJECTED', { status: 403, code: 'INSUFFICIENT_SCOPE' }));
      const response = await search(shop.token, 'riz');
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe('MATCH_NOT_ALLOWED');
    });

    it('sans liaison → 404 LINK_NOT_FOUND', async () => {
      const { shop } = await setup({ link: false });
      const response = await search(shop.token, 'riz');
      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe('LINK_NOT_FOUND');
    });
  });

  // --- Association -----------------------------------------------------------------------------------------

  describe('POST /api/integrations/geststock/products/[id]/match', () => {
    it('reprend la liaison de la fiche importée : champs GestStock, prix approuvé, stock ; image du commerçant gardée', async () => {
      const { shop, gid, importedId, candidate, localId, syncedCategoryId, shopOid } = await setup();
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([candidate]);
      const before = await Product.countDocuments({ shopId: shopOid });

      const response = await match(shop.token, localId, { geststockProductId: gid, q: 'riz' });
      expect(response.status).toBe(200);

      const local = await Product.findById(localId).lean();
      expect(local).toMatchObject({
        name: 'Riz parfumé 25 kg', description: 'Sac de 25 kg', unit: 'UNIT', externalPrice: 18500,
        price: 18000, stock: 12, inStock: true, image: 'https://cdn.test/mine.jpg',
        imageSha256: 'sha-gs', imageETag: 'sha-gs', visibleInShop: true,
        external: { source: 'geststock', id: gid, version: 7, matchedBy: shop.id },
      });
      expect(local?.categoryId.toString()).toBe(syncedCategoryId);
      expect(local?.external?.matchedAt).toBeInstanceOf(Date);
      expect(local?.channelPrice).toMatchObject({ approvedPrice: 18000, approvedVersion: 3 });
      expect(local?.availabilityAt?.toISOString()).toBe('2026-12-20T08:00:00.000Z');

      const imported = await Product.findById(importedId).lean();
      expect(imported?.external).toBeUndefined();
      expect(imported).toMatchObject({ visibleInShop: false, mergedExternal: { source: 'geststock', id: gid, version: 5 } });
      expect(imported?.mergedInto?.toString()).toBe(localId);
      expect(await Product.countDocuments({ shopId: shopOid })).toBe(before);
    });

    it('sans fiche importée : association, puis prix relu chez GestStock', async () => {
      const { shop, gid, candidate, localId } = await setup({ imported: false });
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([candidate]);
      const prices = vi.spyOn(geststockClient, 'getChannelPrices').mockResolvedValueOnce([{
        productId: gid, referencePrice: 18500, referenceVersion: 7, pending: null, referenceChangedSinceApproval: false,
        approved: { price: 18200, currency: 'XOF', priceVersion: 4, approvedAt: new Date() },
      } satisfies ChannelPriceView]);
      const response = await match(shop.token, localId, { geststockProductId: gid, q: 'riz' });
      expect(response.status).toBe(200);
      expect(prices.mock.calls[0][1]).toEqual([gid]);
      expect(await Product.findById(localId).lean()).toMatchObject({ price: 18200, external: { id: gid, version: 7 }, stock: 3 });
    });

    it('prix illisible chez GestStock : l’association reste faite, prix de la boutique non vendable', async () => {
      const { shop, gid, candidate, localId } = await setup({ imported: false });
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([candidate]);
      vi.spyOn(geststockClient, 'getChannelPrices').mockRejectedValueOnce(new GeststockError('UNAVAILABLE', { status: 503 }));
      expect((await match(shop.token, localId, { geststockProductId: gid, q: 'riz' })).status).toBe(200);
      const local = await Product.findById(localId).lean();
      expect(local?.external?.id).toBe(gid);
      expect(local?.channelPrice ?? null).toBeNull();
    });

    it('produit absent de la recherche → 404, rien de modifié', async () => {
      const { shop, gid, candidate, localId, importedId } = await setup();
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([{ ...candidate, id: randomUUID() }]);
      const response = await match(shop.token, localId, { geststockProductId: gid, q: 'riz' });
      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe('GESTSTOCK_PRODUCT_NOT_FOUND');
      expect((await Product.findById(localId).lean())?.external).toBeUndefined();
      expect((await Product.findById(importedId).lean())?.external?.id).toBe(gid);
    });

    it('catégorie GestStock pas encore dans la boutique → 409 CATEGORY_NOT_SYNCED', async () => {
      const { shop, gid, candidate, localId } = await setup();
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([{ ...candidate, categoryId: randomUUID() }]);
      const response = await match(shop.token, localId, { geststockProductId: gid, q: 'riz' });
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('CATEGORY_NOT_SYNCED');
      expect((await Product.findById(localId).lean())?.external).toBeUndefined();
    });

    it('produit déjà synchronisé → 409 PRODUCT_ALREADY_LINKED, sans appel', async () => {
      const { shop, gid, importedId } = await setup();
      const spy = vi.spyOn(geststockClient, 'searchCatalogProducts');
      const response = await match(shop.token, importedId!, { geststockProductId: gid, q: 'riz' });
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('PRODUCT_ALREADY_LINKED');
      expect(spy).not.toHaveBeenCalled();
    });

    it('produit GestStock déjà associé à un autre produit → 409, le premier rapprochement garde la liaison', async () => {
      const { shop, gid, candidate, localId, shopOid } = await setup();
      const second = await Product.create({ shopId: shopOid, categoryId: (await Product.findById(localId).lean())!.categoryId, name: 'Riz bis', price: 1 });
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValue([candidate]);
      expect((await match(shop.token, localId, { geststockProductId: gid, q: 'riz' })).status).toBe(200);
      const response = await match(shop.token, second._id.toString(), { geststockProductId: gid, q: 'riz' });
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('GESTSTOCK_PRODUCT_ALREADY_MATCHED');
      expect((await Product.findById(second._id).lean())?.external).toBeUndefined();
      expect((await Product.findById(localId).lean())?.external?.id).toBe(gid);
    });

    it('deux rapprochements simultanés vers le même produit GestStock : un seul réussit', async () => {
      const { shop, gid, candidate, localId, shopOid } = await setup();
      const categoryId = (await Product.findById(localId).lean())!.categoryId;
      const second = await Product.create({ shopId: shopOid, categoryId, name: 'Riz bis', price: 1 });
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValue([candidate]);
      const statuses = (await Promise.all([
        match(shop.token, localId, { geststockProductId: gid, q: 'riz' }),
        match(shop.token, second._id.toString(), { geststockProductId: gid, q: 'riz' }),
      ])).map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409]);
      expect(await Product.countDocuments({ shopId: shopOid, 'external.id': gid })).toBe(1);
    });

    it('corps invalide → 400', async () => {
      const { shop, localId } = await setup();
      expect((await match(shop.token, localId, { geststockProductId: 'pas-un-uuid', q: 'riz' })).status).toBe(400);
      expect((await match(shop.token, localId, { geststockProductId: randomUUID() })).status).toBe(400);
    });
  });

  // --- Détachement -----------------------------------------------------------------------------------------

  describe('DELETE /api/integrations/geststock/products/[id]/match', () => {
    it('le produit redevient indépendant (copie figée) et la fiche importée retrouve sa liaison', async () => {
      const { shop, gid, candidate, localId, importedId } = await setup();
      vi.spyOn(geststockClient, 'searchCatalogProducts').mockResolvedValueOnce([candidate]);
      await match(shop.token, localId, { geststockProductId: gid, q: 'riz' });

      const response = await detach(shop.token, localId);
      expect(response.status).toBe(200);
      const local = await Product.findById(localId).lean();
      expect(local?.external).toBeUndefined();
      expect(local?.channelPrice ?? null).toBeNull();
      expect(local?.availabilityAt ?? null).toBeNull();
      expect(local?.imageSha256 ?? null).toBeNull();
      expect(local).toMatchObject({ name: 'Riz parfumé 25 kg', price: 18000, image: 'https://cdn.test/mine.jpg' });

      const imported = await Product.findById(importedId).lean();
      expect(imported).toMatchObject({ visibleInShop: true, external: { source: 'geststock', id: gid, version: 7 } });
      expect(imported?.mergedInto ?? null).toBeNull();
    });

    it('fiche importée (jamais rapprochée) → 409 NOT_MATCHED', async () => {
      const { shop, importedId } = await setup();
      const response = await detach(shop.token, importedId!);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('NOT_MATCHED');
    });
  });
});
