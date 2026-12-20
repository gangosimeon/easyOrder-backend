import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';

import { PUT as updateRoute } from '@/app/api/products/[id]/route';
import Category from '@/models/category.model';
import GeststockLink from '@/models/geststock-link.model';
import Product from '@/models/product.model';
import { createShop, jsonRequest } from './helpers';

/**
 * Stock d'un produit dont la disponibilité vient de GestStock (lot 4) : en lecture seule pour le commerçant tant que
 * la liaison n'est pas révoquée. Les autres champs restent modifiables ; la requête n'est jamais refusée (l'écran
 * renvoie le formulaire entier).
 */

let phoneCounter = 0;
function phone(): string {
  phoneCounter += 1;
  return `75${String(phoneCounter).padStart(6, '0')}`;
}

async function setup(options: { link: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'NONE'; availabilityAt: Date | null; synced?: boolean }) {
  const shop = await createShop('Boutique Stock', phone());
  const shopOid = new mongoose.Types.ObjectId(shop.id);
  if (options.link !== 'NONE') {
    const revoked = options.link === 'REVOKED';
    await GeststockLink.create({
      shopId: shopOid, ...(revoked ? {} : { activeShopId: shopOid }), linkId: randomUUID(), status: options.link,
      companyCode: 'C', companyName: null, currency: 'XOF', scopes: ['catalog:read', 'stock:read'], warehouses: [],
      linkedAt: new Date(), lastStateSyncAt: null, revokedAt: revoked ? new Date() : null, suspensionReason: null,
      revocationReason: null, pendingSecretCreatedAt: null, ...(revoked ? {} : { encryptedSecret: 'k:iv:tag:data' }),
    });
  }
  const category = await Category.create({ shopId: shopOid, name: 'Cat', normalizedName: 'cat' });
  const product = await Product.create({
    shopId: shopOid, categoryId: category._id, name: 'Eau', price: 300, stock: 12, inStock: true,
    availabilityAt: options.availabilityAt,
    ...(options.synced === false ? {} : { external: { source: 'geststock', id: randomUUID(), version: 1 } }),
  });
  return { shop, productId: product._id.toString() };
}

async function put(token: string, productId: string, body: Record<string, unknown>) {
  return updateRoute(jsonRequest(`/api/products/${productId}`, body, { token, method: 'PUT' }), { params: Promise.resolve({ id: productId }) });
}

describe('Stock des produits synchronisés avec GestStock (lot 4)', () => {
  it.each(['ACTIVE', 'SUSPENDED'] as const)('disponibilité GestStock et liaison %s : stock et inStock ignorés, autres champs appliqués', async (link) => {
    const { shop, productId } = await setup({ link, availabilityAt: new Date('2026-12-20T10:00:00Z') });

    const response = await put(shop.token, productId, { stock: 99, inStock: false, name: 'Eau minérale', description: 'Bouteille 1,5 L' });

    expect(response.status).toBe(200);
    expect(await Product.findById(productId).lean()).toMatchObject({ stock: 12, inStock: true, name: 'Eau minérale', description: 'Bouteille 1,5 L' });
  });

  it('liaison révoquée : le stock redevient géré par la boutique', async () => {
    const { shop, productId } = await setup({ link: 'REVOKED', availabilityAt: new Date('2026-12-20T10:00:00Z') });
    await put(shop.token, productId, { stock: 3, inStock: true });
    expect(await Product.findById(productId).lean()).toMatchObject({ stock: 3 });
  });

  it('liaison active sans disponibilité reçue (pas de portée stock:read) : stock modifiable', async () => {
    const { shop, productId } = await setup({ link: 'ACTIVE', availabilityAt: null });
    await put(shop.token, productId, { stock: 4, inStock: false });
    expect(await Product.findById(productId).lean()).toMatchObject({ stock: 4, inStock: false });
  });

  it('produit indépendant : stock modifiable, même avec une liaison active', async () => {
    const { shop, productId } = await setup({ link: 'ACTIVE', availabilityAt: null, synced: false });
    await put(shop.token, productId, { stock: 5 });
    expect(await Product.findById(productId).lean()).toMatchObject({ stock: 5 });
  });

  it('availabilityAt n’est jamais modifiable par l’API boutique', async () => {
    const { shop, productId } = await setup({ link: 'NONE', availabilityAt: null });
    await put(shop.token, productId, { availabilityAt: '2030-01-01T00:00:00Z', name: 'Eau minérale' });
    const after = await Product.findById(productId).lean();
    expect(after?.availabilityAt ?? null).toBeNull();
    expect(after?.name).toBe('Eau minérale');
  });
});
