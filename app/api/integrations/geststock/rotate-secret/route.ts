import * as res from '@/lib/api-response';
import { geststockRoute } from '@/lib/geststock-route';
import { rotateSecret } from '@/services/geststock-link.service';

/**
 * POST /api/integrations/geststock/rotate-secret — renouvelle le secret de la liaison GestStock (lot 3, J12.2,
 * G14), en une seule étape comme `POST /link/secret` chez GestStock : le nouveau secret remplace aussitôt l'ancien
 * (chiffré, jamais renvoyé à l'écran). Réponse : liaison et fin de validité de l'ancien secret.
 * Limite locale : 5 par 10 minutes (GestStock : 5 rotations par heure et par liaison).
 */
export async function POST(req: Request) {
  return geststockRoute(req, { name: 'rotate-secret', maxHits: 5, windowMs: 10 * 60_000, requireEligibleShop: false }, async (shop) => {
    return res.ok(await rotateSecret(shop.id));
  });
}
