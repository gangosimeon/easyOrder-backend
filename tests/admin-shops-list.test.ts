import { beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';

import { connectDB } from '@/lib/db';
import { getAggregateShopStats, listAdminShops } from '@/services/admin-shop.service';

/**
 * Liste admin des boutiques et statistiques agrégées : le nombre de produits est
 * compté sans charger les fiches produits, et la pagination se fait avant le
 * comptage quand le tri et le filtre n'en dépendent pas.
 */

const BASE = 'https://example.test';

async function createShop(name: string, createdAt: Date, extra: Record<string, unknown> = {}) {
  const res = await mongoose.connection.collection('users').insertOne({
    name,
    phone: '70' + Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0'),
    countryCode: '226', password: 'hashed', role: 'user',
    slug: name.toLowerCase().replace(/\s+/g, '-') + '-' + new mongoose.Types.ObjectId().toString(),
    tokenVersion: 0,
    refreshTokens: [{ tokenHash: 'secret' }],
    createdAt,
    ...extra,
  });
  return res.insertedId;
}

async function addProducts(shopId: mongoose.Types.ObjectId, count: number) {
  if (!count) return;
  await mongoose.connection.collection('products').insertMany(
    Array.from({ length: count }, (_, i) => ({ shopId, name: `P${i}`, price: 100, image: 'data:image/png;base64,AAAA' })),
  );
}

describe('listAdminShops / getAggregateShopStats', () => {
  beforeAll(async () => {
    await connectDB();
  });

  async function seed() {
    const a = await createShop('Alpha', new Date('2026-01-01'));
    const b = await createShop('Bravo', new Date('2026-02-01'));
    const c = await createShop('Charlie', new Date('2026-03-01'));
    await mongoose.connection.collection('users').insertOne({
      name: 'Admin', phone: '70999999', role: 'admin', slug: 'admin-x', createdAt: new Date(),
    });
    await addProducts(a, 3);
    await addProducts(c, 1);
    const admin = await mongoose.connection.collection('users').findOne({ role: 'admin' });
    await addProducts(admin!._id as mongoose.Types.ObjectId, 5);
    return { a, b, c };
  }

  it('pagine par date et compte les produits de la page', async () => {
    await seed();
    const page1 = await listAdminShops({}, { sortField: 'createdAt', sortDir: 'desc' }, { page: 1, limit: 2 }, BASE);

    expect(page1.pagination.total).toBe(3);
    expect(page1.shops.map(s => s.name)).toEqual(['Charlie', 'Bravo']);
    expect(page1.shops.map(s => s.productCount)).toEqual([1, 0]);
    expect(page1.shops.map(s => s.status)).toEqual(['active', 'inactive']);

    const page2 = await listAdminShops({}, { sortField: 'createdAt', sortDir: 'desc' }, { page: 2, limit: 2 }, BASE);
    expect(page2.shops.map(s => [s.name, s.productCount])).toEqual([['Alpha', 3]]);
  });

  it('trie sur le nombre de produits', async () => {
    await seed();
    const res = await listAdminShops({}, { sortField: 'productCount', sortDir: 'desc' }, { page: 1, limit: 10 }, BASE);
    expect(res.shops.map(s => [s.name, s.productCount])).toEqual([['Alpha', 3], ['Charlie', 1], ['Bravo', 0]]);
  });

  it('filtre actives / inactives avec un total juste', async () => {
    await seed();
    const active = await listAdminShops({ status: 'active' }, { sortField: 'name', sortDir: 'asc' }, { page: 1, limit: 10 }, BASE);
    expect(active.pagination.total).toBe(2);
    expect(active.shops.map(s => s.name)).toEqual(['Alpha', 'Charlie']);

    const inactive = await listAdminShops({ status: 'inactive' }, { sortField: 'name', sortDir: 'asc' }, { page: 1, limit: 10 }, BASE);
    expect(inactive.pagination.total).toBe(1);
    expect(inactive.shops.map(s => s.name)).toEqual(['Bravo']);
  });

  it('ne renvoie ni mot de passe ni jetons', async () => {
    await seed();
    const res = await listAdminShops({}, { sortField: 'createdAt', sortDir: 'desc' }, { page: 1, limit: 10 }, BASE);
    const json = JSON.stringify(res);
    expect(json).not.toContain('hashed');
    expect(json).not.toContain('refreshTokens');
  });

  it('statistiques agrégées : boutiques uniquement, top par produits', async () => {
    await seed();
    const s = await getAggregateShopStats();
    expect(s.totalShops).toBe(3);
    expect(s.activeShops).toBe(2);
    expect(s.inactiveShops).toBe(1);
    expect(s.totalProducts).toBe(4);
    expect(s.topShops.map(t => [t.name, t.productCount])).toEqual([['Alpha', 3], ['Charlie', 1]]);
  });
});
