import * as res from '@/lib/api-response';
import { failure, geststockRoute } from '@/lib/geststock-route';
import { searchProductsToMatch } from '@/services/product-match.service';

/**
 * GET /api/integrations/geststock/products/search?q= — produits GestStock candidats au rapprochement d'un produit
 * de la boutique (lot 3, J11 ; portée `catalog:match`). Aucune association n'est créée par cet appel.
 * Réponse : `{ items: [{ id, sku, name, description, categoryId, unit, referencePrice, version, categoryName,
 * matchedProduct }] }`.
 */

// GestStock limite la recherche à 60 appels par minute et par liaison.
const ROUTE = { name: 'product-search', maxHits: 30, windowMs: 60_000, requireEligibleShop: false } as const;

export async function GET(req: Request) {
  return geststockRoute(req, ROUTE, async (shop) => {
    const q = new URL(req.url).searchParams.get('q')?.trim() ?? '';
    const length = Array.from(q).length;
    if (length < 2 || length > 100) return failure(400, 'INVALID_REQUEST', 'Recherche : 2 à 100 caractères.');
    return res.ok({ items: await searchProductsToMatch(shop.id, q) });
  });
}
