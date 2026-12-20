import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

import {
  GeststockClient,
  GeststockError,
  LinkCredentials,
  MAX_PRICE_PRODUCTS,
  type ChannelPriceView,
} from '@/lib/geststock-client';
import { Logger } from '@/lib/logger';
import Product, { type IChannelPrice } from '@/models/product.model';
import { GeststockLinkRepository } from '@/repositories/geststock-link.repository';
import { geststockClient, geststockRouteError, GeststockRouteError, linkCredentials } from '@/services/geststock-link.service';

/**
 * Prix des produits GestStock (lot 3, G22 ; plan § 5.1, D2) : seul le dernier prix **approuvé** dans GestStock est
 * commercialisable.
 *
 * - **Recopie** ({@link applyChannelPrice}) : `channelPrice` reçoit le prix de la liaison (événement `CHANNEL_PRICE`,
 *   `GET /prices`, réponse d'une proposition) ; un prix approuvé devient `price`, le prix affiché et commandé. Garde
 *   d'ordre : la version approuvée ne recule jamais (GestStock ne retire jamais une approbation ; une valeur plus
 *   ancienne vient d'une lecture concurrente). Sans prix approuvé, `price` reste inchangé (prix de référence posé à
 *   la création) : le produit n'est pas commandable par GestStock tant qu'aucun prix n'est approuvé (lot 5).
 * - **Proposition** ({@link proposeChannelPrice}) : le prix est relu pour obtenir la version courante du prix de
 *   référence (`basedOnReferenceVersion`), puis proposé ; la réponse est recopiée. Jamais d'écriture de `price` par le
 *   commerçant sur un produit GestStock lié (voir `product.service`).
 * - **Retrait** ({@link withdrawChannelPriceProposal}) d'une proposition encore en attente, puis relecture.
 */

const linkRepository = new GeststockLinkRepository();

/** Recopie le prix reçu sur le produit GestStock de la boutique ; `false` si rien n'a été écrit (inconnu, plus ancien). */
export async function applyChannelPrice(shopId: string, view: ChannelPriceView): Promise<boolean> {
  if (!mongoose.isValidObjectId(shopId)) return false;
  const approvedVersion = view.approved?.priceVersion ?? null;
  const channelPrice: IChannelPrice = {
    approvedPrice: view.approved?.price ?? null,
    approvedVersion,
    approvedAt: view.approved?.approvedAt ?? null,
    currency: view.approved?.currency ?? null,
    referencePrice: view.referencePrice,
    referenceVersion: view.referenceVersion,
    referenceChangedSinceApproval: view.referenceChangedSinceApproval,
    pending: view.pending ? { ...view.pending } : null,
    syncedAt: new Date(),
  };
  // Version approuvée connue absente (`null` couvre aussi le champ manquant) ou inférieure ou égale à celle reçue.
  const order = approvedVersion === null
    ? { 'channelPrice.approvedVersion': null }
    : { $or: [{ 'channelPrice.approvedVersion': null }, { 'channelPrice.approvedVersion': { $lte: approvedVersion } }] };
  const result = await Product.updateOne(
    { shopId, 'external.source': 'geststock', 'external.id': view.productId, ...order },
    { $set: { channelPrice, ...(view.approved ? { price: view.approved.price } : {}) } },
    { runValidators: true }
  );
  return result.matchedCount > 0;
}

/**
 * Relit chez GestStock les prix des produits GestStock de la boutique (par lots de {@link MAX_PRICE_PRODUCTS}) et les
 * recopie ; après un instantané (qui ne porte pas les prix). Rend le nombre de prix recopiés. Une erreur interrompt la
 * relecture et remonte à l'appelant.
 */
export async function refreshChannelPrices(
  client: Pick<GeststockClient, 'getChannelPrices'>,
  input: { shopId: string; credentials: LinkCredentials },
  externalIds?: string[]
): Promise<number> {
  const ids = externalIds ?? (await Product.find({ shopId: input.shopId, 'external.source': 'geststock' })
    .select('external.id').lean())
    .map((product) => product.external?.id)
    .filter((id): id is string => typeof id === 'string');
  let applied = 0;
  for (let start = 0; start < ids.length; start += MAX_PRICE_PRODUCTS) {
    const prices = await client.getChannelPrices(input.credentials, ids.slice(start, start + MAX_PRICE_PRODUCTS));
    for (const price of prices) {
      if (await applyChannelPrice(input.shopId, price)) applied += 1;
    }
  }
  return applied;
}

/** Vue du prix pour l'écran du commerçant. */
export interface ProductPriceView {
  productId: string;
  price: number;
  channelPrice: IChannelPrice | null;
}

/** Proposition de prix du commerçant pour un produit GestStock de sa boutique. */
export async function proposeChannelPrice(
  shopId: string,
  productId: string,
  input: { price: number; note?: string },
  idempotencyKey: string = `jcmb-${randomUUID()}`
): Promise<ProductPriceView> {
  const { credentials, currency, externalId } = await context(shopId, productId);
  const fresh = await readOne(credentials, shopId, externalId);
  let proposed: ChannelPriceView;
  try {
    ({ price: proposed } = await geststockClient.proposePrice(
      credentials,
      {
        productId: externalId,
        price: input.price,
        currency,
        basedOnReferenceVersion: fresh.referenceVersion,
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
      idempotencyKey
    ));
  } catch (error) {
    throw proposalError(error);
  }
  await applyChannelPrice(shopId, proposed);
  Logger.info(`Prix proposé à GestStock pour le produit ${productId}.`, { shopId });
  return priceView(shopId, productId);
}

/** Retire la proposition en attente du produit, puis relit le prix. */
export async function withdrawChannelPriceProposal(shopId: string, productId: string): Promise<ProductPriceView> {
  const { credentials, externalId, pending } = await context(shopId, productId);
  if (!pending || pending.status !== 'PROPOSED') {
    throw new GeststockRouteError(409, 'NO_PENDING_PROPOSAL', 'Aucune proposition de prix en attente pour ce produit.');
  }
  try {
    await geststockClient.withdrawPriceProposal(credentials, pending.proposalId);
  } catch (error) {
    if (error instanceof GeststockError && error.kind === 'REJECTED' && error.details.code === 'PRICE_PROPOSAL_NOT_PENDING') {
      // Décidée ou remplacée entre-temps : l'état courant est relu pour l'écran.
      await readOne(credentials, shopId, externalId).catch(() => undefined);
      throw new GeststockRouteError(409, 'NO_PENDING_PROPOSAL', 'La proposition a déjà été traitée par GestStock.');
    }
    throw proposalError(error);
  }
  await readOne(credentials, shopId, externalId);
  return priceView(shopId, productId);
}

// --- Outils --------------------------------------------------------------------------------------------

async function context(shopId: string, productId: string) {
  const link = await linkRepository.findCurrentByShop(shopId);
  if (!link) throw new GeststockRouteError(404, 'LINK_NOT_FOUND', 'Aucune liaison GestStock active.');
  const product = mongoose.isValidObjectId(productId)
    ? await Product.findOne({ _id: productId, shopId, 'external.source': 'geststock' })
      .select('external channelPrice').lean<{ external?: { id: string }; channelPrice?: IChannelPrice | null }>()
    : null;
  if (!product?.external?.id) {
    throw new GeststockRouteError(404, 'PRODUCT_NOT_FOUND', 'Produit GestStock introuvable dans votre boutique.');
  }
  return {
    credentials: linkCredentials(shopId, link.linkId),
    currency: link.currency,
    externalId: product.external.id,
    pending: product.channelPrice?.pending ?? null,
  };
}

/** Prix courant d'un produit chez GestStock, recopié ; produit omis par GestStock → 404. */
async function readOne(credentials: LinkCredentials, shopId: string, externalId: string): Promise<ChannelPriceView> {
  let prices: ChannelPriceView[];
  try {
    prices = await geststockClient.getChannelPrices(credentials, [externalId]);
  } catch (error) {
    throw proposalError(error);
  }
  const fresh = prices.find((price) => price.productId === externalId);
  if (!fresh) throw new GeststockRouteError(404, 'PRODUCT_NOT_FOUND', 'Ce produit n’existe plus dans GestStock.');
  await applyChannelPrice(shopId, fresh);
  return fresh;
}

async function priceView(shopId: string, productId: string): Promise<ProductPriceView> {
  const product = await Product.findOne({ _id: productId, shopId }).select('price channelPrice')
    .lean<{ price: number; channelPrice?: IChannelPrice | null }>();
  return { productId, price: product?.price ?? 0, channelPrice: product?.channelPrice ?? null };
}

/** Refus de GestStock propres aux prix, traduits en codes stables pour l'écran ; sinon traduction commune. */
function proposalError(error: unknown): GeststockRouteError {
  if (error instanceof GeststockError && error.kind === 'REJECTED') {
    switch (error.details.code) {
      case 'PRICE_VERSION_MISMATCH':
        return new GeststockRouteError(409, 'REFERENCE_PRICE_CHANGED', 'Le prix de référence vient de changer dans GestStock : vérifiez et proposez à nouveau.');
      case 'PRODUCT_ARCHIVED':
        return new GeststockRouteError(409, 'PRODUCT_ARCHIVED', 'Ce produit est archivé dans GestStock.');
      case 'PRODUCT_NOT_FOUND':
        return new GeststockRouteError(404, 'PRODUCT_NOT_FOUND', 'Ce produit n’existe plus dans GestStock.');
      case 'PRICE_CURRENCY_MISMATCH':
        return new GeststockRouteError(409, 'CURRENCY_MISMATCH', 'La devise de la liaison ne correspond pas à celle de GestStock.');
      case 'INSUFFICIENT_SCOPE':
        return new GeststockRouteError(403, 'PRICE_PROPOSAL_NOT_ALLOWED', 'La liaison n’autorise pas les propositions de prix : refaites la liaison en l’acceptant.');
      case 'LINK_SUSPENDED':
      case 'COMPANY_SUSPENDED':
        return new GeststockRouteError(409, 'LINK_SUSPENDED', 'La liaison GestStock est suspendue.');
      case 'IDEMPOTENCY_KEY_REUSED':
        return new GeststockRouteError(409, 'IDEMPOTENCY_KEY_REUSED', 'Demande déjà envoyée avec d’autres valeurs : rechargez la page.');
      default:
        break;
    }
  }
  return geststockRouteError(error, 'prix');
}
