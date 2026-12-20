import mongoose from 'mongoose';

import Product from '@/models/product.model';
import Category from '@/models/category.model';
import GeststockLink from '@/models/geststock-link.model';
import { CreateProductInput, UpdateProductInput } from '@/validators/product.validator';

export async function getProductsByShop(shopId: string, categoryId?: string) {
  const filter: Record<string, string> = { shopId };
  if (categoryId) filter.categoryId = categoryId;
  return Product.find(filter).sort({ createdAt: -1 }).lean();
}

export async function getProductById(id: string, shopId: string) {
  const prod = await Product.findOne({ _id: id, shopId }).lean();
  if (!prod) throw Object.assign(new Error('Produit introuvable'), { status: 404 });
  return prod;
}

export async function createProduct(shopId: string, data: CreateProductInput) {
  const catExists = await Category.exists({ _id: data.categoryId, shopId });
  if (!catExists) {
    throw Object.assign(new Error('Catégorie introuvable pour cette boutique'), { status: 400 });
  }
  return Product.create({ ...data, shopId });
}

export async function updateProduct(id: string, shopId: string, data: UpdateProductInput) {
  if (data.categoryId) {
    const catExists = await Category.exists({ _id: data.categoryId, shopId });
    if (!catExists) {
      throw Object.assign(new Error('Catégorie introuvable pour cette boutique'), { status: 400 });
    }
  }
  const changes: UpdateProductInput = { ...data };
  if ((changes.stock !== undefined || changes.inStock !== undefined) && (await isStockFromGeststock(id, shopId))) {
    // Lot 4 : le stock vient de GestStock ; ignoré sans refuser la requête (l'écran renvoie le formulaire entier).
    delete changes.stock;
    delete changes.inStock;
  }
  if (
    (changes.price !== undefined || changes.originalPrice !== undefined || changes.promotion !== undefined) &&
    (await isPriceFromGeststock(id, shopId))
  ) {
    // Lot 3 (G22, D2) : seul le prix approuvé dans GestStock est vendable ; il change par une proposition de prix.
    // Prix barré et promotion ignorés aussi : ils modifieraient le prix affiché. Requête jamais refusée (formulaire entier).
    delete changes.price;
    delete changes.originalPrice;
    delete changes.promotion;
  }
  const prod = await Product.findOneAndUpdate(
    { _id: id, shopId },
    { $set: changes },
    { new: true, runValidators: true }
  );
  if (!prod) throw Object.assign(new Error('Produit introuvable'), { status: 404 });
  return prod;
}

/**
 * Stock géré par GestStock (lot 4) : produit synchronisé ayant reçu au moins une disponibilité (`availabilityAt`),
 * et liaison de la boutique non révoquée. Après une révocation, la boutique reprend la main sur son stock.
 */
async function isStockFromGeststock(id: string, shopId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(shopId)) return false;
  const synced = await Product.exists({ _id: id, shopId, 'external.source': 'geststock', availabilityAt: { $ne: null } });
  if (!synced) return false;
  return (await GeststockLink.exists({ activeShopId: new mongoose.Types.ObjectId(shopId) })) !== null;
}

/**
 * Prix géré par GestStock (lot 3, G22 ; D2) : produit synchronisé et liaison de la boutique non révoquée (active ou
 * suspendue). Après une révocation, la boutique reprend la main sur son prix.
 */
async function isPriceFromGeststock(id: string, shopId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(shopId)) return false;
  const synced = await Product.exists({ _id: id, shopId, 'external.source': 'geststock' });
  if (!synced) return false;
  return (await GeststockLink.exists({ activeShopId: new mongoose.Types.ObjectId(shopId) })) !== null;
}

export async function deleteProduct(id: string, shopId: string) {
  const prod = await Product.findOneAndDelete({ _id: id, shopId });
  if (!prod) throw Object.assign(new Error('Produit introuvable'), { status: 404 });
  return prod;
}

export async function deleteProductsByCategory(categoryId: string, shopId: string) {
  return Product.deleteMany({ categoryId, shopId });
}
