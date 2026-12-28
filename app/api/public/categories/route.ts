import { connectDB } from '@/lib/db';
import * as res from '@/lib/api-response';
import Category from '@/models/category.model';
import { NextResponse } from 'next/server';

// ── GET /api/public/categories ────────────────────────────────────────────────
// Retourne les catégories distinctes des boutiques actives ayant au moins un produit visible
// (`count` : nombre de boutiques concernées)
// Pas d'authentification requise

export async function GET() {
  try {
    await connectDB();

    const raw = await Category.aggregate([
      // Joindre avec les boutiques pour filtrer les inactives
      {
        $lookup: {
          from:         'users',
          localField:   'shopId',
          foreignField: '_id',
          as:           '_shop',
        },
      },
      { $unwind: '$_shop' },
      {
        $match: {
          '_shop.role':     'user',
          '_shop.isActive': true,
        },
      },
      // Écarter les catégories sans produit visible (un seul produit suffit : on s'arrête au premier)
      {
        $lookup: {
          from:         'products',
          localField:   '_id',
          foreignField: 'categoryId',
          pipeline: [
            { $match: { visibleInShop: { $ne: false } } },
            { $limit: 1 },
            { $project: { _id: 1 } },
          ],
          as: '_products',
        },
      },
      { $match: { '_products.0': { $exists: true } } },
      // Trier par date de mise à jour pour que $first retourne la version la plus récente
      { $sort: { updatedAt: -1 } },
      // Dédoublonner par nom de catégorie
      {
        $group: {
          _id:   '$name',
          name:  { $first: '$name' },
          color: { $first: '$color' },
          icon:  { $first: '$icon' },
          count: { $sum: 1 },
        },
      },
      // Les plus fréquentes en premier
      { $sort: { count: -1, name: 1 } },
    ]);

    const data = raw.map(c => ({
      name:  String(c.name  ?? ''),
      color: String(c.color ?? '#FF6B35'),
      icon:  String(c.icon  ?? 'inventory_2'),
      count: Number(c.count ?? 0),
    }));

    return NextResponse.json(
      { success: true, data },
      { headers: { 'Cache-Control': 'public, max-age=300' } }
    );
  } catch {
    return res.serverError();
  }
}
