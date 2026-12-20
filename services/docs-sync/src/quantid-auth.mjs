/**
 * QuantID OIDC JWT verification (zero-dependency, node:crypto).
 *
 * Discovers the QuantID issuer metadata + JWKS, caches signing keys with TTL,
 * refreshes once on unknown `kid` (key rotation), and fails closed on any
 * malformed/forged/expired/wrong-issuer/wrong-audience token.
 *
 * Environment:
 *   QUANTID_ISSUER            default https://id.quantmail.in/oidc
 *   QUANTID_CLIENT_ID         REQUIRED accepted audience(s), comma-separated
 *   QUANTID_ALLOWED_ALGS      optional comma-separated allowlist (intersected with discovery)
 *   QUANTID_CLOCK_TOLERANCE_SEC default 30
 *   QUANTID_COOKIE_NAME       optional cookie fallback (only if the app sets one)
 *   QUANTID_JWKS_URI          optional override (normally taken from discovery)
 */

import { createPublicKey, verify as verifySignature } from 'node:crypto';

export const DEFAULT_QUANTID_ISSUER = 'https://id.quantmail.in/oidc';

const ALGORITHM_SPECS = Object.freeze({
  RS256: Object.freeze({ kty: 'RSA', hash: 'sha256' }),
  ES256: Object.freeze({ kty: 'EC', crv: 'P-256', hash: 'sha256', dsaEncoding: 'ieee-p1363' }),
});

const DEFAULT_ALLOWED_ALGORITHMS = Object.freeze(['ES256', 'RS256']);

export class AuthError extends Error {
  constructor(code = 'unauthorized') {
    super('unauthorized');
    this.name = 'AuthError';
    this.code = code;
    this.status = 401;
  }
}

function normalizeIssuer(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

function normalizeList(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function decodeBase64Url(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new AuthError('malformed_token');
  }
  try {
    return Buffer.from(segment, 'base64url');
  } catch {
    throw new AuthError('malformed_token');
  }
}

function parseJsonSegment(segment) {
  const buf = decodeBase64Url(segment);
  let value;
  try {
    value = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new AuthError('malformed_token');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AuthError('malformed_token');
  }
  return value;
}

export function extractBearerToken(request, { cookieName } = {}) {
  const headers = request?.headers || {};
  const rawAuth = headers.authorization;
  if (rawAuth !== undefined) {
    const value = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (typeof value !== 'string') throw new AuthError('malformed_authorization');
    const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
    if (!match) throw new AuthError('malformed_authorization');
    return match[1];
  }
  if (cookieName && typeof headers.cookie === 'string') {
    for (const part of headers.cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      if (part.slice(0, idx).trim() !== cookieName) continue;
      const raw = part.slice(idx + 1).trim();
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        throw new AuthError('malformed_cookie');
      }
    }
  }
  return null;
}

function deriveActor(claims) {
  const userId = typeof claims.sub === 'string' ? claims.sub.trim() : '';
  if (!userId) throw new AuthError('missing_subject');
  const email = typeof claims.email === 'string' ? claims.email.trim() : '';
  let tenantId = '';
  if (typeof claims.tenant_id === 'string' && claims.tenant_id.trim()) {
    tenantId = claims.tenant_id.trim();
  } else if (typeof claims.org_id === 'string' && claims.org_id.trim()) {
    tenantId = claims.org_id.trim();
  } else if (email && claims.email_verified !== false) {
    const at = email.lastIndexOf('@');
    if (at > 0 && at < email.length - 1) tenantId = email.slice(at + 1).toLowerCase();
  }
  if (!tenantId) tenantId = `user:${userId}`;
  const groups = normalizeList(claims.groups).flatMap((g) => g.split(',').map((x) => x.trim()).filter(Boolean));
  const scopes = [...new Set([...normalizeList(claims.scope), ...normalizeList(claims.scopes)])];
  return { tenantId, userId, email, groups, scopes };
}

export class QuantIdAuthenticator {
  constructor(options = {}) {
    const env = options.env || {};
    this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    this.issuer = normalizeIssuer(options.issuer ?? env.QUANTID_ISSUER ?? DEFAULT_QUANTID_ISSUER);
    this.audiences = normalizeList(
      options.audiences ?? options.audience ?? options.clientId ?? env.QUANTID_CLIENT_ID ?? env.QUANTID_AUDIENCE,
    );
    this.discoveryUrl = options.discoveryUrl
      ?? (this.issuer ? `${this.issuer}/.well-known/openid-configuration` : '');
    this.jwksUriOverride = typeof options.jwksUri === 'string'
      ? options.jwksUri
      : (typeof env.QUANTID_JWKS_URI === 'string' ? env.QUANTID_JWKS_URI : '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.staticJwks = options.jwks ?? null;
    this.staticDiscovery = options.discovery ?? null;
    const toleranceRaw = options.clockToleranceSec ?? env.QUANTID_CLOCK_TOLERANCE_SEC ?? 30;
    const tolerance = Number(toleranceRaw);
    this.clockToleranceSec = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 30;
    const requestedAlgorithms = normalizeList(
      options.allowedAlgorithms ?? env.QUANTID_ALLOWED_ALGS ?? DEFAULT_ALLOWED_ALGORITHMS,
    );
    this.requestedAlgorithms = requestedAlgorithms.length > 0
      ? requestedAlgorithms
      : [...DEFAULT_ALLOWED_ALGORITHMS];
    this.cookieName = typeof options.cookieName === 'string'
      ? options.cookieName
      : (typeof env.QUANTID_COOKIE_NAME === 'string' ? env.QUANTID_COOKIE_NAME : '');
    const ttlRaw = Number(options.jwksCacheTtlMs ?? 300_000);
    this.jwksCacheTtlMs = Number.isFinite(ttlRaw) && ttlRaw >= 0 ? ttlRaw : 300_000;
    const cooldownRaw = Number(options.jwksRefreshCooldownMs ?? 1_000);
    this.jwksRefreshCooldownMs = Number.isFinite(cooldownRaw) && cooldownRaw >= 0 ? cooldownRaw : 1_000;
    const timeoutRaw = Number(options.requestTimeoutMs ?? 5_000);
    this.requestTimeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 5_000;

    this.discoveryDoc = null;
    this.effectiveAlgorithms = null;
    this._discoveryPromise = null;
    this._jwks = null;
    this._staticJwksNorm = null;
    this._jwksFetchedAt = 0;
    this._jwksLastAttemptAt = 0;
    this._jwksPromise = null;
  }

  async _httpJson(url) {
    if (typeof this.fetchImpl !== 'function' || typeof url !== 'string' || !url) {
      throw new AuthError('auth_unavailable');
    }
    let response;
    try {
      response = await this.fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch {
      throw new AuthError('auth_unavailable');
    }
    if (!response || !response.ok) throw new AuthError('auth_unavailable');
    try {
      return await response.json();
    } catch {
      throw new AuthError('auth_unavailable');
    }
  }

  async getDiscovery() {
    if (this.discoveryDoc) return this.discoveryDoc;
    if (!this._discoveryPromise) {
      this._discoveryPromise = (async () => {
        const doc = this.staticDiscovery ?? await this._httpJson(this.discoveryUrl);
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new AuthError('auth_unavailable');
        const issuer = normalizeIssuer(doc.issuer);
        if (!issuer || issuer !== this.issuer) throw new AuthError('issuer_mismatch');
        const jwksUri = typeof doc.jwks_uri === 'string' && doc.jwks_uri.trim()
          ? doc.jwks_uri.trim()
          : this.jwksUriOverride;
        if (!jwksUri && !this.staticJwks) throw new AuthError('auth_unavailable');
        const discoveryAlgs = Array.isArray(doc.id_token_signing_alg_values_supported)
          ? doc.id_token_signing_alg_values_supported.filter(
            (alg) => typeof alg === 'string' && Object.hasOwn(ALGORITHM_SPECS, alg),
          )
          : null;
        const algorithms = this.requestedAlgorithms.filter(
          (alg) => Object.hasOwn(ALGORITHM_SPECS, alg) && (!discoveryAlgs || discoveryAlgs.includes(alg)),
        );
        if (algorithms.length === 0) throw new AuthError('no_supported_algorithm');
        this.discoveryDoc = { issuer, jwksUri: jwksUri || null, algorithms };
        this.effectiveAlgorithms = new Set(algorithms);
        return this.discoveryDoc;
      })().catch((error) => {
        this._discoveryPromise = null;
        throw error instanceof AuthError ? error : new AuthError('auth_unavailable');
      });
    }
    return this._discoveryPromise;
  }

  _normalizeJwks(doc) {
    if (!doc || !Array.isArray(doc.keys)) throw new AuthError('auth_unavailable');
    const byKid = new Map();
    for (const jwk of doc.keys) {
      if (!jwk || typeof jwk !== 'object') continue;
      if (jwk.use && jwk.use !== 'sig') continue;
      if (Array.isArray(jwk.key_ops) && !jwk.key_ops.includes('verify')) continue;
      if (typeof jwk.kid !== 'string' || !jwk.kid.trim()) continue;
      if (typeof jwk.alg === 'string' && !Object.hasOwn(ALGORITHM_SPECS, jwk.alg)) continue;
      byKid.set(jwk.kid, jwk);
    }
    if (byKid.size === 0) throw new AuthError('auth_unavailable');
    return byKid;
  }

  async getJwks(force = false) {
    const discovery = await this.getDiscovery();
    if (this.staticJwks) {
      if (!this._staticJwksNorm) this._staticJwksNorm = this._normalizeJwks(this.staticJwks);
      return this._staticJwksNorm;
    }
    const now = this.clock();
    if (!force && this._jwks && now - this._jwksFetchedAt < this.jwksCacheTtlMs) return this._jwks;
    if (force && this._jwks && now - this._jwksLastAttemptAt < this.jwksRefreshCooldownMs) return this._jwks;
    if (this._jwksPromise) return this._jwksPromise;
    this._jwksLastAttemptAt = now;
    const promise = (async () => {
      if (!discovery.jwksUri) throw new AuthError('auth_unavailable');
      const doc = await this._httpJson(discovery.jwksUri);
      const normalized = this._normalizeJwks(doc);
      this._jwks = normalized;
      this._jwksFetchedAt = this.clock();
      return normalized;
    })();
    this._jwksPromise = promise;
    try {
      return await promise;
    } finally {
      if (this._jwksPromise === promise) this._jwksPromise = null;
    }
  }

  _validateClaims(claims) {
    const now = Math.floor(this.clock() / 1000);
    const tolerance = this.clockToleranceSec;
    if (normalizeIssuer(claims.iss) !== this.issuer) throw new AuthError('wrong_issuer');
    const aud = Array.isArray(claims.aud)
      ? claims.aud.filter((item) => typeof item === 'string')
      : (typeof claims.aud === 'string' ? [claims.aud] : []);
    if (!aud.some((item) => this.audiences.includes(item))) throw new AuthError('wrong_audience');
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw new AuthError('missing_exp');
    if (now > claims.exp + tolerance) throw new AuthError('token_expired');
    if (claims.nbf !== undefined) {
      if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf)) throw new AuthError('invalid_nbf');
      if (now + tolerance < claims.nbf) throw new AuthError('token_not_yet_valid');
    }
    if (claims.iat !== undefined) {
      if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) throw new AuthError('invalid_iat');
      if (claims.iat > now + tolerance) throw new AuthError('token_issued_in_future');
    }
    if (typeof claims.sub !== 'string' || !claims.sub.trim()) throw new AuthError('missing_subject');
  }

  async verify(token) {
    if (typeof token !== 'string' || !token) throw new AuthError('missing_token');
    if (this.audiences.length === 0) throw new AuthError('audience_not_configured');
    const parts = token.split('.');
    if (parts.length !== 3) throw new AuthError('malformed_token');
    const [headerSeg, payloadSeg, signatureSeg] = parts;
    const header = parseJsonSegment(headerSeg);
    await this.getDiscovery();
    if (typeof header.alg !== 'string' || header.alg.toLowerCase() === 'none' || !this.effectiveAlgorithms.has(header.alg)) {
      throw new AuthError('unsupported_algorithm');
    }
    if (header.crit !== undefined) throw new AuthError('unsupported_critical_header');
    if (header.jwk !== undefined || header.jku !== undefined || header.x5u !== undefined || header.x5c !== undefined) {
      throw new AuthError('untrusted_key_header');
    }
    if (typeof header.kid !== 'string' || !header.kid.trim()) throw new AuthError('missing_kid');
    const kid = header.kid
    const signature = decodeBase64Url(signatureSeg);
    let keys = await this.getJwks(false);
    let jwk = keys.get(kid);
    if (!jwk) {
      const now = this.clock();
      if (now - this._jwksLastAttemptAt >= this.jwksRefreshCooldownMs) {
        keys = await this.getJwks(true);
        jwk = keys.get(kid);
      }
    }
    if (!jwk) throw new AuthError('unknown_key');
    const spec = ALGORITHM_SPECS[header.alg];
    if (jwk.kty !== spec.kty) throw new AuthError('key_mismatch');
    if (spec.crv && jwk.crv !== spec.crv) throw new AuthError('key_mismatch');
    if (typeof jwk.alg === 'string' && jwk.alg !== header.alg) throw new AuthError('key_mismatch');
    let publicKey;
    try {
      publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    } catch {
      throw new AuthError('invalid_key');
    }
    const signingInput = Buffer.from(`${headerSeg}.${payloadSeg}`, 'utf8');
    let verified = false;
    try {
      verified = spec.dsaEncoding
        ? verifySignature(spec.hash, signingInput, { key: publicKey, dsaEncoding: spec.dsaEncoding }, signature)
        : verifySignature(spec.hash, signingInput, publicKey, signature);
    } catch {
      verified = false;
    }
    if (!verified) throw new AuthError('bad_signature');
    const claims = parseJsonSegment(payloadSeg);
    this._validateClaims(claims);
    return deriveActor(claims);
  }

  async authenticate(request) {
    const token = extractBearerToken(request, { cookieName: this.cookieName });
    if (!token) throw new AuthError('missing_token');
    return this.verify(token);
  }
}

export function createQuantIdAuth(env = process.env, options = {}) {
  return new QuantIdAuthenticator({ ...options, env });
}

export function isAuthError(error) {
  return error instanceof AuthError || error?.status === 401;
}
