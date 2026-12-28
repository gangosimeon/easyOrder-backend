import { z } from 'zod';
import { connectDB } from '@/lib/db';
import { requireAuthUser } from '@/lib/auth';
import * as res from '@/lib/api-response';
import { saveDeviceToken } from '@/services/push-notification.service';

const deviceSchema = z.object({ token: z.string().trim().min(20, 'Jeton invalide').max(4096) });

/** Enregistre l'appareil Android du commerçant connecté, pour ses notifications de commande. */
export async function POST(req: Request) {
  try {
    await connectDB();
    const authUser = await requireAuthUser(req);

    const parsed = deviceSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return res.badRequest('Données invalides', parsed.error.flatten().fieldErrors);

    await saveDeviceToken(authUser.userId, parsed.data.token);
    return res.ok({ message: 'Appareil enregistré' });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (e.message === 'Non authentifié') return res.unauthorized();
    console.error('[POST /api/notifications/device]', err);
    return res.serverError();
  }
}
