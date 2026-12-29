import jwt from 'jsonwebtoken';

/**
 * Envoi par Firebase Cloud Messaging (API HTTP v1) vers l'application Android.
 * Compte de service dans FIREBASE_SERVICE_ACCOUNT : contenu du fichier JSON, tel quel ou encodé en base64.
 */
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE     = 'https://www.googleapis.com/auth/firebase.messaging';
/** Canal Android créé par l'application (même identifiant que dans native-push.service.ts). */
const CHANNEL_ID = 'orders';
/** L'envoi est attendu pendant la création d'une commande : il ne doit pas la bloquer. */
const TIMEOUT_MS = 5000;

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface FcmMessage {
  title: string;
  body: string;
  url: string;
}

let accessToken: { value: string; expiresAt: number; account: string } | null = null;

/** Compte de service, ou null si la variable est absente. Lève une erreur (sans son contenu) si elle est illisible. */
export function readServiceAccount(): ServiceAccount | null {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!raw) return null;
  let account: Partial<ServiceAccount>;
  try {
    account = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT illisible : JSON ou base64 attendu');
  }
  const { project_id, client_email, private_key } = account;
  if (!project_id || !client_email || !private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT incomplet : project_id, client_email et private_key requis');
  }
  // Certains fichiers d'environnement doublent l'échappement des retours à la ligne.
  return { project_id, client_email, private_key: private_key.replace(/\\n/g, '\n') };
}

async function getAccessToken(account: ServiceAccount): Promise<string> {
  if (accessToken && accessToken.account === account.client_email && accessToken.expiresAt > Date.now()) {
    return accessToken.value;
  }
  const assertion = jwt.sign({ scope: SCOPE }, account.private_key, {
    algorithm: 'RS256', issuer: account.client_email, audience: TOKEN_URL, expiresIn: '1h',
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Authentification Firebase refusée (${res.status})`);
  const body = await res.json() as { access_token: string; expires_in: number };
  // Renouvelé une minute avant l'expiration.
  accessToken = {
    value: body.access_token, account: account.client_email, expiresAt: Date.now() + (body.expires_in - 60) * 1000,
  };
  return accessToken.value;
}

/** Envoie le message à chaque appareil. `expired` : jetons que Firebase déclare désinstallés ou périmés. */
export async function sendFcm(
  account: ServiceAccount, tokens: string[], message: FcmMessage,
): Promise<{ expired: string[]; errors: string[] }> {
  const bearer = await getAccessToken(account);
  const expired: string[] = [];
  const errors: string[] = [];

  await Promise.all(tokens.map(async token => {
    try {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token,
            notification: { title: message.title, body: message.body },
            data: { url: message.url },
            // Priorité haute : affichée tout de suite, même téléphone en veille.
            android: { priority: 'HIGH', ttl: '86400s', notification: { channel_id: CHANNEL_ID, sound: 'default' } },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return;
      const error = await res.text();
      if (error.includes('UNREGISTERED')) {
        expired.push(token);
        return;
      }
      errors.push(`http_${res.status}`);
      console.error(`[FCM] Envoi refusé (${res.status}) : ${error.slice(0, 300)}`);
    } catch (err) {
      errors.push('network');
      console.error('[FCM] Envoi impossible :', (err as Error).message);
    }
  }));

  return { expired, errors };
}
