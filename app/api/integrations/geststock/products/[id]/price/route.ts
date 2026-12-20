import { z } from 'zod';

import * as res from '@/lib/api-response';
import { IDEMPOTENCY_KEY_PATTERN } from '@/lib/geststock-client';
import { failure, geststockRoute } from '@/lib/geststock-route';
import { proposeChannelPrice, withdrawChannelPriceProposal } from '@/services/channel-price.service';

/**
 * Prix d'un produit GestStock (lot 3, G22 ; D2) :
 * - POST : proposer un prix à GestStock (`{ price, note? }`, en-tête `Idempotency-Key` facultatif, généré sinon) ;
 *   le prix ne devient vendable qu'une fois approuvé dans GestStock.
 * - DELETE : retirer la proposition encore en attente.
 * Réponse : `{ productId, price, channelPrice }` (prix affiché et prix de la liaison recopié).
 */

const ROUTE = { name: 'price', maxHits: 30, windowMs: 60_000, requireEligibleShop: false } as const;

const proposalSchema = z.object({
  price: z.number().positive().max(999_999_999_999.99)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, 'Deux décimales au plus'),
  note: z.string().trim().max(500).optional(),
}).strict();

export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return geststockRoute(req, ROUTE, async (shop) => {
    const key = req.headers.get('idempotency-key');
    if (key !== null && !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      return failure(400, 'INVALID_REQUEST', 'En-tête Idempotency-Key invalide');
    }
    let body: unknown;
    try { body = await req.json(); } catch { return failure(400, 'INVALID_REQUEST', 'Corps JSON invalide'); }
    const parsed = proposalSchema.safeParse(body);
    if (!parsed.success) return failure(400, 'INVALID_REQUEST', 'Données invalides');
    const note = parsed.data.note ? parsed.data.note : undefined;
    return res.ok(await proposeChannelPrice(shop.id, id, { price: parsed.data.price, ...(note ? { note } : {}) }, key ?? undefined));
  });
}

export async function DELETE(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return geststockRoute(req, ROUTE, async (shop) => res.ok(await withdrawChannelPriceProposal(shop.id, id)));
}
