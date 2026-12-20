import mongoose, { Document, Model, Schema, Types } from 'mongoose';

/** Identifiant externe posé par la synchronisation GestStock (J6) — jamais écrit par l'API boutique. */
export interface IExternalRef {
  source: string;
  id: string;
  version: number;
  /** Rapprochement assisté (J11) : instant et auteur de l'association d'un produit de la boutique. Absent si importé. */
  matchedAt?: Date;
  matchedBy?: string;
}

/** Dernière proposition de prix de la boutique, si elle n'est pas le prix approuvé. */
export interface IChannelPricePending {
  proposalId: string;
  price: number;
  status: 'PROPOSED' | 'REJECTED' | 'SUPERSEDED' | 'WITHDRAWN';
  rejectionReason: string | null;
}

export interface IChannelPrice {
  approvedPrice: number | null;
  /** Rang de la proposition approuvée (`priceVersion`) : garde d'ordre, et version envoyée avec une commande. */
  approvedVersion: number | null;
  approvedAt: Date | null;
  currency: string | null;
  referencePrice: number;
  referenceVersion: number;
  referenceChangedSinceApproval: boolean;
  pending: IChannelPricePending | null;
  syncedAt: Date;
}

export interface IProduct extends Document {
  shopId: Types.ObjectId;
  categoryId: Types.ObjectId;
  name: string;
  price: number;
  originalPrice?: number;
  promotion?: number;
  image: string;
  description: string;
  unit: string;
  stock: number;
  inStock: boolean;
  /**
   * Visibilité contrôlée par la synchronisation GestStock (lot 3, J8b, D6).
   * `false` = masqué par un événement ARCHIVE ou par la réconciliation de l'instantané.
   * Indépendant de `inStock` (stock commerçant) : un produit masqué reste masqué même si `inStock` repasse à `true`.
   * Jamais modifié sur les produits sans `external.source = 'geststock'`.
   */
  visibleInShop: boolean;
  /** Posé par la synchronisation GestStock ; absent sur les produits boutique purs. */
  external?: IExternalRef;
  /** Prix de référence GestStock (lot 3, J7b) ; jamais écrit par l'API boutique. */
  externalPrice?: number;
  /** Empreinte SHA-256 de l'image GestStock (lot 3, J9) : posée par les événements PRODUCT_IMAGE et l'instantané. */
  imageSha256?: string | null;
  /** Génération de l'image GestStock (lot 3, J9) : idempotence des événements PRODUCT_IMAGE. */
  imageVersion?: number | null;
  /** ETag reçu lors du dernier téléchargement réussi (lot 3, J9) : envoyé en If-None-Match. */
  imageETag?: string | null;
  /**
   * Instant de calcul (`computedAt`) de la dernière disponibilité GestStock appliquée à `stock` et `inStock` (lot 4).
   * `null` : stock géré par la boutique (produit indépendant, ou liaison sans portée `stock:read`). Sert de garde
   * d'ordre (une disponibilité plus ancienne est ignorée) et permet d'afficher une disponibilité périmée.
   */
  availabilityAt?: Date | null;
  /**
   * Prix de la liaison GestStock (lot 3, G22 ; D2), recopié par la synchronisation et les propositions ; jamais écrit
   * par l'API boutique. Seul `approvedPrice` est commercialisable : il devient `price`. `null` : produit indépendant ou
   * prix jamais lu.
   */
  channelPrice?: IChannelPrice | null;
  /**
   * Fiche importée par la synchronisation puis remplacée par un produit de la boutique lors d'un rapprochement (J11) :
   * produit qui a repris la liaison, et liaison retirée de cette fiche (masquée, jamais supprimée), rendue au détachement.
   */
  mergedInto?: mongoose.Types.ObjectId | null;
  mergedExternal?: IExternalRef | null;
  createdAt: Date;
  updatedAt: Date;
}

const externalRefSchema = new Schema<IExternalRef>(
  {
    source:  { type: String, required: true },
    id:      { type: String, required: true },
    version: { type: Number, required: true, min: 0 },
    matchedAt: { type: Date },
    matchedBy: { type: String },
  },
  { _id: false }
);

const channelPricePendingSchema = new Schema<IChannelPricePending>(
  {
    proposalId:      { type: String, required: true },
    price:           { type: Number, required: true, min: 0 },
    status:          { type: String, required: true, enum: ['PROPOSED', 'REJECTED', 'SUPERSEDED', 'WITHDRAWN'] },
    rejectionReason: { type: String, default: null },
  },
  { _id: false }
);

const channelPriceSchema = new Schema<IChannelPrice>(
  {
    approvedPrice:    { type: Number, min: 0, default: null },
    approvedVersion:  { type: Number, min: 0, default: null },
    approvedAt:       { type: Date, default: null },
    currency:         { type: String, default: null },
    referencePrice:   { type: Number, required: true, min: 0 },
    referenceVersion: { type: Number, required: true, min: 0 },
    referenceChangedSinceApproval: { type: Boolean, default: false },
    pending:          { type: channelPricePendingSchema, default: null },
    syncedAt:         { type: Date, required: true },
  },
  { _id: false }
);

const productSchema = new Schema<IProduct>(
  {
    shopId:        { type: Schema.Types.ObjectId, ref: 'User', required: true },
    categoryId:    { type: Schema.Types.ObjectId, ref: 'Category', required: true },
    name:          { type: String, default: '', trim: true },
    price:         { type: Number, required: true, min: 0 },
    originalPrice: { type: Number, min: 0 },
    promotion:     { type: Number, min: 0, max: 100 },
    image:         { type: String, default: '' },
    description:   { type: String, default: '' },
    unit:          { type: String, default: '' },
    stock:         { type: Number, default: 0, min: 0 },
    inStock:       { type: Boolean, default: true },
    visibleInShop: { type: Boolean, default: true },
    external:      { type: externalRefSchema },
    externalPrice: { type: Number, min: 0 },
    imageSha256:   { type: String, default: null },
    imageVersion:  { type: Number, min: 0, default: null },
    imageETag:     { type: String, default: null },
    availabilityAt: { type: Date, default: null },
    channelPrice:  { type: channelPriceSchema, default: null },
    mergedInto:    { type: Schema.Types.ObjectId, ref: 'Product', default: undefined },
    mergedExternal: { type: externalRefSchema, default: undefined },
  },
  { timestamps: true }
);

productSchema.index({ shopId: 1 });
productSchema.index({ categoryId: 1 });
productSchema.index({ shopId: 1, categoryId: 1 });
// Filtre de visibilité GestStock : routes publiques excluent visibleInShop=false (J8b, D6).
productSchema.index({ shopId: 1, visibleInShop: 1 });
// Au plus une association par (boutique, source, identifiant externe) — partiel : seulement si external.source existe.
productSchema.index(
  { shopId: 1, 'external.source': 1, 'external.id': 1 },
  { unique: true, partialFilterExpression: { 'external.source': { $exists: true } } }
);

// Fiche importée remplacée par un rapprochement (J11) : retrouvée au détachement.
productSchema.index({ shopId: 1, mergedInto: 1 }, { partialFilterExpression: { mergedInto: { $exists: true } } });

const Product: Model<IProduct> =
  mongoose.models.Product ?? mongoose.model<IProduct>('Product', productSchema);

export default Product;
