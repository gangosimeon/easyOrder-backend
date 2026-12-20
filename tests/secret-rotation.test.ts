import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { connectDB } from '@/lib/db';
import { GeststockError } from '@/lib/geststock-client';
import { decryptLinkSecret, encryptLinkSecret } from '@/lib/integration-crypto';
import GeststockLink from '@/models/geststock-link.model';
import User from '@/models/user.model';
import { GeststockLinkRepository } from '@/repositories/geststock-link.repository';
import { geststockClient } from '@/services/geststock-link.service';
import { POST as rotateRoute } from '@/app/api/integrations/geststock/rotate-secret/route';
import { createShop, jsonRequest } from './helpers';

/**
 * Rotation du secret GestStock (lot 3, J12.2, G14), alignée sur `POST /link/secret` de GestStock (une seule étape ;
 * ancien secret accepté jusqu'au premier usage du nouveau, 24 h au plus) :
 * POST /api/integrations/geststock/rotate-secret
 */

const VARIABLES = [
  'GESTSTOCK_INTEGRATION_ENABLED',
  'GESTSTOCK_LINK_ENCRYPTION_KEY',
  'GESTSTOCK_LINK_ENCRYPTION_KEY_ID',
  'GESTSTOCK_API_ORIGIN',
  'GESTSTOCK_FRONTEND_ORIGIN',
  'GESTSTOCK_CLIENT_ID',
  'GESTSTOCK_CLIENT_SECRET',
  'GESTSTOCK_REDIRECT_URI',
] as const;

let phoneCounter = 0;
function phone(): string {
  phoneCounter += 1;
  return `79${String(phoneCounter).padStart(6, '0')}`;
}

describe('Rotation du secret GestStock (lot 3, J12.2)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    await connectDB();
    await GeststockLink.init();

    for (const name of VARIABLES) saved[name] = process.env[name];
    process.env.GESTSTOCK_INTEGRATION_ENABLED = 'true';
    process.env.GESTSTOCK_LINK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.GESTSTOCK_LINK_ENCRYPTION_KEY_ID = 'k-rot';
    process.env.GESTSTOCK_API_ORIGIN = 'https://api.geststock.test';
    process.env.GESTSTOCK_FRONTEND_ORIGIN = 'https://app.geststock.test';
    process.env.GESTSTOCK_CLIENT_ID = 'jcmb';
    process.env.GESTSTOCK_CLIENT_SECRET = randomBytes(16).toString('hex');
    process.env.GESTSTOCK_REDIRECT_URI = 'https://www.jecreemaboutique.com/integrations/geststock/callback';

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('appel réseau interdit dans les tests'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of VARIABLES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  /** Boutique approuvée avec liaison ACTIVE. */
  async function linkedShop(): Promise<{ shopId: string; token: string; linkId: string }> {
    const s = await createShop('Boutique Rotation', phone());
    await User.updateOne({ _id: s.id }, { isActive: true });
    const linkId = randomUUID();
    const encryptedSecret = encryptLinkSecret('initial-secret', { linkId, shopId: s.id });
    await GeststockLink.create({
      shopId: new mongoose.Types.ObjectId(s.id),
      activeShopId: new mongoose.Types.ObjectId(s.id),
      linkId,
      status: 'ACTIVE',
      companyCode: 'ROT',
      companyName: null,
      currency: 'XOF',
      scopes: [],
      warehouses: [],
      linkedAt: new Date(),
      lastStateSyncAt: null,
      revokedAt: null,
      suspensionReason: null,
      revocationReason: null,
      pendingSecretCreatedAt: null,
      encryptedSecret,
    });
    return { shopId: s.id, token: s.token, linkId };
  }

  const NEW_SECRET = 'n'.repeat(43);
  const VALID_UNTIL = new Date('2026-10-31T10:00:00Z');

  async function stored(shopId: string, linkId: string) {
    return GeststockLink.findOne({ shopId: new mongoose.Types.ObjectId(shopId), linkId })
      .select('+encryptedSecret +pendingEncryptedSecret')
      .lean();
  }

  function rotate(token?: string): Promise<Response> {
    return rotateRoute(jsonRequest('/api/integrations/geststock/rotate-secret', {}, { token }));
  }

  it('POST /rotate-secret : un seul appel à GestStock avec l’ancien secret, nouveau secret enregistré aussitôt, premier jeton avec le nouveau', async () => {
    const { shopId, token, linkId } = await linkedShop();
    const seenSecrets: string[] = [];
    const rotateSpy = vi.spyOn(geststockClient, 'rotateSecret').mockImplementationOnce(async (creds) => {
      seenSecrets.push(await creds.secret());
      return { linkSecret: NEW_SECRET, previousSecretValidUntil: VALID_UNTIL };
    });
    const invalidate = vi.spyOn(geststockClient, 'invalidateLinkToken');
    const tokenSpy = vi.spyOn(geststockClient, 'getLinkAccessToken').mockImplementationOnce(async (creds) => {
      seenSecrets.push(await creds.secret());
      return 'jwt';
    });

    const resp = await rotate(token);
    expect(resp.status).toBe(200);
    const text = await resp.text();
    expect(text).not.toContain(NEW_SECRET);
    expect(JSON.parse(text).data.previousSecretValidUntil).toBe(VALID_UNTIL.toISOString());

    expect(rotateSpy).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(linkId);
    expect(tokenSpy).toHaveBeenCalledTimes(1);
    // Rotation demandée avec l'ancien secret ; premier jeton demandé avec le nouveau (promotion chez GestStock).
    expect(seenSecrets).toEqual(['initial-secret', NEW_SECRET]);

    const after = await stored(shopId, linkId);
    expect(decryptLinkSecret(after!.encryptedSecret as string, { linkId, shopId })).toBe(NEW_SECRET);
    expect(after?.pendingEncryptedSecret).toBeFalsy();
    expect(after?.pendingSecretCreatedAt).toBeNull();
  });

  it('POST /rotate-secret : premier jeton refusé → rotation tout de même réussie (nouveau secret conservé)', async () => {
    const { shopId, token, linkId } = await linkedShop();
    vi.spyOn(geststockClient, 'rotateSecret').mockResolvedValueOnce({ linkSecret: NEW_SECRET, previousSecretValidUntil: VALID_UNTIL });
    vi.spyOn(geststockClient, 'getLinkAccessToken').mockRejectedValueOnce(new GeststockError('UNAVAILABLE'));

    expect((await rotate(token)).status).toBe(200);
    const after = await stored(shopId, linkId);
    expect(decryptLinkSecret(after!.encryptedSecret as string, { linkId, shopId })).toBe(NEW_SECRET);
  });

  it.each([
    ['RATE_LIMITED', 429],
    ['LINK_REVOKED', 409],
    ['UNAVAILABLE', 503],
  ] as const)('POST /rotate-secret : GestStock %s → %i, ancien secret inchangé', async (kind, status) => {
    const { shopId, token, linkId } = await linkedShop();
    const before = await stored(shopId, linkId);
    vi.spyOn(geststockClient, 'rotateSecret').mockRejectedValueOnce(new GeststockError(kind, kind === 'RATE_LIMITED' ? { retryAfterSeconds: 60 } : {}));

    expect((await rotate(token)).status).toBe(status);
    expect((await stored(shopId, linkId))?.encryptedSecret).toBe(before?.encryptedSecret);
  });

  it('POST /rotate-secret : enregistrement impossible → 503 ROTATION_NOT_SAVED, ancien secret conservé, aucun premier jeton', async () => {
    const { shopId, token, linkId } = await linkedShop();
    const before = await stored(shopId, linkId);
    vi.spyOn(geststockClient, 'rotateSecret').mockResolvedValueOnce({ linkSecret: NEW_SECRET, previousSecretValidUntil: VALID_UNTIL });
    vi.spyOn(GeststockLinkRepository.prototype, 'replaceSecret').mockRejectedValueOnce(new Error('Mongo indisponible'));
    const tokenSpy = vi.spyOn(geststockClient, 'getLinkAccessToken');

    const resp = await rotate(token);
    expect(resp.status).toBe(503);
    expect((await resp.json()).code).toBe('ROTATION_NOT_SAVED');
    expect(tokenSpy).not.toHaveBeenCalled();
    expect((await stored(shopId, linkId))?.encryptedSecret).toBe(before?.encryptedSecret);
  });

  it('POST /rotate-secret : 404 sans liaison active, aucun appel à GestStock', async () => {
    const s = await createShop('Boutique Sans Liaison', phone());
    await User.updateOne({ _id: s.id }, { isActive: true, geststockEnabled: true });
    const spy = vi.spyOn(geststockClient, 'rotateSecret');
    expect((await rotate(s.token)).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('POST /rotate-secret : 401 sans jeton', async () => {
    expect((await rotate()).status).toBe(401);
  });

  it('les routes de validation et d’annulation (protocole en deux étapes inexistant chez GestStock) sont retirées', async () => {
    const route = await import('@/app/api/integrations/geststock/rotate-secret/route');
    expect('DELETE' in route).toBe(false);
    expect(existsSync(join(process.cwd(), 'app/api/integrations/geststock/rotate-secret/commit'))).toBe(false);
  });
});
