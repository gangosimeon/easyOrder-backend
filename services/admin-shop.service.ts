import mongoose, { PipelineStage } from 'mongoose';
import User from '@/models/user.model';
import Product from '@/models/product.model';
import Category from '@/models/category.model';
import Order from '@/models/order.model';
import ShopVisit from '@/models/shop-visit.model';
import { buildBaseMatchStage, resolveSort, ShopsFilter, SortParams } from '@/lib/query-builder';
import { buildPaginationMeta, PaginationMeta } from '@/lib/pagination';

// ── DTOs ────────────────────────────────────────────────────────────────────

export interface AdminShopDTO {
  id:           string;
  name:         string;
  slug:         string;
  phone:        string;
  fullPhone?:   string;
  description:  string;
  logo:         string;
  address:      string;
  coverColor:   string;
  createdAt:    Date;
  productCount: number;
  status:       'active' | 'inactive';
  isActive:     boolean;
  banned:       boolean;
  geststockEnabled: boolean;
  publicUrl:    string;
}

export interface AdminShopDetailDTO extends AdminShopDTO {
  categoryCount:  number;
  orderCount:     number;
  recentProducts: RecentProductDTO[];
}

export interface RecentProductDTO {
  id:        string;
  name:      string;
  price:     number;
  image:     string;
  inStock:   boolean;
  createdAt: Date;
}

export interface AdminShopsResult {
  shops:      AdminShopDTO[];
  pagination: PaginationMeta;
}

// ── Private transformer ──────────────────────────────────────────────────────

function toDTO(shop: Record<string, unknown>, baseUrl: string): AdminShopDTO {
  return {
    id:           String(shop._id),
    name:         String(shop.name         ?? ''),
    slug:         String(shop.slug         ?? ''),
    phone:        String(shop.phone        ?? ''),
    fullPhone:    shop.fullPhone ? String(shop.fullPhone) : undefined,
    description:  String(shop.description  ?? ''),
    logo:         String(shop.logo         ?? ''),
    address:      String(shop.address      ?? ''),
    coverColor:   String(shop.coverColor   ?? '#000000'),
    createdAt:    shop.createdAt as Date,
    productCount: Number(shop.productCount ?? 0),
    status:       (shop.status as 'active' | 'inactive') ?? 'inactive',
    isActive:     shop.isActive !== false,
    banned:       shop.banned === true,
    geststockEnabled: shop.geststockEnabled === true,
    publicUrl:    `${baseUrl}/shop/${String(shop.slug ?? '')}`,
  };
}

// ── Étapes partagées ─────────────────────────────────────────────────────────

/** Champs utiles à la liste : on écarte mot de passe, jetons de session, etc. */
const SHOP_LIST_FIELDS = {
  name: 1, slug: 1, phone: 1, fullPhone: 1, description: 1, logo: 1, address: 1,
  coverColor: 1, createdAt: 1, isActive: 1, banned: 1, geststockEnabled: 1,
} as const;

/**
 * Compte les produits d'une boutique sans charger les fiches produits :
 * la sous-requête passe par l'index { shopId: 1 } et ne renvoie qu'un nombre.
 */
const PRODUCT_COUNT_STAGES = [
  {
    $lookup: {
      from:         'products',
      localField:   '_id',
      foreignField: 'shopId',
      pipeline:     [{ $count: 'n' }],
      as:           '_pc',
    },
  },
  { $addFields: { productCount: { $ifNull: [{ $first: '$_pc.n' }, 0] } } },
  {
    $addFields: {
      status: { $cond: [{ $gt: ['$productCount', 0] }, 'active', 'inactive'] },
    },
  },
  { $project: { _pc: 0 } },
];

// ── listAdminShops ───────────────────────────────────────────────────────────

export async function listAdminShops(
  filter:     ShopsFilter,
  sort:       SortParams,
  pagination: { page: number; limit: number },
  baseUrl:    string,
): Promise<AdminShopsResult> {
  const match            = buildBaseMatchStage(filter);
  const { field, dir }   = resolveSort(sort);
  const skip             = (pagination.page - 1) * pagination.limit;
  const filterByStatus   = !!filter.status && filter.status !== 'all';

  // Le nombre de produits n'est nécessaire avant la pagination que pour trier ou
  // filtrer dessus. Sinon on pagine d'abord et on ne compte que pour la page affichée.
  const countFirst = field === 'productCount' || filterByStatus;

  const pipeline = ([
    { $match: match },
    { $project: SHOP_LIST_FIELDS },
    ...(countFirst
      ? [
          ...PRODUCT_COUNT_STAGES,
          ...(filterByStatus ? [{ $match: { status: filter.status } }] : []),
          { $sort: { [field]: dir, _id: 1 } },
          {
            $facet: {
              data:  [{ $skip: skip }, { $limit: pagination.limit }],
              total: [{ $count: 'count' }],
            },
          },
        ]
      : [
          {
            $facet: {
              data: [
                { $sort: { [field]: dir, _id: 1 } },
                { $skip: skip },
                { $limit: pagination.limit },
                ...PRODUCT_COUNT_STAGES,
              ],
              total: [{ $count: 'count' }],
            },
          },
        ]),
  ] as unknown as PipelineStage[]);

  type FacetResult = { data: Record<string, unknown>[]; total: Array<{ count: number }> };
  const [result] = await (User.aggregate(pipeline) as unknown as Promise<FacetResult[]>);

  const shops = (result?.data ?? []).map(s => toDTO(s, baseUrl));
  const total = result?.total?.[0]?.count ?? 0;

  return { shops, pagination: buildPaginationMeta(total, pagination.page, pagination.limit) };
}

// ── getAdminShopById ─────────────────────────────────────────────────────────

export async function getAdminShopById(
  shopId:  string,
  baseUrl: string,
): Promise<AdminShopDetailDTO | null> {
  const shop = await User.findById(shopId).select('-password').lean();
  if (!shop) return null;

  const id = String(shop._id);

  const [productCount, categoryCount, orderCount, rawProducts] = await Promise.all([
    Product.countDocuments({ shopId: id }),
    Category.countDocuments({ shopId: id }),
    Order.countDocuments({ shopId: id }),
    Product.find({ shopId: id })
      .sort({ createdAt: -1 })
      .limit(5)
      .select('name price image inStock createdAt')
      .lean(),
  ]);

  const status: 'active' | 'inactive' = productCount > 0 ? 'active' : 'inactive';
  const base = toDTO(
    { ...(shop as unknown as Record<string, unknown>), productCount, status },
    baseUrl,
  );

  const recentProducts: RecentProductDTO[] = rawProducts.map(p => ({
    id:        String(p._id),
    name:      String((p as unknown as Record<string, unknown>).name   ?? ''),
    price:     Number((p as unknown as Record<string, unknown>).price  ?? 0),
    image:     String((p as unknown as Record<string, unknown>).image  ?? ''),
    inStock:   Boolean((p as unknown as Record<string, unknown>).inStock),
    createdAt: (p as unknown as Record<string, unknown>).createdAt as Date,
  }));

  return { ...base, categoryCount, orderCount, recentProducts };
}

// ── getAdminShopStats ────────────────────────────────────────────────────────

export async function getAdminShopStats(shopId: string) {
  let oid: mongoose.Types.ObjectId;
  try {
    oid = new mongoose.Types.ObjectId(shopId);
  } catch {
    return null;
  }

  const shop = await User.findById(oid).select('name slug').lean();
  if (!shop) return null;

  const now            = new Date();
  const thirtyDaysAgo  = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const today          = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const [productCount, categoryCount, orderCount, recentOrderCount, visitData] =
    await Promise.all([
      Product.countDocuments({ shopId }),
      Category.countDocuments({ shopId }),
      Order.countDocuments({ shopId }),
      Order.countDocuments({ shopId, createdAt: { $gte: thirtyDaysAgo } }),
      ShopVisit.aggregate([
        { $match: { shopId: oid } },
        {
          $facet: {
            total:  [{ $count: 'count' }],
            unique: [{ $group: { _id: '$visitorId' } }, { $count: 'count' }],
            today:  [{ $match: { visitedAt: { $gte: today } } }, { $count: 'count' }],
            perDay: [
              { $match: { visitedAt: { $gte: thirtyDaysAgo } } },
              {
                $group: {
                  _id:   { $dateToString: { format: '%Y-%m-%d', date: '$visitedAt' } },
                  count: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ]),
    ]);

  type VisitFacet = Record<string, Array<{ count?: number; _id?: string }>>;
  const v = (visitData[0] as VisitFacet) ?? {};

  return {
    shopId,
    shopName:         String(shop.name),
    shopSlug:         String(shop.slug),
    productCount,
    categoryCount,
    orderCount,
    recentOrderCount,
    visits: {
      total:  v.total?.[0]?.count  ?? 0,
      unique: v.unique?.[0]?.count ?? 0,
      today:  v.today?.[0]?.count  ?? 0,
      perDay: (v.perDay ?? []).map(d => ({ date: d._id, count: d.count ?? 0 })),
    },
  };
}

// ── getAggregateShopStats ────────────────────────────────────────────────────

export async function getAggregateShopStats() {
  const now          = new Date();
  const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);

  // Un seul passage sur l'index { shopId: 1 } des produits (aucune fiche chargée),
  // au lieu d'un $lookup qui chargeait tous les produits de chaque boutique, deux fois.
  const [shopIds, productsPerShop, monthlyGrowth] = await Promise.all([
    User.find({ role: 'user' }).select('_id').lean(),

    Product.aggregate([
      { $sort: { shopId: 1 } },
      { $group: { _id: '$shopId', productCount: { $sum: 1 } } },
    ]) as unknown as Promise<Array<{ _id: mongoose.Types.ObjectId | string; productCount: number }>>,

    User.aggregate([
      { $match: { role: 'user', createdAt: { $gte: sixMonthsAgo } } },
      {
        $group: {
          _id:   { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]),
  ]);

  // Seuls les produits des boutiques (role « user ») comptent, comme auparavant.
  const shopIdSet = new Set(shopIds.map(u => String(u._id)));
  const counts = productsPerShop
    .filter(p => p._id != null && shopIdSet.has(String(p._id)) && p.productCount > 0)
    .sort((a, b) => b.productCount - a.productCount);

  const totalShops    = shopIdSet.size;
  const activeShops   = counts.length;
  const totalProducts = counts.reduce((sum, c) => sum + c.productCount, 0);

  const top = counts.slice(0, 5);
  const topDocs = top.length
    ? await User.find({ _id: { $in: top.map(t => t._id) } }).select('name slug').lean()
    : [];
  const topById = new Map(topDocs.map(d => [String(d._id), d]));

  return {
    totalShops,
    activeShops,
    inactiveShops: totalShops - activeShops,
    totalProducts,
    monthlyGrowth: (monthlyGrowth as Array<{ _id: string; count: number }>).map(m => ({
      month: m._id, count: m.count,
    })),
    topShops: top.map(t => {
      const doc = topById.get(String(t._id)) as { name?: unknown; slug?: unknown } | undefined;
      return {
        id:           String(t._id),
        name:         String(doc?.name ?? ''),
        slug:         String(doc?.slug ?? ''),
        productCount: t.productCount,
      };
    }),
  };
}
