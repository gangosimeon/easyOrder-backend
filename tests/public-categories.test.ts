import { beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';

import { connectDB } from '@/lib/db';
import Category from '@/models/category.model';
import Product from '@/models/product.model';
import { GET as getCategories } from '@/app/api/public/categories/route';
import { GET as getShops } from '@/app/api/public/shops/route';

let seq = 0;

async function createShop(name: string): Promise<string> {
  seq += 1;
  const user = await mongoose.connection.collection('users').insertOne({
    name, slug: `boutique-cat-${seq}`, phone: `7100000${seq}`, countryCode: '226',
    password: 'hashed', role: 'user', isActive: true,
  });
  return user.insertedId.toString();
}

const createCategory = (shopId: string, name: string) =>
  Category.create({ shopId, name, normalizedName: name.toLowerCase() });

const createProduct = (shopId: string, categoryId: unknown, visibleInShop = true) =>
  Product.create({ shopId, categoryId, name: 'Produit', price: 1000, visibleInShop });

async function categories(): Promise<{ name: string; count: number }[]> {
  const body = await (await getCategories()).json();
  return body.data.map((c: { name: string; count: number }) => ({ name: c.name, count: c.count }));
}

async function shops(query = ''): Promise<{ name: string; categories: { name: string }[] }[]> {
  const body = await (await getShops(new Request(`http://test.local/api/public/shops${query}`))).json();
  return body.data.shops;
}

describe('annuaire public : catégories sans produit', () => {
  beforeEach(async () => {
    await connectDB();
    await Promise.all(['users', 'categories', 'products'].map(c => mongoose.connection.collection(c).deleteMany({})));
  });

  it('ne renvoie pas une catégorie vide ou dont tous les produits sont masqués', async () => {
    const shop = await createShop('A');
    const full = await createCategory(shop, 'Tissus');
    const hidden = await createCategory(shop, 'Masquée');
    await createCategory(shop, 'Vide');
    await createProduct(shop, full._id);
    await createProduct(shop, full._id);
    await createProduct(shop, hidden._id, false);

    expect(await categories()).toEqual([{ name: 'Tissus', count: 1 }]);
  });

  it('le compteur et le filtre ne retiennent que les boutiques ayant un produit dans la catégorie', async () => {
    const a = await createShop('A');
    const b = await createShop('B');
    await createProduct(a, (await createCategory(a, 'Tissus'))._id);
    await createCategory(b, 'Tissus');   // vide chez B
    await createProduct(b, (await createCategory(b, 'Tablettes'))._id);

    expect(await categories()).toEqual([{ name: 'Tablettes', count: 1 }, { name: 'Tissus', count: 1 }]);
    expect((await shops('?category=Tissus')).map(s => s.name)).toEqual(['A']);

    const all = await shops();
    expect(all).toHaveLength(2);
    expect(all.find(s => s.name === 'B')!.categories.map(c => c.name)).toEqual(['Tablettes']);
  });
});
