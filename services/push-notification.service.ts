import webpush from 'web-push';
import { readServiceAccount, sendFcm } from '@/lib/fcm';
import { recordAndroidPush } from '@/lib/push-status';
import DeviceToken from '@/models/device-token.model';
import PushSubscription from '@/models/push-subscription.model';

function getVapidDetails() {
  const publicKey  = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject    = process.env.VAPID_SUBJECT || 'mailto:jecreemaboutique@gmail.com';

  if (!publicKey || !privateKey) {
    throw new Error('VAPID_PUBLIC_KEY et VAPID_PRIVATE_KEY sont requis dans .env.local');
  }

  return { publicKey, privateKey, subject };
}

export interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  badge?: string;
  url?: string;
}

export async function saveSubscription(
  userId: string,
  endpoint: string,
  keys: { p256dh: string; auth: string }
): Promise<void> {
  // Upsert : si le endpoint existe déjà pour cet utilisateur, on le met à jour
  await PushSubscription.findOneAndUpdate(
    { endpoint },
    { userId, endpoint, keys },
    { upsert: true, new: true }
  );
}

export async function deleteSubscription(endpoint: string): Promise<void> {
  await PushSubscription.deleteOne({ endpoint });
}

/** Rattache l'appareil au compte connecté (et le détache du compte précédent). */
export async function saveDeviceToken(userId: string, token: string): Promise<void> {
  await DeviceToken.findOneAndUpdate({ token }, { userId, token }, { upsert: true });
}

/**
 * Notifie l'utilisateur sur tous ses appareils : navigateurs (Web Push) et application Android (Firebase).
 * Les deux canaux sont indépendants : la panne de l'un n'empêche pas l'autre.
 */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<void> {
  const results = await Promise.allSettled([sendWebPush(userId, payload), sendAndroidPush(userId, payload)]);
  for (const result of results) {
    if (result.status === 'rejected') console.error('[PushNotification] Canal en échec :', result.reason);
  }
}

async function sendAndroidPush(userId: string, payload: PushPayload): Promise<void> {
  const devices = await DeviceToken.find({ userId }).lean();
  const result = { devices: devices.length, sent: 0, expired: 0, errors: [] as string[] };
  if (devices.length === 0) {
    recordAndroidPush(result);
    return;
  }

  let account: ReturnType<typeof readServiceAccount>;
  try {
    account = readServiceAccount();
  } catch (err) {
    recordAndroidPush({ ...result, errors: ['key_invalid'] });
    throw err;
  }
  if (!account) {
    recordAndroidPush({ ...result, errors: ['key_absent'] });
    console.warn('[PushNotification] FIREBASE_SERVICE_ACCOUNT absent : application Android non notifiée');
    return;
  }
  let outcome: Awaited<ReturnType<typeof sendFcm>>;
  try {
    outcome = await sendFcm(account, devices.map(d => d.token),
      { title: payload.title, body: payload.body, url: payload.url || '/orders' });
  } catch (err) {
    recordAndroidPush({ ...result, errors: ['auth_failed'] });
    throw err;
  }
  const { expired, errors } = outcome;
  recordAndroidPush({
    ...result, expired: expired.length, errors, sent: devices.length - expired.length - errors.length,
  });
  if (expired.length) await DeviceToken.deleteMany({ token: { $in: expired } });
}

async function sendWebPush(
  userId: string,
  payload: PushPayload
): Promise<void> {
  const { publicKey, privateKey, subject } = getVapidDetails();

  webpush.setVapidDetails(subject, publicKey, privateKey);

  const subscriptions = await PushSubscription.find({ userId }).lean();

  if (subscriptions.length === 0) return;

  const expiredEndpoints: string[] = [];

  await Promise.allSettled(
    subscriptions.map(async (sub) => {
      const pushSubscription = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys.p256dh,
          auth:   sub.keys.auth,
        },
      };

      // Payload au format Angular ngsw :
      // - "notification" est le format attendu par ngsw-worker.js
      // - "data.onActionClick" permet d'ouvrir la bonne URL au clic
      const targetUrl = payload.url || '/orders';
      const notificationPayload = JSON.stringify({
        notification: {
          title:   payload.title,
          body:    payload.body,
          icon:    payload.icon  || '/assets/icons/web-app-manifest-192x192.png',
          badge:   payload.badge || '/assets/icons/web-app-manifest-96x96.png',
          vibrate: [200, 100, 200],
          tag:     'new-order',
          renotify: true,
          data: {
            url: targetUrl,
            onActionClick: {
              default: {
                operation: 'navigateLastFocusedOrOpen',
                url: targetUrl,
              },
            },
          },
        },
      });

      try {
        await webpush.sendNotification(pushSubscription, notificationPayload);
      } catch (err: unknown) {
        const e = err as { statusCode?: number };
        // 404 ou 410 : subscription expirée, à supprimer
        if (e.statusCode === 404 || e.statusCode === 410) {
          expiredEndpoints.push(sub.endpoint);
          console.warn(`[PushNotification] Subscription expirée supprimée: ${sub.endpoint.slice(0, 60)}...`);
        } else {
          console.error('[PushNotification] Erreur envoi push:', err);
        }
      }
    })
  );

  // Nettoyage des subscriptions expirées
  if (expiredEndpoints.length > 0) {
    await PushSubscription.deleteMany({ endpoint: { $in: expiredEndpoints } });
  }
}
