import mongoose from 'mongoose';

import {
  GeststockClient,
  GeststockError,
  LinkCredentials,
  type OnlineOrderRequest,
  type OnlineOrderView,
} from '@/lib/geststock-client';
import { Logger } from '@/lib/logger';
import GeststockLink from '@/models/geststock-link.model';
import Order, { type IOrderGeststock } from '@/models/order.model';
import type { IChannelPrice } from '@/models/product.model';

/**
 * Commandes transmises à GestStock (lot 5, G28 ; plan § 5.4, v13-D5, v13-D7).
 *
 * - **Création** ({@link prepareGeststockOrder}) : si la boutique a une liaison non révoquée et que la commande
 *   contient des produits GestStock, chacun doit avoir un prix validé (sinon la commande est refusée : « prix en
 *   attente de validation », plan § 5.1) ; le corps de `POST /online-orders` est figé dans la commande (`TO_SEND`) :
 *   lignes GestStock seules, fusionnées par produit, au prix validé et avec sa version ; les produits de la boutique
 *   restent dans la commande JCMB sans être transmis. Aucun contrôle de stock ici : la réservation GestStock le
 *   remplace (v13-D7).
 * - **Envoi, suivi, annulation** ({@link GeststockOrderSync}), par le processus de synchronisation, liaison par
 *   liaison : envoi du corps figé (idempotent : un rejeu renvoie la commande déjà créée) ; indisponibilité ou 429 :
 *   renvoi espacé et arrêt du cycle pour la liaison ; refus définitif : `FAILED` ; statut suivi par
 *   `GET /online-orders/{id}` (qui constate l'expiration de la réservation) ; annulation demandée par la boutique
 *   transmise, ou envoi abandonné si la commande n'est pas encore partie.
 */

/** Premier délai de renvoi ; doublé à chaque échec, plafonné à {@link ORDER_RETRY_MAX_MS}. */
export const ORDER_RETRY_BASE_MS = 60_000;
export const ORDER_RETRY_MAX_MS = 60 * 60_000;
/** Liaison suspendue chez GestStock : nouvel essai après ce délai. */
const SUSPENDED_RETRY_MS = 15 * 60_000;
/** Une commande réservée est relue au plus une fois par intervalle. */
export const STATUS_REFRESH_MS = 60_000;
/** Commandes traitées au plus par étape et par cycle (limites de débit GestStock). */
const BATCH = 20;

/** Statuts GestStock après lesquels rien ne change plus (côté JCMB). */
export const FINAL_STATUSES = ['REJECTED_STOCK', 'CANCELLED', 'EXPIRED', 'CONVERTED', 'NOT_FOUND'];

const CANCEL_REASON = 'Annulée par la boutique';

/** Refus de GestStock qui ne se corrigent pas en renvoyant la même commande. */
const RETRYABLE_REJECTIONS = new Set(['LINK_SUSPENDED', 'COMPANY_SUSPENDED', 'COMPANY_UNAVAILABLE']);

// --- Création -------------------------------------------------------------------------------------------

/** Produit tel que lu par `createOrder`. */
export interface OrderProduct {
  _id: mongoose.Types.ObjectId;
  name: string;
  price: number;
  external?: { source: string; id: string } | null;
  channelPrice?: IChannelPrice | null;
}

export interface OrderInput {
  orderId: mongoose.Types.ObjectId;
  createdAt: Date;
  customerName?: string;
  customerPhone?: string;
  note?: string;
  deliveryMode?: 'delivery' | 'pickup';
  deliveryAddress?: string;
  items: { productId: string; quantity: number }[];
}

/**
 * Transmission à préparer pour une nouvelle commande, ou `null` (pas de liaison, ou aucun produit GestStock).
 * `prices` : prix vendable de chaque produit GestStock (prix validé), à reprendre dans la commande JCMB.
 * @throws erreur `status: 400` si un produit GestStock n'a pas de prix validé.
 */
export async function prepareGeststockOrder(
  shopId: string,
  input: OrderInput,
  products: Map<string, OrderProduct>
): Promise<{ geststock: IOrderGeststock; prices: Map<string, number> } | null> {
  const linked = input.items
    .map((item) => ({ item, product: products.get(item.productId) }))
    .filter((entry): entry is { item: OrderInput['items'][number]; product: OrderProduct } =>
      entry.product?.external?.source === 'geststock');
  if (linked.length === 0) return null;

  const link = await GeststockLink.findOne({ activeShopId: new mongoose.Types.ObjectId(shopId) })
    .select('linkId currency').lean<{ linkId: string; currency: string }>();
  if (!link) return null;

  const prices = new Map<string, number>();
  const lines = new Map<string, OnlineOrderRequest['lines'][number]>();
  for (const { item, product } of linked) {
    const approved = product.channelPrice;
    if (approved?.approvedPrice == null || approved.approvedVersion == null) {
      throw Object.assign(new Error(`« ${product.name} » : prix en attente de validation, produit non commandable pour le moment`), { status: 400 });
    }
    prices.set(product._id.toString(), approved.approvedPrice);
    const externalId = product.external!.id;
    const existing = lines.get(externalId);
    if (existing) {
      existing.quantity = Math.min(existing.quantity + item.quantity, 9999);
      continue;
    }
    const label = singleLine(product.name, 200);
    lines.set(externalId, {
      productId: externalId,
      quantity: Math.min(item.quantity, 9999),
      unitPrice: approved.approvedPrice.toFixed(2),
      priceVersion: approved.approvedVersion,
      ...(label ? { label } : {}),
    });
  }

  const name = singleLine(input.customerName ?? '', 200) || 'Client';
  const phone = singleLine(input.customerPhone ?? '', 30);
  const note = freeText(input.note ?? '', 500);
  const mode = input.deliveryMode === 'delivery' ? 'delivery' : 'pickup';
  const address = mode === 'delivery' ? freeText(input.deliveryAddress ?? '', 500) : '';
  const request: OnlineOrderRequest = {
    externalOrderId: input.orderId.toString(),
    createdAt: input.createdAt.toISOString(),
    currency: link.currency,
    customer: { name, ...(phone ? { phone } : {}) },
    delivery: mode === 'delivery' && address ? { mode, address } : { mode: 'pickup' },
    ...(note ? { note } : {}),
    lines: [...lines.values()],
  };
  return {
    prices,
    geststock: {
      linkId: link.linkId, transmission: 'TO_SEND', request, attempts: 0, nextAttemptAt: null, lastError: null,
      orderId: null, status: null, reason: null, reservationExpiresAt: null, statusCheckedAt: null, cancelRequested: false,
    },
  };
}

/**
 * Annulation par la boutique (statut `cancelled`) : transmise par le prochain cycle si la commande GestStock peut
 * encore changer ; sans effet sinon.
 */
export async function requestGeststockCancel(orderId: string, shopId: string): Promise<void> {
  await Order.updateOne(
    {
      _id: orderId,
      shopId: new mongoose.Types.ObjectId(shopId),
      'geststock.transmission': { $in: ['TO_SEND', 'SENT'] },
      'geststock.status': { $nin: FINAL_STATUSES },
    },
    { $set: { 'geststock.cancelRequested': true } }
  );
}

// --- Envoi, suivi, annulation -----------------------------------------------------------------------------

export interface OrderSyncInput {
  linkId: string;
  shopId: string;
  credentials: LinkCredentials;
}

type OrderClient = Pick<GeststockClient, 'createOnlineOrder' | 'getOnlineOrder' | 'cancelOnlineOrder'>;

/** Interruption du cycle d'une liaison (GestStock indisponible, limite de débit). */
class StopCycle extends Error {}

export class GeststockOrderSync {
  constructor(private readonly client: OrderClient, private readonly now: () => number = Date.now) {}

  /** Un cycle pour la liaison : abandons, envois, annulations, puis suivi des statuts. */
  async run(input: OrderSyncInput): Promise<void> {
    try {
      await this.abandonUnsent(input);
      await this.sendPending(input);
      await this.sendCancellations(input);
      await this.refreshStatuses(input);
    } catch (err) {
      if (!(err instanceof StopCycle)) throw err;
    }
  }

  /** Annulées par la boutique avant l'envoi : jamais envoyées. */
  private async abandonUnsent(input: OrderSyncInput): Promise<void> {
    await Order.updateMany(
      { shopId: input.shopId, 'geststock.linkId': input.linkId, 'geststock.transmission': 'TO_SEND', 'geststock.cancelRequested': true },
      { $set: { 'geststock.transmission': 'ABANDONED', 'geststock.cancelRequested': false, 'geststock.nextAttemptAt': null } }
    );
  }

  private async sendPending(input: OrderSyncInput): Promise<void> {
    const due = await Order.find({
      shopId: input.shopId,
      'geststock.linkId': input.linkId,
      'geststock.transmission': 'TO_SEND',
      'geststock.cancelRequested': { $ne: true },
      $or: [{ 'geststock.nextAttemptAt': null }, { 'geststock.nextAttemptAt': { $lte: new Date(this.now()) } }],
    }).sort({ createdAt: 1 }).limit(BATCH).select('geststock').lean<{ _id: mongoose.Types.ObjectId; geststock: IOrderGeststock }[]>();

    for (const order of due) {
      const attempts = order.geststock.attempts + 1;
      let remote: OnlineOrderView;
      try {
        ({ order: remote } = await this.client.createOnlineOrder(input.credentials, order.geststock.request));
      } catch (err) {
        await this.sendFailed(input, order._id, attempts, err);
        continue;
      }
      // Annulée par la boutique pendant l'envoi : `cancelRequested` est conservé, l'annulation part à l'étape suivante.
      await Order.updateOne(
        { _id: order._id, 'geststock.transmission': 'TO_SEND' },
        { $set: {
          'geststock.transmission': 'SENT', 'geststock.attempts': attempts, 'geststock.nextAttemptAt': null,
          'geststock.lastError': null, ...statusFields(remote, this.now()),
        } }
      );
      Logger.info(`Commande ${order._id} transmise à GestStock (${remote.status}).`, { shopId: input.shopId });
    }
  }

  /** Échec d'un envoi : renvoi espacé (et arrêt du cycle) si passager, `FAILED` si définitif. */
  private async sendFailed(input: OrderSyncInput, id: mongoose.Types.ObjectId, attempts: number, err: unknown): Promise<void> {
    if (!(err instanceof GeststockError)) throw err;
    const code = err.details.code ?? err.kind;
    const retry = async (delayMs: number) => {
      await Order.updateOne({ _id: id, 'geststock.transmission': 'TO_SEND' }, { $set: {
        'geststock.attempts': attempts, 'geststock.lastError': code, 'geststock.nextAttemptAt': new Date(this.now() + delayMs),
      } });
      Logger.warn(`Commande ${id} non transmise à GestStock (${code}) : nouvel essai dans ${Math.round(delayMs / 1000)} s.`, { shopId: input.shopId });
      throw new StopCycle();
    };
    switch (err.kind) {
      case 'RATE_LIMITED':
        return retry(Math.max((err.details.retryAfterSeconds ?? 60) * 1000, 1000));
      case 'UNAVAILABLE':
      case 'TIMEOUT':
      case 'NETWORK':
      case 'PROTOCOL':
      case 'REDIRECT':
        return retry(Math.min(ORDER_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 20), ORDER_RETRY_MAX_MS));
      case 'REJECTED':
        if (RETRYABLE_REJECTIONS.has(code)) return retry(SUSPENDED_RETRY_MS);
        break;
      default:
        break;
    }
    // Refus définitif (prix, produit, portée, liaison révoquée…) : la même commande serait refusée à nouveau.
    await Order.updateOne({ _id: id, 'geststock.transmission': 'TO_SEND' }, { $set: {
      'geststock.transmission': 'FAILED', 'geststock.attempts': attempts, 'geststock.lastError': code, 'geststock.nextAttemptAt': null,
    } });
    Logger.error(`Commande ${id} refusée par GestStock (${code}) : non transmise.`, { shopId: input.shopId });
    if (err.kind === 'LINK_REVOKED') throw new StopCycle();
  }

  private async sendCancellations(input: OrderSyncInput): Promise<void> {
    const pending = await Order.find({
      shopId: input.shopId, 'geststock.linkId': input.linkId, 'geststock.transmission': 'SENT', 'geststock.cancelRequested': true,
    }).limit(BATCH).select('geststock').lean<{ _id: mongoose.Types.ObjectId; geststock: IOrderGeststock }[]>();

    for (const order of pending) {
      const remoteId = order.geststock.orderId;
      if (!remoteId || FINAL_STATUSES.includes(order.geststock.status ?? '')) {
        await Order.updateOne({ _id: order._id }, { $set: { 'geststock.cancelRequested': false } });
        continue;
      }
      let remote: OnlineOrderView;
      try {
        remote = await this.client.cancelOnlineOrder(input.credentials, remoteId, CANCEL_REASON);
      } catch (err) {
        if (err instanceof GeststockError && err.kind === 'REJECTED' && ['ORDER_NOT_CANCELLABLE', 'ORDER_NOT_FOUND'].includes(err.details.code ?? '')) {
          // Déjà expirée ou convertie (ou inconnue) : statut relu, demande close.
          await Order.updateOne({ _id: order._id }, { $set: { 'geststock.cancelRequested': false } });
          await this.refreshOne(input, order._id, remoteId);
          continue;
        }
        this.stopOnTransient(err);
        Logger.warn(`Annulation de la commande ${order._id} chez GestStock refusée (${(err as GeststockError).details?.code ?? (err as Error).message}).`, { shopId: input.shopId });
        await Order.updateOne({ _id: order._id }, { $set: { 'geststock.cancelRequested': false } });
        continue;
      }
      await Order.updateOne({ _id: order._id }, { $set: { 'geststock.cancelRequested': false, ...statusFields(remote, this.now()) } });
    }
  }

  private async refreshStatuses(input: OrderSyncInput): Promise<void> {
    const stale = new Date(this.now() - STATUS_REFRESH_MS);
    const orders = await Order.find({
      shopId: input.shopId,
      'geststock.linkId': input.linkId,
      'geststock.transmission': 'SENT',
      'geststock.orderId': { $ne: null },
      'geststock.status': { $nin: FINAL_STATUSES },
      $or: [{ 'geststock.statusCheckedAt': null }, { 'geststock.statusCheckedAt': { $lte: stale } }],
    }).sort({ 'geststock.statusCheckedAt': 1 }).limit(BATCH).select('geststock.orderId')
      .lean<{ _id: mongoose.Types.ObjectId; geststock: { orderId: string } }[]>();
    for (const order of orders) await this.refreshOne(input, order._id, order.geststock.orderId);
  }

  private async refreshOne(input: OrderSyncInput, id: mongoose.Types.ObjectId, remoteId: string): Promise<void> {
    let remote: OnlineOrderView;
    try {
      remote = await this.client.getOnlineOrder(input.credentials, remoteId);
    } catch (err) {
      if (err instanceof GeststockError && err.kind === 'REJECTED' && err.details.code === 'ORDER_NOT_FOUND') {
        await Order.updateOne({ _id: id }, { $set: { 'geststock.status': 'NOT_FOUND', 'geststock.statusCheckedAt': new Date(this.now()) } });
        return;
      }
      this.stopOnTransient(err);
      Logger.warn(`Statut GestStock de la commande ${id} non lu (${(err as GeststockError).details?.code ?? (err as Error).message}).`, { shopId: input.shopId });
      await Order.updateOne({ _id: id }, { $set: { 'geststock.statusCheckedAt': new Date(this.now()) } });
      return;
    }
    await Order.updateOne({ _id: id }, { $set: statusFields(remote, this.now()) });
  }

  /** GestStock indisponible, limite de débit, liaison révoquée : arrêt du cycle (reprise au suivant). */
  private stopOnTransient(err: unknown): void {
    if (!(err instanceof GeststockError)) throw err;
    if (err.kind !== 'REJECTED' || RETRYABLE_REJECTIONS.has(err.details.code ?? '')) throw new StopCycle();
  }
}

function statusFields(remote: OnlineOrderView, now: number): Record<string, unknown> {
  return {
    'geststock.orderId': remote.orderId,
    'geststock.status': remote.status,
    'geststock.reason': remote.reason,
    'geststock.reservationExpiresAt': remote.reservationExpiresAt,
    'geststock.statusCheckedAt': new Date(now),
  };
}

/** Texte sur une ligne (champs GestStock sans caractère de contrôle), espaces normalisés, borné. */
function singleLine(value: string, max: number): string {
  return Array.from(value.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

/** Texte libre (tabulation et saut de ligne permis, autres caractères de contrôle retirés), borné. */
function freeText(value: string, max: number): string {
  return Array.from(value.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '').trim()).slice(0, max).join('').trim();
}
