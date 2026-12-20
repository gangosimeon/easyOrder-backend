import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';

import nextConfig from '../next.config.mjs';
import { proxy } from '../proxy';

/**
 * En-têtes CORS de l'API : définis dans `proxy.ts` seulement (liste blanche d'origines), plus dans
 * `next.config.mjs`. J5 : `Retry-After` lisible par l'écran Angular (autre origine) sur les 429.
 */
describe('CORS de l’API (proxy.ts)', () => {
  const ALLOWED = 'http://localhost:4200';

  function request(path: string, init: { method?: string; origin?: string; token?: boolean } = {}): NextRequest {
    const headers = new Headers();
    if (init.origin) headers.set('origin', init.origin);
    if (init.token) headers.set('authorization', 'Bearer x');
    return new NextRequest(`http://localhost:4000${path}`, { method: init.method ?? 'GET', headers });
  }

  it('origine autorisée : origine renvoyée, méthodes, en-têtes et identifiants inchangés, Retry-After exposé', () => {
    for (const req of [
      request('/api/integrations/geststock/link', { method: 'OPTIONS', origin: ALLOWED }),
      request('/api/integrations/geststock/link', { origin: ALLOWED, token: true }),
      request('/api/auth/login', { method: 'POST', origin: ALLOWED }),
    ]) {
      const headers = proxy(req).headers;
      expect(headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED);
      expect(headers.get('Access-Control-Allow-Methods')).toBe('GET,POST,PUT,PATCH,DELETE,OPTIONS');
      expect(headers.get('Access-Control-Allow-Headers')).toBe('Content-Type,Authorization');
      expect(headers.get('Access-Control-Allow-Credentials')).toBe('true');
      expect(headers.get('Access-Control-Expose-Headers')).toBe('Retry-After');
    }
  });

  it('401 sans jeton : en-têtes CORS présents (message lisible par l’écran Angular)', async () => {
    const response = proxy(request('/api/integrations/geststock/link', { origin: ALLOWED }));
    expect(response.status).toBe(401);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED);
  });

  it('origine inconnue : aucun en-tête CORS', () => {
    const headers = proxy(request('/api/integrations/geststock/link', { method: 'OPTIONS', origin: 'https://evil.test' })).headers;
    expect(headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(headers.get('Access-Control-Expose-Headers')).toBeNull();
  });

  it('next.config.mjs ne définit plus le CORS de l’API (pas d’en-têtes en double)', async () => {
    const rules = await nextConfig.headers!();
    expect(rules.find((rule) => rule.source === '/api/:path*')).toBeUndefined();
    for (const rule of rules) {
      const keys = rule.headers.map((h) => h.key);
      // Seule exception : images OG publiques (`/api/og`, origine `*`, sans identifiants).
      expect(keys).not.toContain('Access-Control-Allow-Credentials');
      expect(keys).not.toContain('Access-Control-Expose-Headers');
    }
  });
});
