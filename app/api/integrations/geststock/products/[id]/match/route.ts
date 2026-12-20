import { z } from 'zod';

import * as res from '@/lib/api-response';
import { failure, geststockRoute } from '@/lib/geststock-route';
import { detachProduct, matchProduct } from '@/services/product-match.service';

/**
 * Rapprochement d'un produit de la boutique avec un produit GestStock (lot 3, J11 ; plan § 5.3) :
 * - POST `{ geststockProductId, q }` : associe le produit au produit GestStock présenté par la recherche `q` ;
 *   les champs détenus par GestStock remplacent ceux de la boutique.
 * - DELETE : détache un produit associé par rapprochement (il redevient indépendant, copie figée).
 * Réponse : `{ productId, name, price, external, channelPrice }`.
 */

const ROUTE = { name: 'product-match', maxHits: 20, windowMs: 60_000, requireEligibleShop: false } as const;

const matchSchema = z.object({
  geststockProductId: z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/),
  q: z.string().trim().min(2).max(100),
}).strict();

export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return geststockRoute(req, ROUTE, async (shop) => {
    let body: unknown;
    try { body = await req.json(); } catch { return failure(400, 'INVALID_REQUEST', 'Corps JSON invalide'); }
    const parsed = matchSchema.safeParse(body);
    if (!parsed.success) return failure(400, 'INVALID_REQUEST', 'Données invalides');
    return res.ok(await matchProduct(shop.id, shop.id, id, parsed.data.geststockProductId, parsed.data.q));
  });
}

export async function DELETE(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return geststockRoute(req, ROUTE, async (shop) => res.ok(await detachProduct(shop.id, shop.id, id)));
}
