import { beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';

import { connectDB } from '@/lib/db';
import Annonce from '@/models/annonce.model';
import Category from '@/models/category.model';
import Product from '@/models/product.model';
import { GET as getShops } from '@/app/api/public/shops/route';

let seq = 0;

async function createShop(
  name: string,
  shop: { address?: string; description?: string; isActive?: boolean } = {},
  product: { name?: string; description?: string } = {},
  categoryName = 'Divers',
): Promise<string> {
  seq += 1;
  const { insertedId } = await mongoose.connection.collection('users').insertOne({
    slug: `boutique-rech-${seq}`, phone: `7200000${seq}`, countryCode: '226', password: 'hashed',
    role: 'user', isActive: true, name, address: '', description: '', ...shop,
  });
  const shopId = insertedId.toString();
  const cat = await Category.create({ shopId, name: categoryName, normalizedName: categoryName.toLowerCase() });
  await Product.create({ shopId, categoryId: cat._id, name: 'Article', price: 1000, ...product });
  return shopId;
}

async function search(term: string): Promise<string[]> {
  const res = await getShops(new Request(`http://test.local/api/public/shops?search=${encodeURIComponent(term)}`));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.data.totalItems).toBe(body.data.shops.length);
  return body.data.shops.map((s: { name: string }) => s.name).sort();
}

describe('annuaire public : recherche', () => {
  beforeEach(async () => {
    await connectDB();
    await Promise.all(['users', 'categories', 'products', 'annonces']
      .map(c => mongoose.connection.collection(c).deleteMany({})));
  });

  it('cherche dans le nom, l’adresse et la description de la boutique', async () => {
    await createShop('Awa Mode', { address: 'Patte d’Oie, Ouagadougou', description: 'Pagnes et bijoux' });
    await createShop('Autre');

    expect(await search('awa')).toEqual(['Awa Mode']);
    expect(await search('ouaga')).toEqual(['Awa Mode']);
    expect(await search("patte d'oie")).toEqual(['Awa Mode']);
    expect(await search('bijoux')).toEqual(['Awa Mode']);
  });

  it('cherche dans le nom et la description des produits, et dans leur catégorie', async () => {
    await createShop('A', {}, { name: 'Sac à main', description: 'Cuir véritable' }, 'Maroquinerie');
    await createShop('B', {}, { name: 'Chemise' }, 'Vêtements');

    expect(await search('sac')).toEqual(['A']);
    expect(await search('cuir')).toEqual(['A']);
    expect(await search('maroquinerie')).toEqual(['A']);
    expect(await search('vêtements')).toEqual(['B']);
  });

  it('ignore les accents et la casse, dans la saisie comme dans les données', async () => {
    await createShop('A', {}, { name: 'Écouteurs sans fil' });
    await createShop('B', {}, { name: 'the vert' });

    expect(await search('ECOUTEURS')).toEqual(['A']);
    expect(await search('thé')).toEqual(['B']);
  });

  it('plusieurs mots : chacun doit être trouvé quelque part dans la boutique', async () => {
    await createShop('A', { address: 'Bobo-Dioulasso' }, { name: 'Sac noir' });
    await createShop('B', { address: 'Ouagadougou' }, { name: 'Sac rouge' });

    expect(await search('sac')).toEqual(['A', 'B']);
    expect(await search('noir sac')).toEqual(['A']);
    expect(await search('sac ouagadougou')).toEqual(['B']);
    expect(await search('sac introuvable')).toEqual([]);
  });

  it('cherche dans les annonces en cours seulement', async () => {
    const a = await createShop('A');
    const b = await createShop('B');
    const day = 86_400_000;
    const base = { titre: 'Info', message: 'Soldes de Tabaski', type: 'promo' as const, active: true };
    await Annonce.create({ ...base, shopId: a, dateDebut: new Date(Date.now() - day) });
    await Annonce.create({ ...base, shopId: b, dateDebut: new Date(Date.now() - 3 * day), dateFin: new Date(Date.now() - day) });

    expect(await search('tabaski')).toEqual(['A']);
  });

  it('ne révèle ni produit masqué, ni catégorie vide, ni boutique inactive', async () => {
    const a = await createShop('A');
    const vide = await Category.create({ shopId: a, name: 'Fantome', normalizedName: 'fantome' });
    await Product.create({ shopId: a, categoryId: vide._id, name: 'Secret', price: 1, visibleInShop: false });
    await createShop('Cachée', { isActive: false }, { name: 'Montre' });

    expect(await search('secret')).toEqual([]);
    expect(await search('fantome')).toEqual([]);
    expect(await search('montre')).toEqual([]);
  });

  it('montre en premier les photos des produits trouvés, puis les plus récents', async () => {
    const shopId = await createShop('A');
    const divers = await Category.findOne({ shopId }).lean();
    const sacs = await Category.create({ shopId, name: 'Maroquinerie', normalizedName: 'maroquinerie' });
    const add = (name: string, day: number, categoryId: unknown = divers!._id, description = '') =>
      Product.create({ shopId, categoryId, name, description, price: 1000, image: `https://img.test/${day}.jpg`, createdAt: new Date(2026, 0, day) });
    await add('Sac noir', 1);
    await add('Sac rouge', 2);
    await add('Pochette', 3, sacs._id);
    for (let day = 4; day <= 8; day++) await add(`Robe ${day}`, day);

    const previews = async (query: string): Promise<string[]> => {
      const body = await (await getShops(new Request(`http://test.local/api/public/shops${query}`))).json();
      return body.data.shops[0].previewProducts.map((p: { name: string }) => p.name);
    };
    expect(await previews('')).toEqual(['Robe 8', 'Robe 7', 'Robe 6', 'Robe 5']);
    expect(await previews('?search=sac')).toEqual(['Sac rouge', 'Sac noir', 'Robe 8', 'Robe 7']);
    // Le produit contenant le plus de mots saisis passe devant
    expect((await previews('?search=sac%20noir')).slice(0, 2)).toEqual(['Sac noir', 'Sac rouge']);
    expect((await previews('?search=maroquinerie'))[0]).toBe('Pochette');
    // Mot trouvé dans la boutique seulement : ordre habituel
    expect((await previews('?search=A'))).toHaveLength(4);
  });

  it('traite les caractères spéciaux comme du texte', async () => {
    await createShop('A', {}, { name: 'Lot (x3) 50%' });

    expect(await search('(x3)')).toEqual(['A']);
    expect(await search('.*')).toEqual([]);
    expect(await search('[')).toEqual([]);
    expect(await search('\u0301')).toEqual(['A']);   // accent isolé : aucun mot, donc aucun filtre
  });
});
