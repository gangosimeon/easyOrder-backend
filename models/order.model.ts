import mongoose, { Document, Model, Schema, Types } from 'mongoose';

import type { OnlineOrderRequest } from '@/lib/geststock-client';

export interface IOrderItem {
  productId: Types.ObjectId;
  productName: string;
  price: number;
  quantity: number;
  image: string;
  unit: string;
}

export interface IOrder extends Document {
  shopId: Types.ObjectId;
  customerName?: string;
  customerPhone?: string;
  items: IOrderItem[];
  total: number;
  status: 'pending' | 'confirmed' | 'delivered' | 'cancelled';
  whatsappSent: boolean;
  note?: string;
  /** Livraison chez le client ou retrait en boutique (absent sur les anciennes commandes). */
  deliveryMode?: 'delivery' | 'pickup';
  /** Quartier et point de repère : les adresses postales sont rares, on se repère « près de… ». */
  deliveryAddress?: string;
  /** Transmission à GestStock (lot 5) ; absente sans liaison ou sans produit GestStock dans la commande. */
  geststock?: IOrderGeststock | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Transmission d'une commande à GestStock (lot 5, G28 ; plan § 5.4), dans le seul document de commande :
 * - `transmission` : `TO_SEND` (à envoyer, renvois espacés), `SENT` (reçue par GestStock), `FAILED` (refus définitif,
 *   `lastError`), `ABANDONED` (annulée par la boutique avant l'envoi : jamais envoyée) ;
 * - `request` : corps figé à la création, renvoyé à l'identique (idempotence par `externalOrderId`) ;
 * - `status` : statut GestStock (`RESERVED`, `REJECTED_STOCK`, `CANCELLED`, `EXPIRED`, `CONVERTED`…), suivi par
 *   le processus de synchronisation ; `NOT_FOUND` si GestStock ne la connaît plus.
 */
export interface IOrderGeststock {
  linkId: string;
  transmission: 'TO_SEND' | 'SENT' | 'FAILED' | 'ABANDONED';
  request: OnlineOrderRequest;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  orderId: string | null;
  status: string | null;
  reason: string | null;
  reservationExpiresAt: Date | null;
  statusCheckedAt: Date | null;
  /** Annulation demandée par la boutique, à transmettre (ou envoi à abandonner). */
  cancelRequested: boolean;
}

const orderGeststockSchema = new Schema<IOrderGeststock>(
  {
    linkId:               { type: String, required: true },
    transmission:         { type: String, required: true, enum: ['TO_SEND', 'SENT', 'FAILED', 'ABANDONED'] },
    request:              { type: Schema.Types.Mixed, required: true },
    attempts:             { type: Number, default: 0, min: 0 },
    nextAttemptAt:        { type: Date, default: null },
    lastError:            { type: String, default: null },
    orderId:              { type: String, default: null },
    status:               { type: String, default: null },
    reason:               { type: String, default: null },
    reservationExpiresAt: { type: Date, default: null },
    statusCheckedAt:      { type: Date, default: null },
    cancelRequested:      { type: Boolean, default: false },
  },
  { _id: false, minimize: false }
);

const orderItemSchema = new Schema<IOrderItem>(
  {
    productId:   { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String },
    price:       { type: Number, required: true },
    quantity:    { type: Number, required: true, min: 1 },
    image:       { type: String, default: '' },
    unit:        { type: String, default: 'pièce' },
  },
  { _id: false }
);

const orderSchema = new Schema<IOrder>(
  {
    shopId:        { type: Schema.Types.ObjectId, ref: 'User', required: true },
    customerName:  { type: String, trim: true },
    customerPhone: { type: String, trim: true },
    items:         { type: [orderItemSchema], required: true },
    total:         { type: Number, required: true, min: 0 },
    status:        {
      type: String,
      enum: ['pending', 'confirmed', 'delivered', 'cancelled'],
      default: 'pending',
    },
    whatsappSent:  { type: Boolean, default: false },
    note:          { type: String },
    deliveryMode:  { type: String, enum: ['delivery', 'pickup'] },
    deliveryAddress: { type: String, trim: true },
    geststock:     { type: orderGeststockSchema, default: undefined },
  },
  { timestamps: true }
);

orderSchema.index({ shopId: 1 });
orderSchema.index({ shopId: 1, status: 1 });
// Liste paginée du commerçant, triée de la plus récente à la plus ancienne
orderSchema.index({ shopId: 1, createdAt: -1 });
// Processus de synchronisation (lot 5) : commandes à envoyer ou à suivre, par liaison.
orderSchema.index(
  { 'geststock.linkId': 1, 'geststock.transmission': 1, 'geststock.nextAttemptAt': 1 },
  { partialFilterExpression: { 'geststock.linkId': { $exists: true } } }
);

const Order: Model<IOrder> =
  mongoose.models.Order ?? mongoose.model<IOrder>('Order', orderSchema);

export default Order;
