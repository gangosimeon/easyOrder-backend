import { generateKeyPairSync } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Le service réel (simulé par défaut dans setup.ts) ; seuls les appels réseau sont interceptés.
vi.unmock('@/services/push-notification.service');
vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification: vi.fn() } }));

import webpush from 'web-push';
import { GET as health } from '@/app/api/health/route';
import { POST as registerDevice } from '@/app/api/notifications/device/route';
import DeviceToken from '@/models/device-token.model';
import PushSubscription from '@/models/push-subscription.model';
import { sendPushToUser } from '@/services/push-notification.service';
import { createShop, jsonRequest } from './helpers';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const ACCOUNT = JSON.stringify({ project_id: 'demo', client_email: 'test@demo.iam.gserviceaccount.com', private_key: privateKey });
const TOKEN_A = 'jeton-appareil-A-0123456789';
const TOKEN_B = 'jeton-appareil-B-0123456789';
const PAYLOAD = { title: 'Nouvelle commande', body: 'Ali — 5 000 FCFA', url: '/orders' };

const register = (token: string, body: unknown) =>
  registerDevice(jsonRequest('/api/notifications/device', body, { token }));

describe('notifications de l\'application Android', () => {
  let sent: { token: string; android: { notification: { channel_id: string } }; data: { url: string } }[];
  let reply: (token: string) => Response;

  beforeEach(() => {
    sent = [];
    reply = () => Response.json({ name: 'ok' });
    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', Buffer.from(ACCOUNT).toString('base64'));
    vi.stubEnv('VAPID_PUBLIC_KEY', 'pub');
    vi.stubEnv('VAPID_PRIVATE_KEY', 'priv');
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.startsWith('https://oauth2.googleapis.com/')) return Response.json({ access_token: 'acces', expires_in: 3600 });
      expect(url).toBe('https://fcm.googleapis.com/v1/projects/demo/messages:send');
      const { message } = JSON.parse(init.body as string);
      sent.push(message);
      return reply(message.token);
    }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('envoie la commande sur chaque appareil du commerçant, et seulement les siens', async () => {
    const a = await createShop('Awa', '70000201');
    const b = await createShop('Binta', '70000202');
    expect((await register(a.token, { token: TOKEN_A })).status).toBe(200);
    await register(b.token, { token: TOKEN_B });

    await sendPushToUser(a.id, PAYLOAD);
    expect(sent.map(m => m.token)).toEqual([TOKEN_A]);
    expect(sent[0]).toMatchObject({
      notification: { title: PAYLOAD.title, body: PAYLOAD.body }, data: { url: '/orders' },
      android: { priority: 'HIGH', notification: { channel_id: 'orders' } },
    });
  });

  it('un appareil qui change de compte ne reçoit plus les commandes de l\'ancien', async () => {
    const a = await createShop('Awa', '70000203');
    const b = await createShop('Binta', '70000204');
    await register(a.token, { token: TOKEN_A });
    await register(b.token, { token: TOKEN_A });
    await sendPushToUser(a.id, PAYLOAD);
    expect(sent).toHaveLength(0);
    await sendPushToUser(b.id, PAYLOAD);
    expect(sent).toHaveLength(1);
  });

  it('oublie un appareil désinstallé, garde celui dont l\'envoi échoue pour une autre raison', async () => {
    const a = await createShop('Awa', '70000205');
    await register(a.token, { token: TOKEN_A });
    await register(a.token, { token: TOKEN_B });
    reply = token => token === TOKEN_A
      ? Response.json({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 })
      : Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
    await sendPushToUser(a.id, PAYLOAD);
    expect((await DeviceToken.find().lean()).map(d => d.token)).toEqual([TOKEN_B]);
  });

  it('les deux canaux sont indépendants', async () => {
    const a = await createShop('Awa', '70000206');
    await register(a.token, { token: TOKEN_A });
    await PushSubscription.create({ userId: a.id, endpoint: 'https://push.exemple/1', keys: { p256dh: 'p', auth: 'a' } });

    // Web Push non configuré : Android est notifié.
    vi.stubEnv('VAPID_PRIVATE_KEY', '');
    await sendPushToUser(a.id, PAYLOAD);
    expect(sent).toHaveLength(1);

    // Firebase absent ou illisible : le web est notifié, sans erreur.
    vi.stubEnv('VAPID_PRIVATE_KEY', 'priv');
    for (const value of ['', 'pas-du-json']) {
      vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', value);
      await expect(sendPushToUser(a.id, PAYLOAD)).resolves.toBeUndefined();
    }
    expect(webpush.sendNotification).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
  });

  it('/api/health dit où l\'envoi bloque, sans rien révéler', async () => {
    const status = async () => (await (await health()).json()).checks.androidPush;
    const a = await createShop('Awa', '70000208');
    await sendPushToUser(a.id, PAYLOAD);
    expect(await status()).toMatchObject({ key: 'ok', last: { devices: 0, sent: 0, errors: [] } });

    await register(a.token, { token: TOKEN_A });
    await sendPushToUser(a.id, PAYLOAD);
    expect(await status()).toMatchObject({ key: 'ok', last: { devices: 1, sent: 1, errors: [] } });

    reply = () => Response.json({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 });
    await sendPushToUser(a.id, PAYLOAD);
    const refused = await status();
    expect(refused.last).toMatchObject({ sent: 0, errors: ['http_403'] });
    expect(JSON.stringify(refused)).not.toContain(TOKEN_A);

    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', '');
    await sendPushToUser(a.id, PAYLOAD);
    expect(await status()).toMatchObject({ key: 'absent', last: { errors: ['key_absent'] } });
    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', 'coupee');
    await sendPushToUser(a.id, PAYLOAD);
    expect(await status()).toMatchObject({ key: 'invalid', last: { errors: ['key_invalid'] } });
  });

  it('refuse un appareil sans connexion ou un jeton invalide', async () => {
    const a = await createShop('Awa', '70000207');
    expect((await registerDevice(jsonRequest('/api/notifications/device', { token: TOKEN_A }))).status).toBe(401);
    expect((await register(a.token, { token: 'court' })).status).toBe(400);
    expect(await DeviceToken.countDocuments()).toBe(0);
  });
});
