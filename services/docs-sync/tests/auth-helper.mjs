import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

export const TEST_ISSUER = 'https://id.quantmail.in/oidc';
export const TEST_JWKS_URI = `${TEST_ISSUER}/jwks`;
export const TEST_DISCOVERY_URL = `${TEST_ISSUER}/.well-known/openid-configuration`;

export function base64url(value) {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').toString('base64url');
}

function makeRsaKey(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { kid, alg: 'RS256', publicKey, privateKey, jwk };
}

function makeEcKey(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' };
  return { kid, alg: 'ES256', publicKey, privateKey, jwk };
}

export function createTestAuth({ audience = 'quant-test', issuer = TEST_ISSUER, clock = () => Date.now() } = {}) {
  let rsa = makeRsaKey('rsa-test-1');
  const ec = makeEcKey('ec-test-1');
  let rotated = null;
  let jwksFetches = 0;
  const discovery = {
    issuer,
    jwks_uri: TEST_JWKS_URI,
    id_token_signing_alg_values_supported: ['RS256', 'ES256'],
  };

  const fetchImpl = async (url) => {
    if (String(url) === TEST_DISCOVERY_URL) {
      return new Response(JSON.stringify(discovery), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url) === TEST_JWKS_URI) {
      jwksFetches += 1;
      const keys = [rsa.jwk, ec.jwk];
      if (rotated) keys.push(rotated.jwk);
      return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };

  function payloadFor(actor = {}, overrides = {}) {
    const nowSec = Math.floor(clock() / 1000);
    const userId = actor.userId ?? 'user-1';
    const tenantId = actor.tenantId ?? 'tenant-1';
    const payload = {
      iss: issuer,
      aud: audience,
      sub: userId,
      email: actor.email ?? `${userId}@${tenantId}.example`,
      tenant_id: actor.tenantId,
      groups: actor.groups ?? [],
      scope: Array.isArray(actor.scopes) ? actor.scopes.join(' ') : (actor.scopes ?? ''),
      iat: nowSec,
      nbf: nowSec - 5,
      exp: nowSec + 300,
      jti: randomUUID(),
      ...overrides,
    };
    if (actor.tenantId === undefined && overrides.tenant_id === undefined) delete payload.tenant_id;
    return payload;
  }

  function signJwt(header, payload, key) {
    const headerPart = base64url(header);
    const payloadPart = base64url(payload);
    const input = `${headerPart}.${payloadPart}`;
    const options = key.alg === 'ES256' ? { key: key.privateKey, dsaEncoding: 'ieee-p1363' } : key.privateKey;
    const signature = sign('sha256', Buffer.from(input, 'utf8'), options).toString('base64url');
    return `${input}.${signature}`;
  }

  function signToken(actor = {}, overrides = {}) {
    return signJwt({ alg: 'RS256', typ: 'JWT', kid: rsa.kid }, payloadFor(actor, overrides), rsa);
  }

  function signEsToken(actor = {}, overrides = {}) {
    return signJwt({ alg: 'ES256', typ: 'JWT', kid: ec.kid }, payloadFor(actor, overrides), ec);
  }

  function rotateKey(kid = 'rsa-test-2') {
    rotated = makeRsaKey(kid);
    return rotated;
  }

  function signWithRotated(actor = {}, overrides = {}) {
    if (!rotated) rotateKey();
    return signJwt({ alg: 'RS256', typ: 'JWT', kid: rotated.kid }, payloadFor(actor, overrides), rotated);
  }

  return {
    audience,
    issuer,
    discovery,
    fetchImpl,
    signToken,
    signEsToken,
    signWithRotated,
    rotateKey,
    getJwksFetches: () => jwksFetches,
    publicKeyPem: () => rsa.publicKey.export({ type: 'spki', format: 'pem' }),
    authOptions: { issuer, audience, fetchImpl, clock, jwksRefreshCooldownMs: 0 },
    actorHeaders(actor, overrides = {}) {
      if (!actor) return {};
      return { authorization: `Bearer ${signToken(actor, overrides)}` };
    },
  };
}
