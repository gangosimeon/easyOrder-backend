import { readServiceAccount } from '@/lib/fcm';

/** Résultat du dernier envoi vers l'application Android. Exposé par /api/health : jamais de jeton, de clé ni d'identité. */
export interface AndroidPushResult {
  at: string;
  /** Appareils inscrits de la boutique concernée. 0 : aucun téléphone n'est inscrit sur ce compte. */
  devices: number;
  sent: number;
  expired: number;
  /** Codes courts : `key_absent`, `key_invalid`, `auth_failed`, `http_403`, `network`. */
  errors: string[];
}

// Sur globalThis : chaque route est compilée à part et aurait sinon sa propre copie de la variable.
const store = globalThis as typeof globalThis & { __androidPush?: AndroidPushResult };

export function recordAndroidPush(result: Omit<AndroidPushResult, 'at'>): void {
  store.__androidPush = { at: new Date().toISOString(), ...result };
}

export function getAndroidPushStatus(): { key: 'ok' | 'absent' | 'invalid'; last: AndroidPushResult | null } {
  let key: 'ok' | 'absent' | 'invalid';
  try {
    key = readServiceAccount() ? 'ok' : 'absent';
  } catch {
    key = 'invalid';
  }
  return { key, last: store.__androidPush ?? null };
}
