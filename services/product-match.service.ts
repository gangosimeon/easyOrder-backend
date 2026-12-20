import mongoose from 'mongoose';

import { GeststockError, MAX_SEARCH_RESULTS, type CatalogProductView, type LinkCredentials } from '@/lib/geststock-client';
import { Logger } from '@/lib/logger';
import Category from '@/models/category.model';
import Product, { type IChannelPrice, type IExternalRef } from '@/models/product.model';
import { GeststockLinkRepository } from '@/repositories/geststock-link.repository';
import { refreshChannelPrices } from '@/services/channel-price.service';
import { geststockClient, geststockRouteError, GeststockRouteError, linkCredentials } from '@/services/geststock-link.service';

/**
 * Rapprochement assisté des produits (lot 3, J11 ; plan § 5.3, contrat `GET /catalog/products/search`, portée
 * `catalog:match`).
 *
 * Les produits créés par le commerçant restent indépendants tant qu'il ne les associe pas lui-même : aucune
 * association automatique. La synchronisation importe pourtant tous les produits GestStock actifs : le produit choisi
 * existe souvent déjà dans la boutique sous forme de fiche importée. À l'association :
 * 1. la fiche importée rend sa liaison (`external` retiré, gardé dans `mergedExternal`) et est masquée, jamais
 *    supprimée (ses commandes restent valides) ;
 * 2. le produit du commerçant reprend la liaison, les champs détenus par GestStock (nom, description, unité,
 *    catégorie, prix de référence) relus à l'instant, et, depuis la fiche importée, le prix de la liaison, la
 *    disponibilité et l'empreinte d'image (son image à lui est gardée tant que celle de GestStock ne change pas) ;
 * 3. sans fiche importée : le prix de la liaison est relu chez GestStock (échec sans effet sur l'association).
 * L'index unique `{shopId, external.source, external.id}` refuse une association concurrente.
 *
 * Détachement : le produit redevient indépendant (copie figée) et la fiche importée retrouve sa liaison.
 */

const linkRepository = new GeststockLinkRepository();

/** Candidat présenté au commerçant, avec ce que la boutique en connaît déjà. */
export interface MatchCandidate extends CatalogProductView {
  /** Nom de la catégorie synchronisée correspondante ; `null` : catégorie pas encore dans la boutique. */
  categoryName: string | null;
  /** Produit de la boutique déjà associé à ce produit GestStock par un rapprochement. */
  matchedProduct: { id: string; name: string } | null;
}

export interface MatchedProductView {
  productId: string;
  name: string;
  price: number;
  external: IExternalRef | null;
  channelPrice: IChannelPrice | null;
}

/** Recherche chez GestStock (produits actifs dont le nom ou le sku contient `q`). */
export async function searchProductsToMatch(shopId: string, q: string): Promise<MatchCandidate[]> {
  const credentials = await currentCredentials(shopId);
  const items = await search(credentials, q, 20);
  if (items.length === 0) return [];

  const categories = await Category.find({
    shopId, 'external.source': 'geststock', 'external.id': { $in: items.map((item) => item.categoryId) },
  }).select('name external.id').lean<{ name: string; external?: { id: string } }[]>();
  const categoryNames = new Map(categories.map((category) => [category.external?.id, category.name]));

  const matched = await Product.find({
    shopId, 'external.source': 'geststock', 'external.id': { $in: items.map((item) => item.id) },
    'external.matchedAt': { $exists: true },
  }).select('name external.id').lean<{ _id: mongoose.Types.ObjectId; name: string; external?: { id: string } }[]>();
  const matchedById = new Map(matched.map((product) => [product.external?.id, { id: product._id.toString(), name: product.name }]));

  return items.map((item) => ({
    ...item,
    categoryName: categoryNames.get(item.categoryId) ?? null,
    matchedProduct: matchedById.get(item.id) ?? null,
  }));
}

/**
 * Associe le produit `productId` du commerçant au produit GestStock `geststockProductId`, relu par la recherche `q`
 * qui l'a présenté (données fraîches et vérifiées chez GestStock).
 */
export async function matchProduct(
  shopId: string,
  userId: string,
  productId: string,
  geststockProductId: string,
  q: string
): Promise<MatchedProductView> {
  const gid = geststockProductId.toLowerCase();
  const credentials = await currentCredentials(shopId);
  const local = mongoose.isValidObjectId(productId)
    ? await Product.findOne({ _id: productId, shopId }).select('external image')
      .lean<{ _id: mongoose.Types.ObjectId; external?: IExternalRef; image?: string }>()
    : null;
  if (!local) throw new GeststockRouteError(404, 'PRODUCT_NOT_FOUND', 'Produit introuvable dans votre boutique.');
  if (local.external) {
    throw new GeststockRouteError(409, 'PRODUCT_ALREADY_LINKED', 'Ce produit est déjà synchronisé avec GestStock.');
  }

  const fresh = (await search(credentials, q, MAX_SEARCH_RESULTS)).find((item) => item.id === gid);
  if (!fresh) {
    throw new GeststockRouteError(404, 'GESTSTOCK_PRODUCT_NOT_FOUND', 'Ce produit n’est plus proposé par GestStock : relancez la recherche.');
  }
  const category = await Category.findOne({ shopId, 'external.source': 'geststock', 'external.id': fresh.categoryId })
    .select('_id').lean<{ _id: mongoose.Types.ObjectId }>();
  if (!category) {
    throw new GeststockRouteError(409, 'CATEGORY_NOT_SYNCED', 'La catégorie de ce produit n’est pas encore dans votre boutique : attendez la synchronisation ou rapprochez la catégorie.');
  }

  const holder = await Product.findOne({ shopId, 'external.source': 'geststock', 'external.id': gid })
    .lean<HolderFields & { _id: mongoose.Types.ObjectId; external: IExternalRef }>();
  if (holder?.external.matchedAt) throw alreadyMatched();

  // 1. La fiche importée rend sa liaison (garde : toujours la même liaison, jamais rapprochée entre-temps).
  if (holder) {
    const released = await Product.updateOne(
      { _id: holder._id, 'external.id': gid, 'external.matchedAt': { $exists: false } },
      { $set: { visibleInShop: false, mergedInto: local._id, mergedExternal: holder.external }, $unset: { external: 1 } }
    );
    if (released.matchedCount === 0) throw alreadyMatched();
  }

  // 2. Le produit du commerçant reprend la liaison (garde : toujours indépendant ; index unique : un seul gagnant).
  const external: IExternalRef = {
    source: 'geststock', id: gid, version: Math.max(holder?.external.version ?? 0, fresh.version),
    matchedAt: new Date(), matchedBy: userId,
  };
  const set: Record<string, unknown> = {
    external,
    name: fresh.name,
    description: fresh.description ?? '',
    unit: fresh.unit,
    categoryId: category._id,
    externalPrice: fresh.referencePrice,
    visibleInShop: true,
  };
  if (holder) {
    Object.assign(set, {
      channelPrice: holder.channelPrice ?? null,
      availabilityAt: holder.availabilityAt ?? null,
      imageSha256: holder.imageSha256 ?? null,
      imageVersion: holder.imageVersion ?? null,
      imageETag: holder.imageETag ?? null,
    });
    if (holder.channelPrice?.approvedPrice != null) set.price = holder.channelPrice.approvedPrice;
    if (holder.availabilityAt) Object.assign(set, { stock: holder.stock, inStock: holder.inStock });
    if (!local.image && holder.image) set.image = holder.image;
  }
  let taken = false;
  try {
    const result = await Product.updateOne({ _id: local._id, shopId, external: { $exists: false } }, { $set: set });
    taken = result.matchedCount > 0;
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  if (!taken) {
    if (holder) await restoreHolder(holder._id, local._id, holder.external);
    throw alreadyMatched();
  }

  // 3. Prix de la liaison relu si la fiche importée ne l'apportait pas.
  if (!holder?.channelPrice) {
    try {
      await refreshChannelPrices(geststockClient, { shopId, credentials }, [gid]);
    } catch (error) {
      Logger.warn(`Rapprochement : prix du produit ${productId} non relu (${(error as Error)?.name ?? 'erreur'}), relu à la prochaine synchronisation.`, { shopId });
    }
  }

  const merged = holder ? ` (fiche importée ${holder._id.toString()} masquée)` : '';
  Logger.info(`Rapprochement : produit ${productId} associé au produit GestStock ${gid}${merged}.`, { shopId, userId });
  return view(shopId, local._id);
}

/** Rend le produit indépendant ; la fiche importée qu'il avait remplacée retrouve sa liaison. */
export async function detachProduct(shopId: string, userId: string, productId: string): Promise<MatchedProductView> {
  const local = mongoose.isValidObjectId(productId)
    ? await Product.findOne({ _id: productId, shopId }).select('external').lean<{ _id: mongoose.Types.ObjectId; external?: IExternalRef }>()
    : null;
  if (!local) throw new GeststockRouteError(404, 'PRODUCT_NOT_FOUND', 'Produit introuvable dans votre boutique.');
  if (!local.external?.matchedAt) {
    throw new GeststockRouteError(409, 'NOT_MATCHED', 'Seul un produit associé par rapprochement peut être détaché.');
  }
  const detached = await Product.updateOne(
    { _id: local._id, shopId, 'external.id': local.external.id, 'external.matchedAt': { $exists: true } },
    {
      $unset: { external: 1 },
      $set: { channelPrice: null, availabilityAt: null, imageSha256: null, imageVersion: null, imageETag: null },
    }
  );
  if (detached.matchedCount === 0) {
    throw new GeststockRouteError(409, 'NOT_MATCHED', 'Ce produit vient d’être modifié : rechargez la page.');
  }

  const merged = await Product.findOne({ shopId, mergedInto: local._id }).select('mergedExternal')
    .lean<{ _id: mongoose.Types.ObjectId; mergedExternal?: IExternalRef | null }>();
  if (merged?.mergedExternal) {
    // Version la plus récente connue : un événement déjà appliqué au produit détaché n'est pas rejoué en arrière.
    await restoreHolder(merged._id, local._id, {
      ...merged.mergedExternal,
      version: Math.max(merged.mergedExternal.version, local.external.version),
    });
  }
  Logger.info(`Rapprochement : produit ${productId} détaché du produit GestStock ${local.external.id}.`, { shopId, userId });
  return view(shopId, local._id);
}

// --- Outils --------------------------------------------------------------------------------------------

interface HolderFields {
  stock: number;
  inStock: boolean;
  image?: string;
  imageSha256?: string | null;
  imageVersion?: number | null;
  imageETag?: string | null;
  availabilityAt?: Date | null;
  channelPrice?: IChannelPrice | null;
}

async function currentCredentials(shopId: string): Promise<LinkCredentials> {
  const link = await linkRepository.findCurrentByShop(shopId);
  if (!link) throw new GeststockRouteError(404, 'LINK_NOT_FOUND', 'Aucune liaison GestStock active.');
  return linkCredentials(shopId, link.linkId);
}

async function search(credentials: LinkCredentials, q: string, limit: number): Promise<CatalogProductView[]> {
  try {
    return await geststockClient.searchCatalogProducts(credentials, q, limit);
  } catch (error) {
    if (error instanceof RangeError) throw new GeststockRouteError(400, 'INVALID_REQUEST', 'Recherche : 2 à 100 caractères.');
    if (error instanceof GeststockError && error.kind === 'REJECTED' && error.details.code === 'INSUFFICIENT_SCOPE') {
      throw new GeststockRouteError(403, 'MATCH_NOT_ALLOWED', 'La liaison n’autorise pas le rapprochement des produits : refaites la liaison en l’acceptant.');
    }
    throw geststockRouteError(error, 'recherche de produits');
  }
}

/** Rend sa liaison à une fiche importée ; une nouvelle fiche créée entre-temps par la synchronisation l'en empêche. */
async function restoreHolder(holderId: mongoose.Types.ObjectId, localId: mongoose.Types.ObjectId, external: IExternalRef) {
  try {
    await Product.updateOne(
      { _id: holderId, mergedInto: localId },
      { $set: { external, visibleInShop: true }, $unset: { mergedInto: 1, mergedExternal: 1 } }
    );
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    Logger.warn(`Rapprochement : fiche ${holderId.toString()} laissée masquée, le produit GestStock ${external.id} est déjà dans la boutique.`);
  }
}

function alreadyMatched(): GeststockRouteError {
  return new GeststockRouteError(409, 'GESTSTOCK_PRODUCT_ALREADY_MATCHED', 'Ce produit GestStock est déjà associé à un autre produit de votre boutique.');
}

async function view(shopId: string, productId: mongoose.Types.ObjectId): Promise<MatchedProductView> {
  const product = await Product.findOne({ _id: productId, shopId }).select('name price external channelPrice')
    .lean<{ name: string; price: number; external?: IExternalRef; channelPrice?: IChannelPrice | null }>();
  return {
    productId: productId.toString(),
    name: product?.name ?? '',
    price: product?.price ?? 0,
    external: product?.external ?? null,
    channelPrice: product?.channelPrice ?? null,
  };
}
