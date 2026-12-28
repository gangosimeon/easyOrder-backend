import type { Types } from 'mongoose';
import Annonce from '@/models/annonce.model';
import Category from '@/models/category.model';
import Product from '@/models/product.model';

/** Bornes de la saisie : route publique, chaque mot coûte trois requêtes. */
const MAX_SEARCH_LENGTH = 100;
const MAX_WORDS = 6;

/** Variantes accentuées acceptées pour chaque lettre (MongoDB n'ignore pas les accents dans un $regex). */
const VARIANTS: Record<string, string> = {
  a: 'aàáâãäå', c: 'cç', e: 'eèéêë', i: 'iìíîï', n: 'nñ', o: 'oòóôõö', u: 'uùúûü', y: 'yýÿ', "'": "'’",
};

/** Motif insensible aux accents ; tout caractère spécial est échappé (pas de regex fournie par l'utilisateur). */
function toPattern(word: string): string {
  return [...word].map(char => {
    const variants = VARIANTS[char];
    if (variants) return `[${variants}][\u0300-\u036f]*`;
    return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
}

/** Mots de la recherche, en minuscules et sans accents. */
function toWords(search: string): string[] {
  const text = search.slice(0, MAX_SEARCH_LENGTH).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/’/g, "'");
  return [...new Set(text.split(/\s+/).filter(Boolean))].slice(0, MAX_WORDS);
}

/** Boutiques dont un produit visible (ou sa catégorie) ou une annonce en cours contient le mot. */
async function findShopIdsByContent(regex: object): Promise<Types.ObjectId[]> {
  const now = new Date();
  const [categoryIds, annonceShopIds] = await Promise.all([
    Category.distinct('_id', { name: regex }),
    Annonce.distinct('shopId', {
      active: true,
      dateDebut: { $lte: now },
      $and: [
        { $or: [{ dateFin: null }, { dateFin: { $gte: now } }] },
        { $or: [{ titre: regex }, { message: regex }] },
      ],
    }),
  ]);
  const productShopIds = await Product.distinct('shopId', {
    visibleInShop: { $ne: false },
    $or: [{ name: regex }, { description: regex }, { categoryId: { $in: categoryIds } }],
  });
  return [...productShopIds, ...annonceShopIds] as Types.ObjectId[];
}

/**
 * Conditions `$and` sur les boutiques : chaque mot saisi doit être présent quelque part, dans les informations
 * de la boutique, ses produits visibles, leurs catégories ou ses annonces en cours.
 */
export async function buildShopSearchConditions(search: string): Promise<Record<string, unknown>[]> {
  return Promise.all(toWords(search).map(async word => {
    const regex = { $regex: toPattern(word), $options: 'i' };
    const shopIds = await findShopIdsByContent(regex);
    return { $or: [{ name: regex }, { address: regex }, { description: regex }, { _id: { $in: shopIds } }] };
  }));
}
