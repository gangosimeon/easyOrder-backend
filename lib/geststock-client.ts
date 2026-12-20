import { createHash, randomBytes } from 'node:crypto';

import { IntegrationConfigError, isIntegrationEnabled } from '@/lib/integration-crypto';
import { Logger } from '@/lib/logger';

/**
 * Client HTTP de l'API d'intégration GestStock (intégration GestStock, lot 2, J3 ; v14-D1, v14-D3, v14-D4 ; contrat
 * `integration-v1` et code GestStock G8, G11, G14 qui fait foi).
 *
 * - **Démarrage** : `state` et vérificateur PKCE (32 octets aléatoires, base64url : 43 caractères, compatibles avec
 *   J2 et la RFC 7636), dépôt de la demande (`POST /oauth/par`, HTTP Basic), URL d'autorisation du frontend
 *   GestStock (`client_id` et `request_uri`).
 * - **Retour** : `iss` comparé exactement à l'émetteur attendu (RFC 9207), puis échange du code
 *   (`authorization_code`, `code_verifier`) ; liaison, secret de liaison et premier jeton rendus.
 * - **Jeton de liaison** (`client_credentials`) : en mémoire seulement, par liaison, jusqu'à l'expiration moins une
 *   minute, une seule requête pour des appels simultanés, invalidé sur un 401.
 * - **Liaison** : `GET /link`, `POST /link/revoke` (déjà révoquée : succès, comme le prévoit le contrat).
 *
 * Erreurs : {@link GeststockError} typée ({@link GeststockErrorKind}), message fixe ; jamais de secret, de jeton, de
 * code, de vérificateur, de `state` ni de `error_description` du serveur dans un message ou un journal. Chaque appel
 * a un délai (AbortController) ; les redirections ne sont jamais suivies.
 *
 * Réessais : seulement l'échange du code sur un 503 émis par GestStock avant toute consommation du code
 * (`temporarily_unavailable` du drapeau de publication, ou `RATE_LIMIT_UNAVAILABLE` du limiteur), au plus
 * {@link EXCHANGE_ATTEMPTS} tentatives (attentes de 0,5 puis 1 s). Jamais après un délai dépassé ni sur un 503 d'un
 * intermédiaire : le code a pu être consommé, et le rejouer révoquerait la liaison (v14-D14). Aucun réessai sur
 * 429 : `retryAfterSeconds` est rendu à l'appelant.
 */

export const GESTSTOCK_DEFAULT_ISSUER = 'geststock-integration';

/** Tentatives de l'échange du code sur un 503 sûr (la première comprise). */
export const EXCHANGE_ATTEMPTS = 3;

/** Attentes entre les tentatives de l'échange du code (ms). */
const EXCHANGE_BACKOFF_MS = [500, 1000];

/** Délai par défaut de chaque appel. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Marge avant l'expiration d'un jeton : renouvelé dans sa dernière minute. */
const TOKEN_MARGIN_MS = 60_000;

/** Longueur maximale conservée d'un motif (limite du modèle J2). */
const REASON_MAX_LENGTH = 64;

/**
 * Longueur maximale du nom de l'entreprise, en caractères : celle de sa source chez GestStock
 * (`platform.company.trade_name`, `varchar(150)`, G15).
 */
export const COMPANY_NAME_MAX_LENGTH = 150;

/** Caractères de contrôle Unicode (catégorie Cc : U+0000 à U+001F, U+007F à U+009F). */
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g;

const API_PATH = '/api/integration/v1';
const AUTHORIZE_PATH = '/integrations/jecreemaboutique/authorize';
const REQUEST_URI_PREFIX = 'urn:ietf:params:oauth:request_uri:';
const LINK_STATUSES = ['ACTIVE', 'SUSPENDED', 'REVOKED'] as const;

export type GeststockErrorKind =
  /** 401 invalid_client : identifiants du client JCMB refusés (configuration), aucun réessai. */
  | 'INVALID_CLIENT'
  /** 400 invalid_grant : code ou secret de liaison refusé. */
  | 'INVALID_GRANT'
  /** Liaison révoquée chez GestStock : à passer en REVOKED par l'appelant. */
  | 'LINK_REVOKED'
  /** `iss` du retour absent ou différent de l'émetteur attendu. */
  | 'INVALID_ISSUER'
  /** 429 : `retryAfterSeconds` rendu. */
  | 'RATE_LIMITED'
  /** 503 : GestStock ou un intermédiaire indisponible. */
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'REDIRECT'
  | 'NETWORK'
  /** Réponse inattendue : non JSON, mal formée, statut de liaison non pris en charge. */
  | 'PROTOCOL'
  /** Autre refus (400 invalid_request, 403, 404…) : `status` et `code` rendus. */
  | 'REJECTED'
  /** 409 CURSOR_AHEAD : `after` dépasse le dernier seq attribué ; arrêt de la synchronisation. */
  | 'CURSOR_AHEAD'
  /** 410 CURSOR_EXPIRED : `after` est sous le repère de purge ; reprise depuis l'instantané. */
  | 'CURSOR_EXPIRED'
  /** 410 SNAPSHOT_EXPIRED : jeton de page d'instantané expiré (24 h) ; reprendre depuis la première page. */
  | 'SNAPSHOT_EXPIRED';

const MESSAGES: Record<GeststockErrorKind, string> = {
  INVALID_CLIENT: 'GestStock refuse les identifiants du client JeCréeMaBoutique (configuration).',
  INVALID_GRANT: 'GestStock refuse l’autorisation (code ou secret de liaison invalide, expiré ou déjà utilisé).',
  LINK_REVOKED: 'La liaison GestStock est révoquée.',
  INVALID_ISSUER: 'Réponse d’autorisation d’un émetteur inattendu.',
  RATE_LIMITED: 'Trop de requêtes vers GestStock : réessayez plus tard.',
  UNAVAILABLE: 'GestStock est momentanément indisponible.',
  TIMEOUT: 'GestStock n’a pas répondu à temps.',
  REDIRECT: 'Redirection inattendue de GestStock, non suivie.',
  NETWORK: 'GestStock est injoignable.',
  PROTOCOL: 'Réponse inattendue de GestStock.',
  REJECTED: 'GestStock a refusé la requête.',
  CURSOR_AHEAD: 'Curseur en avance sur le flux GestStock : réinitialisation requise.',
  CURSOR_EXPIRED: "Curseur GestStock expiré : reprise depuis l'instantané.",
  SNAPSHOT_EXPIRED: "Jeton de page d'instantané expiré (24 h) : reprendre depuis la première page.",
};

/** Erreur typée du client GestStock : message fixe, aucune valeur sensible. */
export class GeststockError extends Error {
  constructor(
    readonly kind: GeststockErrorKind,
    readonly details: { status?: number; code?: string; retryAfterSeconds?: number } = {}
  ) {
    super(MESSAGES[kind]);
    this.name = 'GeststockError';
  }
}

/** Bornes du secret de liaison (`IntegrationLinkSecretResponse.link_secret` du contrat GestStock). */
const LINK_SECRET_MIN_LENGTH = 32;
const LINK_SECRET_MAX_LENGTH = 256;

/** Résultat de `POST /link/secret` : nouveau secret (jamais journalisé) et fin de validité de l'ancien. */
export interface RotatedLinkSecret {
  linkSecret: string;
  previousSecretValidUntil: Date;
}

/** Dépôt vendable de la liaison, tel que renvoyé par GestStock. */
export interface RemoteLinkWarehouse {
  warehouseId: string;
  name: string;
  active: boolean;
  priority?: number;
}

/** Liaison telle que renvoyée par GestStock (`LinkView`), statut vérifié, motifs libres bornés. */
export interface RemoteLink {
  linkId: string;
  status: (typeof LINK_STATUSES)[number];
  suspensionReason: string | null;
  revocationReason: string | null;
  companyCode: string;
  /** Nom affichable de l'entreprise (G15), nettoyé et borné ; `null` s'il est absent ou inutilisable. */
  companyName: string | null;
  currency: string;
  externalShopId: string;
  scopes: string[];
  warehouses: RemoteLinkWarehouse[];
  createdAt: Date;
  lastSyncAt: Date | null;
  revokedAt: Date | null;
}

/** Démarrage d'une liaison : `state` et vérificateur à conserver (J2), URL à ouvrir dans le navigateur. */
export interface AuthorizationStart {
  state: string;
  codeVerifier: string;
  requestUri: string;
  expiresIn: number;
  authorizationUrl: string;
}

/** Résultat de l'échange du code : secret de liaison à chiffrer immédiatement (J2), jamais journalisé. */
export interface ExchangedLink {
  linkId: string;
  linkSecret: string;
  link: RemoteLink;
}

export interface LinkCredentials {
  linkId: string;
  /** Secret de liaison, lu seulement si un nouveau jeton est nécessaire (déchiffrement J2). */
  secret: () => Promise<string> | string;
}

/**
 * Résultat du téléchargement de l'image principale d'un produit (`GET /catalog/products/{id}/image`, G19).
 * - `image`        : image JPEG téléchargée ; `etag` = empreinte SHA-256 reçue (sans guillemets).
 * - `not_modified` : `If-None-Match` correspondait ; l'image locale est à jour.
 * - `not_found`    : produit inexistant, d'une autre entreprise ou sans image (G19-D3).
 */
export type ProductImageResult =
  | { kind: 'image'; data: Buffer; etag: string | null }
  | { kind: 'not_modified' }
  | { kind: 'not_found' };

/** Événement servi dans une page du flux (`ChangeEventBase`). */
export interface CatalogChangeEvent {
  seq: number;
  type: string;
  objectId: string;
  version: number;
  operation: 'UPSERT' | 'ARCHIVE';
  occurredAt: string;
  /** Absent pour les événements ARCHIVE. */
  data?: Record<string, unknown>;
}

/**
 * Page de l'instantané complet du catalogue (`GET /catalog/snapshot`).
 * Les sections sont servies dans l'ordre : CATEGORIES, PRODUCTS, PRODUCT_IMAGES, AVAILABILITY.
 * Une page ne contient des éléments que d'une ou deux sections au plus (transition en fin de section).
 */
export interface SnapshotPage {
  /** Seq de référence de l'instantané, fixe sur toutes les pages ; à utiliser comme `after` après l'instantané. */
  asOfSeq: number;
  /** Devise de l'entreprise (ISO 4217). */
  currency: string;
  categories: Record<string, unknown>[];
  products: Record<string, unknown>[];
  productImages: Record<string, unknown>[];
  /**
   * Disponibilités de la page (lot 4 ; `{ productId, available, perWarehouse, computedAt }`). `null` ou absent si
   * GestStock omet le champ : liaison sans la portée `stock:read` (v17-D1), le stock reste alors géré par la boutique.
   */
  availability?: Record<string, unknown>[] | null;
  /** `null` sur la dernière page. */
  nextPageToken: string | null;
}

/** Statuts d'une proposition de prix qui n'est pas le prix approuvé (`ChannelPrice.pending.status`). */
export const PRICE_PROPOSAL_STATUSES = ['PROPOSED', 'REJECTED', 'SUPERSEDED', 'WITHDRAWN'] as const;
export type PriceProposalStatus = (typeof PRICE_PROPOSAL_STATUSES)[number];

/**
 * Prix d'un produit pour la liaison (`ChannelPrice` du contrat, G22 ; D2) : prix de référence GestStock et sa version,
 * dernier prix approuvé (seul commercialisable) et dernière proposition de la boutique. Montants convertis en nombres
 * (deux décimales au plus dans le contrat).
 */
export interface ChannelPriceView {
  productId: string;
  referencePrice: number;
  /** Version du prix de référence (`product.version`) : `basedOnReferenceVersion` d'une proposition. */
  referenceVersion: number;
  approved: { price: number; currency: string; priceVersion: number; approvedAt: Date } | null;
  pending: { proposalId: string; price: number; status: PriceProposalStatus; rejectionReason: string | null } | null;
  referenceChangedSinceApproval: boolean;
}

/** Proposition de prix envoyée à GestStock (`POST /prices/proposals`). */
export interface PriceProposalInput {
  productId: string;
  price: number;
  currency: string;
  basedOnReferenceVersion: number;
  note?: string;
}

/** Identifiants de produits par appel de `GET /prices` (contrat : 1 à 100). */
export const MAX_PRICE_PRODUCTS = 100;

/** `Idempotency-Key` du contrat : 8 à 100 caractères, lettres, chiffres, `. _ : -`. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/;

/** Identifiant GestStock sous forme canonique 8-4-4-4-12. */
const CANONICAL_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Produit GestStock renvoyé par la recherche (schéma `Product` du contrat, prix en nombre ; produits actifs seulement). */
export interface CatalogProductView {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  categoryId: string;
  unit: string;
  referencePrice: number;
  version: number;
}

/** Résultats par recherche (contrat : 1 à 50, 20 par défaut). */
export const MAX_SEARCH_RESULTS = 50;

/**
 * Corps de `POST /online-orders` (G28), figé dans la commande JCMB à sa création : renvoyé à l'identique à chaque
 * tentative (GestStock répond 409 IDEMPOTENCY_KEY_REUSED si le corps change pour le même `externalOrderId`).
 */
export interface OnlineOrderRequest {
  externalOrderId: string;
  /** Date ISO 8601. */
  createdAt: string;
  currency: string;
  customer: { name: string; phone?: string };
  delivery: { mode: 'pickup' | 'delivery'; address?: string };
  note?: string;
  lines: { productId: string; quantity: number; unitPrice: string; priceVersion: number; sku?: string; label?: string }[];
}

/**
 * Commande en ligne vue par GestStock (`OnlineOrder`), réduite à ce que JCMB suit. Statuts connus : `RECEIVED`,
 * `RESERVED`, `REJECTED_STOCK`, `CANCELLED`, `EXPIRED`, `CONVERTED` ; un autre statut est rendu tel quel.
 */
export interface OnlineOrderView {
  orderId: string;
  externalOrderId: string;
  status: string;
  /** Motif d'annulation. */
  reason: string | null;
  /** Échéance de la réservation ; `null` sans réservation. */
  reservationExpiresAt: Date | null;
}

/** Page de résultats de `GET /catalog/changes`. */
export interface CatalogChangePage {
  items: CatalogChangeEvent[];
  /** `true` : rappeler immédiatement avec `after = lastSeq`. */
  hasMore: boolean;
  /** Dernier seq examiné (y compris les événements filtrés) : à enregistrer comme nouvel `after`. */
  lastSeq: number;
}

export interface GeststockClientOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

interface ClientConfig {
  apiBase: string;
  frontendOrigin: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  issuer: string;
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

interface HttpResult {
  status: number;
  headers: Headers;
  /** Corps JSON, ou `undefined` s'il n'est pas JSON. */
  body: unknown;
}

export class GeststockClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly tokens = new Map<string, CachedToken>();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(options: GeststockClientOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  // --- Démarrage -------------------------------------------------------------------------------------------

  /** Dépose la demande d'autorisation (PAR) pour la boutique ; rend le `state` et le vérificateur à conserver. */
  async startAuthorization(input: { shopId: string; shopName: string; scopes: string[] }): Promise<AuthorizationStart> {
    const config = clientConfig();
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const result = await this.call(config, '/oauth/par', {
      method: 'POST',
      headers: clientHeaders(config),
      body: new URLSearchParams({
        response_type: 'code',
        redirect_uri: config.redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        scope: input.scopes.join(' '),
        state,
        shop_id: input.shopId,
        shop_name: input.shopName,
      }).toString(),
    });
    if (result.status !== 201) throw oauthFailure(result, 'par');
    const body = result.body as { request_uri?: unknown; expires_in?: unknown } | undefined;
    if (typeof body?.request_uri !== 'string' || !body.request_uri.startsWith(REQUEST_URI_PREFIX) || !positiveInteger(body.expires_in)) {
      throw protocol('par');
    }
    const authorizationUrl = new URL(AUTHORIZE_PATH, config.frontendOrigin);
    authorizationUrl.searchParams.set('client_id', config.clientId);
    authorizationUrl.searchParams.set('request_uri', body.request_uri);
    return { state, codeVerifier, requestUri: body.request_uri, expiresIn: body.expires_in, authorizationUrl: authorizationUrl.toString() };
  }

  // --- Retour --------------------------------------------------------------------------------------------

  /**
   * Retour de l'écran d'autorisation : `iss` d'abord (RFC 9207, comparaison exacte, aucun appel sinon), puis
   * échange du code. Le `state` est vérifié par l'appelant (J2) avant cet appel.
   */
  async exchangeCode(input: { code: string; codeVerifier: string; iss: string | null | undefined }): Promise<ExchangedLink> {
    const config = clientConfig();
    if (typeof input.iss !== 'string' || input.iss !== config.issuer) {
      Logger.warn('Retour d’autorisation GestStock refusé : émetteur absent ou inattendu.');
      throw new GeststockError('INVALID_ISSUER');
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: config.redirectUri,
      code_verifier: input.codeVerifier,
    }).toString();
    for (let attempt = 1; ; attempt++) {
      const result = await this.call(config, '/oauth/token', { method: 'POST', headers: clientHeaders(config), body });
      if (result.status === 200) return this.exchanged(result.body);
      if (result.status === 503 && retryableUnavailable(result.body) && attempt < EXCHANGE_ATTEMPTS) {
        Logger.warn(`Échange du code GestStock : indisponible (tentative ${attempt}/${EXCHANGE_ATTEMPTS}), nouvel essai.`);
        await this.sleep(EXCHANGE_BACKOFF_MS[attempt - 1]);
        continue;
      }
      throw oauthFailure(result, 'échange du code');
    }
  }

  private exchanged(raw: unknown): ExchangedLink {
    const body = raw as { link?: unknown; link_secret?: unknown } | undefined;
    const token = tokenFrom(raw, 'échange du code');
    if (typeof body?.link_secret !== 'string' || body.link_secret.length === 0) throw protocol('échange du code');
    const link = remoteLink(body.link, 'échange du code');
    this.tokens.set(link.linkId, { value: token.value, expiresAt: this.now() + token.expiresIn * 1000 });
    return { linkId: link.linkId, linkSecret: body.link_secret, link };
  }

  // --- Jeton de liaison ----------------------------------------------------------------------------------

  /** Jeton de la liaison : en cache s'il reste plus d'une minute, sinon une seule requête partagée. */
  async getLinkAccessToken(credentials: LinkCredentials): Promise<string> {
    const cached = this.tokens.get(credentials.linkId);
    if (cached && cached.expiresAt - TOKEN_MARGIN_MS > this.now()) return cached.value;
    const pending = this.inflight.get(credentials.linkId);
    if (pending) return pending;
    const request = this.fetchToken(credentials).finally(() => this.inflight.delete(credentials.linkId));
    this.inflight.set(credentials.linkId, request);
    return request;
  }

  /** Oublie le jeton de la liaison (401, révocation). */
  invalidateLinkToken(linkId: string): void {
    this.tokens.delete(linkId);
  }

  private async fetchToken(credentials: LinkCredentials): Promise<string> {
    const config = clientConfig();
    const secret = await credentials.secret();
    const result = await this.call(config, '/oauth/token', {
      method: 'POST',
      headers: clientHeaders(config),
      body: new URLSearchParams({ grant_type: 'client_credentials', link_id: credentials.linkId, link_secret: secret }).toString(),
    });
    if (result.status !== 200) throw oauthFailure(result, 'jeton de liaison', credentials.linkId);
    const token = tokenFrom(result.body, 'jeton de liaison');
    this.tokens.set(credentials.linkId, { value: token.value, expiresAt: this.now() + token.expiresIn * 1000 });
    return token.value;
  }

  // --- Liaison -------------------------------------------------------------------------------------------

  /** État de la liaison chez GestStock (`GET /link`). */
  async getLink(credentials: LinkCredentials): Promise<RemoteLink> {
    const result = await this.withLinkToken(credentials, (token) => ({ method: 'GET', headers: bearer(token) }), '/link');
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    return remoteLink(result.body, 'GET /link');
  }

  /**
   * Révocation par la boutique (`POST /link/revoke`, motif facultatif). Liaison déjà révoquée (401 LINK_REVOKED) :
   * succès, comme le prévoit le contrat. Le jeton de la liaison est oublié dans les deux cas.
   */
  async revokeLink(credentials: LinkCredentials, reason?: string): Promise<{ link: RemoteLink | null; alreadyRevoked: boolean }> {
    const result = await this.withLinkToken(
      credentials,
      (token) => ({
        method: 'POST',
        headers: { ...bearer(token), 'content-type': 'application/json' },
        body: JSON.stringify(reason === undefined ? {} : { reason }),
      }),
      '/link/revoke'
    );
    if (result.status === 401 && errorCode(result.body) === 'LINK_REVOKED') {
      this.invalidateLinkToken(credentials.linkId);
      return { link: null, alreadyRevoked: true };
    }
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    this.invalidateLinkToken(credentials.linkId);
    return { link: remoteLink(result.body, 'POST /link/revoke'), alreadyRevoked: false };
  }

  // --- Flux de catalogue ---------------------------------------------------------------------------------

  /**
   * Page du flux de catalogue (`GET /catalog/changes?after=<after>`, portée `catalog:read`).
   *
   * @throws {@link GeststockError} `CURSOR_AHEAD` (409) : curseur en avance, arrêt requis.
   * @throws {@link GeststockError} `CURSOR_EXPIRED` (410) : curseur expiré, reprise depuis l'instantané.
   */
  async getCatalogChanges(credentials: LinkCredentials, after: number, limit?: number): Promise<CatalogChangePage> {
    const params = new URLSearchParams({ after: String(after) });
    if (limit !== undefined) params.set('limit', String(limit));
    const result = await this.withLinkToken(credentials, (token) => ({ method: 'GET', headers: bearer(token) }), `/catalog/changes?${params}`);
    if (result.status === 409 && errorCode(result.body) === 'CURSOR_AHEAD') {
      throw new GeststockError('CURSOR_AHEAD', { status: 409 });
    }
    if (result.status === 410 && errorCode(result.body) === 'CURSOR_EXPIRED') {
      throw new GeststockError('CURSOR_EXPIRED', { status: 410 });
    }
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    const page = result.body as { items?: unknown; hasMore?: unknown; lastSeq?: unknown } | undefined;
    if (!Array.isArray(page?.items) || typeof page?.hasMore !== 'boolean' || typeof page?.lastSeq !== 'number') {
      throw protocol('GET /catalog/changes');
    }
    return {
      items: page.items as CatalogChangeEvent[],
      hasMore: page.hasMore,
      lastSeq: page.lastSeq,
    };
  }

  /**
   * Page de l'instantané complet du catalogue (`GET /catalog/snapshot`, portée `catalog:read`).
   * Les sections sont ordonnées : CATEGORIES → PRODUCTS → PRODUCT_IMAGES → AVAILABILITY.
   * Appeler sans `pageToken` pour la première page, puis avec `nextPageToken` de la page précédente.
   *
   * @throws {@link GeststockError} `SNAPSHOT_EXPIRED` (410) si le jeton de page a expiré (> 24 h).
   */
  async getSnapshot(credentials: LinkCredentials, pageToken?: string): Promise<SnapshotPage> {
    const params = new URLSearchParams();
    if (pageToken !== undefined) params.set('pageToken', pageToken);
    const qs = params.toString();
    const result = await this.withLinkToken(
      credentials,
      (token) => ({ method: 'GET', headers: bearer(token) }),
      `/catalog/snapshot${qs ? '?' + qs : ''}`
    );
    if (result.status === 410 && errorCode(result.body) === 'SNAPSHOT_EXPIRED') {
      throw new GeststockError('SNAPSHOT_EXPIRED', { status: 410 });
    }
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    const page = result.body as {
      asOfSeq?: unknown; currency?: unknown;
      categories?: unknown; products?: unknown; productImages?: unknown; availability?: unknown;
      nextPageToken?: unknown;
    } | undefined;
    if (typeof page?.asOfSeq !== 'number' || !Array.isArray(page?.categories) || !Array.isArray(page?.products)) {
      throw protocol('GET /catalog/snapshot');
    }
    return {
      asOfSeq: page.asOfSeq,
      currency: typeof page.currency === 'string' ? page.currency : '',
      categories: page.categories as Record<string, unknown>[],
      products: page.products as Record<string, unknown>[],
      productImages: Array.isArray(page.productImages) ? page.productImages as Record<string, unknown>[] : [],
      availability: Array.isArray(page.availability) ? page.availability as Record<string, unknown>[] : null,
      nextPageToken: typeof page.nextPageToken === 'string' ? page.nextPageToken : null,
    };
  }

  /**
   * Accusé de réception du curseur (`POST /catalog/changes/ack`, portée `catalog:read`).
   * Informe GestStock que tous les événements jusqu'au seq `seq` ont été appliqués ; GestStock
   * peut alors purger les événements antérieurs.
   *
   * @throws {@link GeststockError} `CURSOR_AHEAD` (409) si `seq` dépasse le dernier seq attribué.
   */
  async acknowledgeChanges(credentials: LinkCredentials, seq: number): Promise<{ acknowledgedSeq: number }> {
    const result = await this.withLinkToken(
      credentials,
      (token) => ({
        method: 'POST',
        headers: { ...bearer(token), 'content-type': 'application/json' },
        body: JSON.stringify({ seq }),
      }),
      '/catalog/changes/ack'
    );
    if (result.status === 409 && errorCode(result.body) === 'CURSOR_AHEAD') {
      throw new GeststockError('CURSOR_AHEAD', { status: 409 });
    }
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    const body = result.body as { acknowledgedSeq?: unknown } | undefined;
    if (typeof body?.acknowledgedSeq !== 'number') throw protocol('POST /catalog/changes/ack');
    return { acknowledgedSeq: body.acknowledgedSeq };
  }

  /**
   * Image principale d'un produit lié (`GET /catalog/products/{productId}/image`, portée `catalog:read`, G19).
   *
   * - Envoie `If-None-Match: "etag"` si `etag` est fourni ; `304` ⇒ `{ kind: 'not_modified' }`.
   * - `200` : image JPEG binaire + `ETag` fort (SHA-256) ⇒ `{ kind: 'image', data, etag }`.
   * - `404 PRODUCT_IMAGE_NOT_FOUND` : produit inexistant, autre entreprise ou sans image ⇒ `{ kind: 'not_found' }`.
   * - Le client enregistre l'`ETag` **reçu**, pas l'empreinte de l'événement (G19-D9).
   *
   * @throws {@link GeststockError} `RATE_LIMITED` (429 ; `retryAfterSeconds` rendu).
   */
  async getCatalogProductImage(
    credentials: LinkCredentials,
    productId: string,
    etag?: string | null,
  ): Promise<ProductImageResult> {
    const extraHeaders: Record<string, string> = { accept: 'image/jpeg, application/problem+json' };
    if (etag) extraHeaders['if-none-match'] = `"${etag}"`;

    const path = `/catalog/products/${productId}/image`;
    const config = clientConfig();
    const makeInit = (token: string): RequestInit => ({
      method: 'GET',
      headers: { ...bearer(token), ...extraHeaders },
    });

    let result = await this.callImage(config, path, makeInit(await this.getLinkAccessToken(credentials)));
    if (result.status === 401 && errorCode(result.body) === 'INVALID_TOKEN') {
      this.invalidateLinkToken(credentials.linkId);
      result = await this.callImage(config, path, makeInit(await this.getLinkAccessToken(credentials)));
    }
    if (result.status === 401) this.invalidateLinkToken(credentials.linkId);

    if (result.status === 304) return { kind: 'not_modified' };
    if (result.status === 200 && result.binary) {
      const rawEtag = result.headers.get('etag') ?? '';
      // ETag faible (W/"...") rejeté : ne représente pas une correspondance byte-for-byte (RFC 7232 §2.3).
      // GestStock garantit des ETags forts pour les images ; un ETag faible est ignoré.
      if (rawEtag.startsWith('W/')) {
        Logger.warn(`getCatalogProductImage (${credentials.linkId}) : ETag faible reçu (${rawEtag}), ignoré.`);
        return { kind: 'image', data: result.binary, etag: null };
      }
      const receivedEtag = rawEtag.replace(/^"(.*)"$/, '$1') || null;
      return { kind: 'image', data: result.binary, etag: receivedEtag };
    }
    if (result.status === 404 && errorCode(result.body) === 'PRODUCT_IMAGE_NOT_FOUND') {
      return { kind: 'not_found' };
    }
    const httpResult: HttpResult = { status: result.status, headers: result.headers, body: result.body };
    throw linkFailure(httpResult, credentials.linkId, this);
  }

  // --- Recherche pour le rapprochement (G23) -------------------------------------------------------------------

  /**
   * Produits actifs de l'entreprise dont le sku ou le nom contient `q` (`GET /catalog/products/search`, portée
   * `catalog:match`). `q` : 2 à 100 caractères après suppression des blancs de bord, sans caractère de contrôle ;
   * sinon `RangeError` sans appel. Aucune association n'est créée chez GestStock.
   */
  async searchCatalogProducts(credentials: LinkCredentials, q: string, limit = 20): Promise<CatalogProductView[]> {
    const term = q.trim();
    const length = Array.from(term).length;
    if (length < 2 || length > 100 || /\p{Cc}/u.test(term)) throw new RangeError('Terme de recherche hors du contrat.');
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_RESULTS) throw new RangeError('Limite de recherche hors du contrat.');
    const params = new URLSearchParams({ q: term, limit: String(limit) });
    const result = await this.withLinkToken(
      credentials,
      (token) => ({ method: 'GET', headers: bearer(token) }),
      `/catalog/products/search?${params}`
    );
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    const items = (result.body as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(items)) throw protocol('GET /catalog/products/search');
    return items.map((item) => {
      const parsed = catalogProduct(item);
      if (!parsed) throw protocol('GET /catalog/products/search');
      return parsed;
    });
  }

  // --- Prix de la liaison (G22 ; D2) ---------------------------------------------------------------------------

  /**
   * Prix de la liaison pour ces produits (`GET /prices?productIds=…`, portée `catalog:read`) ; produits introuvables
   * omis par GestStock. Aucun identifiant : aucun appel. Plus de {@link MAX_PRICE_PRODUCTS} : à découper par l'appelant.
   */
  async getChannelPrices(credentials: LinkCredentials, productIds: string[]): Promise<ChannelPriceView[]> {
    if (productIds.length === 0) return [];
    if (productIds.length > MAX_PRICE_PRODUCTS) {
      throw new RangeError(`Au plus ${MAX_PRICE_PRODUCTS} produits par lecture des prix.`);
    }
    const params = new URLSearchParams({ productIds: productIds.join(',') });
    const result = await this.withLinkToken(credentials, (token) => ({ method: 'GET', headers: bearer(token) }), `/prices?${params}`);
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    const items = (result.body as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(items)) throw protocol('GET /prices');
    return items.map((item) => {
      const parsed = parseChannelPrice(item);
      if (!parsed) throw protocol('GET /prices');
      return parsed;
    });
  }

  /**
   * Proposition de prix (`POST /prices/proposals`, portée `price:propose`, en-tête `Idempotency-Key`). `created` :
   * `false` si GestStock renvoie la réponse enregistrée d'une requête rejouée (même clé, même requête). Refus :
   * `REJECTED` avec le code du contrat (`PRICE_VERSION_MISMATCH`, `PRODUCT_ARCHIVED`, `IDEMPOTENCY_KEY_REUSED`…).
   */
  async proposePrice(
    credentials: LinkCredentials,
    input: PriceProposalInput,
    idempotencyKey: string,
  ): Promise<{ created: boolean; price: ChannelPriceView }> {
    if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) throw new RangeError('Idempotency-Key hors du format du contrat.');
    const body: Record<string, unknown> = {
      productId: input.productId,
      price: decimalText(input.price),
      currency: input.currency,
      basedOnReferenceVersion: input.basedOnReferenceVersion,
    };
    if (input.note !== undefined) body.note = input.note;
    const result = await this.withLinkToken(
      credentials,
      (token) => ({
        method: 'POST',
        headers: { ...bearer(token), 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
        body: JSON.stringify(body),
      }),
      '/prices/proposals'
    );
    if (result.status !== 200 && result.status !== 201) throw linkFailure(result, credentials.linkId, this);
    const price = parseChannelPrice(result.body);
    if (!price) throw protocol('POST /prices/proposals');
    return { created: result.status === 201, price };
  }

  /** Retrait d'une proposition encore en attente (`DELETE /prices/proposals/{id}`, portée `price:propose`, G25). */
  async withdrawPriceProposal(credentials: LinkCredentials, proposalId: string): Promise<void> {
    if (!CANONICAL_UUID.test(proposalId)) throw new RangeError('Identifiant de proposition non canonique.');
    const result = await this.withLinkToken(
      credentials,
      (token) => ({ method: 'DELETE', headers: bearer(token) }),
      `/prices/proposals/${proposalId}`
    );
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
  }

  // --- Commandes en ligne (lot 5, G28) -------------------------------------------------------------------------

  /**
   * Transmet une commande (`POST /online-orders`, portée `orders:write`), idempotente par (liaison,
   * `externalOrderId`) : `created` est `false` si GestStock renvoie la commande déjà enregistrée. Stock insuffisant :
   * statut `REJECTED_STOCK`, sans erreur. Refus : `REJECTED` avec le code (`PRICE_VERSION_MISMATCH`…).
   */
  async createOnlineOrder(credentials: LinkCredentials, request: OnlineOrderRequest): Promise<{ created: boolean; order: OnlineOrderView }> {
    const result = await this.withLinkToken(
      credentials,
      (token) => ({ method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' }, body: JSON.stringify(request) }),
      '/online-orders'
    );
    if (result.status !== 200 && result.status !== 201) throw linkFailure(result, credentials.linkId, this);
    return { created: result.status === 201, order: onlineOrderView(result.body, 'POST /online-orders') };
  }

  /** Commande par son identifiant GestStock (`GET /online-orders/{id}`, portée `orders:read`) ; constate l'expiration. */
  async getOnlineOrder(credentials: LinkCredentials, orderId: string): Promise<OnlineOrderView> {
    if (!CANONICAL_UUID.test(orderId)) throw new RangeError('Identifiant de commande non canonique.');
    const result = await this.withLinkToken(credentials, (token) => ({ method: 'GET', headers: bearer(token) }), `/online-orders/${orderId}`);
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    return onlineOrderView(result.body, 'GET /online-orders/{id}');
  }

  /** Annule la commande (`POST /online-orders/{id}/cancel`, portée `orders:write`) ; déjà annulée : succès. */
  async cancelOnlineOrder(credentials: LinkCredentials, orderId: string, reason?: string): Promise<OnlineOrderView> {
    if (!CANONICAL_UUID.test(orderId)) throw new RangeError('Identifiant de commande non canonique.');
    const result = await this.withLinkToken(
      credentials,
      (token) => ({
        method: 'POST',
        headers: { ...bearer(token), 'content-type': 'application/json' },
        body: JSON.stringify(reason === undefined ? {} : { reason }),
      }),
      `/online-orders/${orderId}/cancel`
    );
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    return onlineOrderView(result.body, 'POST /online-orders/{id}/cancel');
  }

  // --- Rotation du secret (G14, J12.2) -------------------------------------------------------------------------

  /**
   * Rotation du secret de liaison (`POST /link/secret`, G14, v14-D6), en **une seule étape** : GestStock émet un
   * nouveau secret, renvoyé une seule fois, et n'en garde que l'empreinte. L'ancien secret reste accepté jusqu'au
   * premier usage du nouveau, **24 h au plus** : passé ce délai, GestStock promeut le nouveau même s'il n'a jamais
   * servi. L'appelant doit donc enregistrer le nouveau secret aussitôt ; s'il le perd, il rappelle la route avec
   * l'ancien secret, encore valide, et le nouvel appel remplace le secret en attente.
   */
  async rotateSecret(credentials: LinkCredentials): Promise<RotatedLinkSecret> {
    const result = await this.withLinkToken(credentials, (token) => ({ method: 'POST', headers: bearer(token) }), '/link/secret');
    if (result.status !== 200) throw linkFailure(result, credentials.linkId, this);
    const body = result.body as { link_secret?: unknown; previousSecretValidUntil?: unknown } | undefined;
    const validUntil = typeof body?.previousSecretValidUntil === 'string' ? new Date(body.previousSecretValidUntil) : null;
    if (
      typeof body?.link_secret !== 'string' ||
      body.link_secret.length < LINK_SECRET_MIN_LENGTH ||
      body.link_secret.length > LINK_SECRET_MAX_LENGTH ||
      !validUntil ||
      Number.isNaN(validUntil.getTime())
    ) {
      throw protocol('POST /link/secret');
    }
    return { linkSecret: body.link_secret, previousSecretValidUntil: validUntil };
  }

  /** Appel avec le jeton de la liaison ; un 401 INVALID_TOKEN l'invalide et l'appel est refait une seule fois. */
  private async withLinkToken(credentials: LinkCredentials, init: (token: string) => RequestInit, path: string): Promise<HttpResult> {
    const config = clientConfig();
    let result = await this.call(config, path, init(await this.getLinkAccessToken(credentials)));
    if (result.status === 401 && errorCode(result.body) === 'INVALID_TOKEN') {
      this.invalidateLinkToken(credentials.linkId);
      result = await this.call(config, path, init(await this.getLinkAccessToken(credentials)));
    }
    if (result.status === 401) this.invalidateLinkToken(credentials.linkId);
    return result;
  }

  // --- Transport -----------------------------------------------------------------------------------------

  /**
   * Appel HTTP spécialisé pour les réponses binaires (images JPEG).
   * Distinct de `call` : ne force pas `accept: application/json`, lit le corps en ArrayBuffer si
   * `Content-Type: image/jpeg`, retourne `binary` pour un 200 et n'applique pas la contrainte JSON.
   */
  private async callImage(
    config: ClientConfig,
    path: string,
    init: RequestInit,
  ): Promise<{ status: number; headers: Headers; binary?: Buffer; body?: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${config.apiBase}${path}`, {
        ...init,
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted || (error as { name?: string })?.name === 'AbortError';
      Logger.warn(`Appel GestStock ${path} : ${aborted ? 'délai dépassé' : 'injoignable'}.`);
      throw new GeststockError(aborted ? 'TIMEOUT' : 'NETWORK');
    }
    try {
      if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
        Logger.warn(`Appel GestStock ${path} : redirection refusée (${response.status}).`);
        throw new GeststockError('REDIRECT', { status: response.status });
      }
      if (response.status === 304) {
        return { status: 304, headers: response.headers };
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (/^image\/jpeg\b/i.test(contentType) && response.ok) {
        const arrayBuffer = await response.arrayBuffer();
        return { status: response.status, headers: response.headers, binary: Buffer.from(arrayBuffer) };
      }
      let body: unknown;
      if (/^application\/(?:problem\+)?json\b/i.test(contentType)) {
        try { body = await response.json(); } catch {}
      }
      return { status: response.status, headers: response.headers, body };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Un appel : délai, redirection refusée, corps JSON lu si annoncé. */
  private async call(config: ClientConfig, path: string, init: RequestInit): Promise<HttpResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${config.apiBase}${path}`, {
        ...init,
        headers: { accept: 'application/json', ...(init.headers as Record<string, string>) },
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted || (error as { name?: string })?.name === 'AbortError';
      Logger.warn(`Appel GestStock ${path} : ${aborted ? 'délai dépassé' : 'injoignable'}.`);
      throw new GeststockError(aborted ? 'TIMEOUT' : 'NETWORK');
    }
    try {
      if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
        Logger.warn(`Appel GestStock ${path} : redirection refusée (${response.status}).`);
        throw new GeststockError('REDIRECT', { status: response.status });
      }
      const contentType = response.headers.get('content-type') ?? '';
      let body: unknown;
      if (/^application\/(?:problem\+)?json\b/i.test(contentType)) {
        try {
          body = await response.json();
        } catch {
          if (response.ok) throw protocol(path);
        }
      }
      if (response.ok && (body === undefined || body === null || typeof body !== 'object')) throw protocol(path);
      return { status: response.status, headers: response.headers, body };
    } finally {
      clearTimeout(timer);
    }
  }
}

// --- Configuration ---------------------------------------------------------------------------------------

/** `redirect_uri` de la configuration (validée), enregistrée avec chaque demande (J2, J4). */
export function geststockRedirectUri(): string {
  return clientConfig().redirectUri;
}

/** Configuration du client, validée à chaque appel (première utilisation, comme J1) ; refus nommant la variable. */
function clientConfig(): ClientConfig {
  if (!isIntegrationEnabled()) {
    throw new IntegrationConfigError('Intégration GestStock désactivée (GESTSTOCK_INTEGRATION_ENABLED).');
  }
  const apiOrigin = origin('GESTSTOCK_API_ORIGIN');
  const frontendOrigin = origin('GESTSTOCK_FRONTEND_ORIGIN');
  const redirectUri = secureUrl('GESTSTOCK_REDIRECT_URI').toString();
  const clientId = required('GESTSTOCK_CLIENT_ID');
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(clientId)) {
    throw new IntegrationConfigError('GESTSTOCK_CLIENT_ID est mal formée.');
  }
  const clientSecret = required('GESTSTOCK_CLIENT_SECRET');
  const issuer = process.env.GESTSTOCK_ISSUER?.trim() || GESTSTOCK_DEFAULT_ISSUER;
  return { apiBase: `${apiOrigin}${API_PATH}`, frontendOrigin, clientId, clientSecret, redirectUri, issuer };
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new IntegrationConfigError(`${name} est absente.`);
  return value;
}

/** URL https (http seulement pour localhost hors production), sans identifiants. */
function secureUrl(name: string): URL {
  let url: URL;
  try {
    url = new URL(required(name));
  } catch (error) {
    if (error instanceof IntegrationConfigError) throw error;
    throw new IntegrationConfigError(`${name} n’est pas une URL valide.`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && process.env.NODE_ENV !== 'production';
  if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new IntegrationConfigError(`${name} doit être une URL https (http seulement pour localhost hors production).`);
  }
  return url;
}

function origin(name: string): string {
  const url = secureUrl(name);
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new IntegrationConfigError(`${name} doit être une origine (schéma, hôte et port seulement).`);
  }
  return url.origin;
}

/** HTTP Basic du client (RFC 6749 § 2.3.1 : identifiant et secret encodés, décodés par GestStock). */
function clientHeaders(config: ClientConfig): Record<string, string> {
  const credentials = `${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`;
  return {
    authorization: `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`,
    'content-type': 'application/x-www-form-urlencoded',
  };
}

function formEncode(value: string): string {
  return encodeURIComponent(value);
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

// --- Réponses ------------------------------------------------------------------------------------------------

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function protocol(context: string): GeststockError {
  Logger.warn(`Réponse inattendue de GestStock (${context}).`);
  return new GeststockError('PROTOCOL');
}

function tokenFrom(raw: unknown, context: string): { value: string; expiresIn: number } {
  const body = raw as { access_token?: unknown; token_type?: unknown; expires_in?: unknown } | undefined;
  if (typeof body?.access_token !== 'string' || body.access_token.length === 0 || body.token_type !== 'Bearer' || !positiveInteger(body.expires_in)) {
    throw protocol(context);
  }
  return { value: body.access_token, expiresIn: body.expires_in };
}

function errorCode(body: unknown): string | undefined {
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined;
}

function oauthErrorName(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | undefined)?.error;
  return typeof error === 'string' && /^[a-z_]{1,64}$/.test(error) ? error : undefined;
}

/** 503 émis par GestStock avant tout traitement du code : réessai sûr. */
function retryableUnavailable(body: unknown): boolean {
  return oauthErrorName(body) === 'temporarily_unavailable' || errorCode(body) === 'RATE_LIMIT_UNAVAILABLE';
}

function retryAfter(headers: Headers, now: number): number | undefined {
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

/** Échec d'une route OAuth (`/oauth/par`, `/oauth/token`). */
function oauthFailure(result: HttpResult, context: string, linkId?: string): GeststockError {
  const error = oauthErrorName(result.body);
  const code = errorCode(result.body);
  const details = { status: result.status, ...(code ? { code } : {}) };
  let failure: GeststockError;
  if (result.status === 401 && error === 'invalid_client') failure = new GeststockError('INVALID_CLIENT', details);
  else if (result.status === 400 && error === 'invalid_grant') {
    failure = new GeststockError(code === 'LINK_REVOKED' ? 'LINK_REVOKED' : 'INVALID_GRANT', details);
  } else if (result.status === 429) {
    failure = new GeststockError('RATE_LIMITED', { ...details, retryAfterSeconds: retryAfter(result.headers, Date.now()) });
  } else if (result.status === 503) failure = new GeststockError('UNAVAILABLE', details);
  else if (result.status >= 400 && result.status < 500) failure = new GeststockError('REJECTED', { ...details, ...(error ? { code: code ?? error } : {}) });
  else if (result.status >= 500) failure = new GeststockError('UNAVAILABLE', details);
  else failure = new GeststockError('PROTOCOL', details);
  Logger.warn(`Appel GestStock (${context}) refusé : ${failure.kind} (${result.status}${error ? `, ${error}` : ''}${code ? `, ${code}` : ''})${linkId ? `, liaison ${linkId}` : ''}.`);
  return failure;
}

/** Échec d'une route de liaison (`ApiError`). */
function linkFailure(result: HttpResult, linkId: string, client: GeststockClient): GeststockError {
  const code = errorCode(result.body);
  const details = { status: result.status, ...(code ? { code } : {}) };
  let failure: GeststockError;
  if (code === 'LINK_REVOKED') {
    client.invalidateLinkToken(linkId);
    failure = new GeststockError('LINK_REVOKED', details);
  } else if (result.status === 429) {
    failure = new GeststockError('RATE_LIMITED', { ...details, retryAfterSeconds: retryAfter(result.headers, Date.now()) });
  } else if (result.status >= 500) failure = new GeststockError('UNAVAILABLE', details);
  else failure = new GeststockError(result.status >= 400 ? 'REJECTED' : 'PROTOCOL', details);
  Logger.warn(`Appel GestStock de la liaison ${linkId} refusé : ${failure.kind} (${result.status}${code ? `, ${code}` : ''}).`);
  return failure;
}

/** Liaison renvoyée par GestStock : statut ACTIVE, SUSPENDED ou REVOKED seulement ; motifs bornés, jamais refusés. */
function remoteLink(raw: unknown, context: string): RemoteLink {
  const view = raw as Record<string, unknown> | undefined;
  const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
  const date = (value: unknown): Date | null => {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'string' ? new Date(value) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) throw protocol(context);
    return parsed;
  };
  if (!view || typeof view !== 'object' || !text(view.id) || !text(view.companyCode) || !text(view.currency) || !text(view.externalShopId)) {
    throw protocol(context);
  }
  if (!LINK_STATUSES.includes(view.status as (typeof LINK_STATUSES)[number])) throw protocol(`${context}, statut non pris en charge`);
  if (!Array.isArray(view.scopes) || !view.scopes.every((s) => typeof s === 'string') || !Array.isArray(view.warehouses)) {
    throw protocol(context);
  }
  const warehouses = view.warehouses.map((w): RemoteLinkWarehouse => {
    const warehouse = w as Record<string, unknown>;
    if (!text(warehouse.warehouseId) || !text(warehouse.name) || typeof warehouse.active !== 'boolean') throw protocol(context);
    return {
      warehouseId: warehouse.warehouseId,
      name: warehouse.name,
      active: warehouse.active,
      ...(typeof warehouse.priority === 'number' ? { priority: warehouse.priority } : {}),
    };
  });
  const createdAt = date(view.createdAt);
  if (!createdAt) throw protocol(context);
  return {
    linkId: view.id,
    status: view.status as RemoteLink['status'],
    suspensionReason: reason(view.suspensionReason),
    revocationReason: reason(view.revocationReason),
    companyCode: view.companyCode,
    companyName: companyName(view.companyName),
    currency: view.currency,
    externalShopId: view.externalShopId,
    scopes: [...view.scopes],
    warehouses,
    createdAt,
    lastSyncAt: date(view.lastSyncAt),
    revokedAt: date(view.revokedAt),
  };
}

/**
 * Nom de l'entreprise, seulement affichable : jamais une cause d'échec. Texte seulement (tout autre type → `null`),
 * caractères de contrôle retirés, blancs de bord retirés, borné à {@link COMPANY_NAME_MAX_LENGTH} caractères (coupé
 * par caractère, jamais au milieu d'une paire de substitution) ; vide ensuite → `null`.
 */
function companyName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(CONTROL_CHARACTERS, '').trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, COMPANY_NAME_MAX_LENGTH).join('').trimEnd();
}

/** Montant décimal du contrat (`"6000.00"` : 12 chiffres et 2 décimales au plus) → nombre ; sinon `null`. */
function decimalValue(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[0-9]{1,12}(\.[0-9]{1,2})?$/.test(value)) return null;
  return Number(value);
}

/** Montant envoyé à GestStock, deux décimales (`7000` → `"7000.00"`). */
function decimalText(value: number): string {
  return value.toFixed(2);
}

/**
 * `ChannelPrice` du contrat (réponse de `GET /prices`, de `POST /prices/proposals`, ou valeur d'un événement
 * `CHANNEL_PRICE`) ; `null` si une donnée est absente ou hors format. Exporté pour le consommateur du flux.
 */
export function parseChannelPrice(raw: unknown): ChannelPriceView | null {
  const view = raw as Record<string, unknown> | null | undefined;
  if (!view || typeof view !== 'object') return null;
  const nonNegativeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  const referencePrice = decimalValue(view.referencePrice);
  if (typeof view.productId !== 'string' || !view.productId || referencePrice === null || !nonNegativeInteger(view.referenceVersion)) {
    return null;
  }
  if (typeof view.referenceChangedSinceApproval !== 'boolean') return null;

  let approved: ChannelPriceView['approved'] = null;
  if (view.approved !== null && view.approved !== undefined) {
    const a = view.approved as Record<string, unknown>;
    const price = decimalValue(a.price);
    const approvedAt = typeof a.approvedAt === 'string' ? new Date(a.approvedAt) : null;
    if (
      typeof a !== 'object' || price === null || typeof a.currency !== 'string' || !/^[A-Z]{3}$/.test(a.currency) ||
      !nonNegativeInteger(a.priceVersion) || !approvedAt || Number.isNaN(approvedAt.getTime())
    ) {
      return null;
    }
    approved = { price, currency: a.currency, priceVersion: a.priceVersion, approvedAt };
  }

  let pending: ChannelPriceView['pending'] = null;
  if (view.pending !== null && view.pending !== undefined) {
    const p = view.pending as Record<string, unknown>;
    const price = decimalValue(p.price);
    if (
      typeof p !== 'object' || typeof p.proposalId !== 'string' || !p.proposalId || price === null ||
      !PRICE_PROPOSAL_STATUSES.includes(p.status as PriceProposalStatus) ||
      !(p.rejectionReason === null || p.rejectionReason === undefined || typeof p.rejectionReason === 'string')
    ) {
      return null;
    }
    pending = {
      proposalId: p.proposalId,
      price,
      status: p.status as PriceProposalStatus,
      rejectionReason: typeof p.rejectionReason === 'string' ? p.rejectionReason.slice(0, 500) : null,
    };
  }

  return {
    productId: view.productId,
    referencePrice,
    referenceVersion: view.referenceVersion,
    approved,
    pending,
    referenceChangedSinceApproval: view.referenceChangedSinceApproval,
  };
}

/** `Product` du contrat (recherche) ; `null` si un champ est absent ou hors format. */
function catalogProduct(raw: unknown): CatalogProductView | null {
  const item = raw as Record<string, unknown> | null | undefined;
  if (!item || typeof item !== 'object') return null;
  const referencePrice = decimalValue(item.referencePrice);
  const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
  if (
    typeof item.id !== 'string' || !CANONICAL_UUID.test(item.id) ||
    typeof item.categoryId !== 'string' || !CANONICAL_UUID.test(item.categoryId) ||
    !text(item.sku, 50) || !text(item.name, 200) || !text(item.unit, 32) || referencePrice === null ||
    !(item.description === null || item.description === undefined || text(item.description, 1000)) ||
    typeof item.version !== 'number' || !Number.isInteger(item.version) || item.version < 0
  ) {
    return null;
  }
  return {
    id: item.id.toLowerCase(),
    sku: item.sku,
    name: item.name,
    description: typeof item.description === 'string' ? item.description : null,
    categoryId: item.categoryId.toLowerCase(),
    unit: item.unit,
    referencePrice,
    version: item.version,
  };
}

/** Commande en ligne renvoyée par GestStock, réduite aux champs suivis par JCMB. */
function onlineOrderView(raw: unknown, context: string): OnlineOrderView {
  const body = raw as Record<string, unknown> | undefined;
  if (
    !body || typeof body.orderId !== 'string' || !CANONICAL_UUID.test(body.orderId) ||
    typeof body.externalOrderId !== 'string' || typeof body.status !== 'string' || !/^[A-Z_]{1,32}$/.test(body.status)
  ) {
    throw protocol(context);
  }
  let reservationExpiresAt: Date | null = null;
  if (body.reservation !== undefined && body.reservation !== null) {
    const expiresAt = (body.reservation as { expiresAt?: unknown }).expiresAt;
    reservationExpiresAt = typeof expiresAt === 'string' ? new Date(expiresAt) : null;
    if (!reservationExpiresAt || Number.isNaN(reservationExpiresAt.getTime())) throw protocol(context);
  }
  return {
    orderId: body.orderId,
    externalOrderId: body.externalOrderId,
    status: body.status,
    reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null,
    reservationExpiresAt,
  };
}

/** Motif libre, tel que reçu (valeur inconnue tolérée), borné à la limite du modèle J2 sans jamais échouer. */
function reason(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, REASON_MAX_LENGTH) : null;
}
