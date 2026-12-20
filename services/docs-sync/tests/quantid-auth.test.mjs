import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import { createDocsApp } from '../src/server.mjs';
import { base64url, createTestAuth } from './auth-helper.mjs';

const ALICE = { tenantId: 'org_acme', userId: 'alice', scopes: ['docs.read', 'docs.write', 'docs.comment'] };
const ZENITH = { tenantId: 'org_zenith', userId: 'alice', scopes: ['docs.read', 'docs.write'] };

async function startApp() {
  const testAuth = createTestAuth({ audience: 'quant-docs' });
  const app = createDocsApp({ dbPath: ':memory:', auth: testAuth.authOptions });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  return { app, baseUrl, testAuth, cleanup: () => app.close() };
}

function rawToken(header, payload, signature = 'sig') {
  return `${base64url(header)}.${base64url(payload)}.${signature}`;
}

function claimsFor(actor, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://id.quantmail.in/oidc',
    aud: 'quant-docs',
    sub: actor.userId,
    email: `${actor.userId}@${actor.tenantId}.example`,
    tenant_id: actor.tenantId,
    scope: (actor.scopes ?? []).join(' '),
    iat: now,
    nbf: now - 5,
    exp: now + 300,
    ...overrides,
  };
}

const PROTECTED_ROUTES = [
  ['GET', '/v1/engines'],
  ['GET', '/v1/docs'],
  ['POST', '/v1/docs'],
  ['GET', '/v1/docs/doc-1'],
  ['GET', '/v1/docs/doc-1/updates'],
  ['POST', '/v1/docs/doc-1/updates'],
  ['POST', '/v1/docs/doc-1/compact'],
  ['GET', '/v1/docs/doc-1/snapshots'],
  ['POST', '/v1/docs/doc-1/restore'],
  ['GET', '/v1/docs/doc-1/acl'],
  ['POST', '/v1/docs/doc-1/acl'],
  ['DELETE', '/v1/docs/doc-1/acl/user/bob'],
  ['GET', '/v1/docs/doc-1/comments'],
  ['POST', '/v1/docs/doc-1/comments'],
  ['POST', '/v1/docs/doc-1/comments/c-1/replies'],
  ['POST', '/v1/docs/doc-1/comments/c-1/resolve'],
  ['GET', '/mcp/tools'],
  ['POST', '/mcp'],
];

test('every protected docs/mcp route returns exact 401 JSON for missing, garbage, spoofed-header and forged tokens', async () => {
  const { baseUrl, cleanup } = await startApp();
  try {
    const algNone = rawToken({ alg: 'none', typ: 'JWT', kid: 'rsa-test-1' }, claimsFor(ALICE), '');
    const scenarios = [
      ['missing token', {}],
      ['garbage bearer', { authorization: 'Bearer garbage' }],
      ['junk signature', { authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.invalid' }],
      ['spoofed x-quant headers', {
        'x-quant-tenant': 'org_acme',
        'x-quant-user': 'admin',
        'x-quant-groups': 'admin',
        'x-quant-scopes': 'docs.read docs.write docs.comment',
      }],
      ['alg none', { authorization: `Bearer ${algNone}` }],
      ['wrong scheme', { authorization: 'Basic YWRtaW46YWRtaW4=' }],
      ['unknown kid', { authorization: `Bearer ${rawToken({ alg: 'RS256', typ: 'JWT', kid: 'nope' }, claimsFor(ALICE))}` }],
    ];
    for (const [method, path] of PROTECTED_ROUTES) {
      for (const [label, headers] of scenarios) {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: method === 'GET' || method === 'DELETE' ? undefined : '{}',
        });
        assert.equal(res.status, 401, `${method} ${path} [${label}] expected 401, got ${res.status}`);
        assert.equal(await res.text(), '{"error":"unauthorized"}', `${method} ${path} [${label}] body`);
      }
    }
  } finally {
    await cleanup();
  }
});

test('invalid signatures, claims and algorithm-confusion tokens fail closed', async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const now = Math.floor(Date.now() / 1000);
    const valid = testAuth.signToken(ALICE);
    const [h, , s] = valid.split('.');
    const tampered = `${h}.${base64url({ ...claimsFor(ALICE), tenant_id: 'org_zenith', sub: 'mallory' })}.${s}`;
    const cases = [
      ['expired', testAuth.signToken(ALICE, { exp: now - 120 })],
      ['future nbf', testAuth.signToken(ALICE, { nbf: now + 600 })],
      ['wrong audience', testAuth.signToken(ALICE, { aud: 'quant-drive' })],
      ['wrong issuer', testAuth.signToken(ALICE, { iss: 'https://evil.example/oidc' })],
      ['missing sub', testAuth.signToken(ALICE, { sub: '' })],
      ['tampered payload', tampered],
      ['alg none', rawToken({ alg: 'none', typ: 'JWT', kid: 'rsa-test-1' }, claimsFor(ALICE), '')],
    ];
    for (const [label, bearer] of cases) {
      const res = await fetch(`${baseUrl}/v1/docs`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(res.status, 401, `${label} must be 401`);
      assert.equal(await res.text(), '{"error":"unauthorized"}');
    }
  } finally {
    await cleanup();
  }
});

test('valid RS256 and ES256 tokens authenticate and spoofed headers are ignored', async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const aliceToken = testAuth.signToken(ALICE);
    const created = await fetch(`${baseUrl}/v1/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ format: 'doc', title: 'Alice private doc' }),
    });
    assert.equal(created.status, 201);
    const aliceDoc = (await created.json()).document;

    const zenithToken = testAuth.signEsToken(ZENITH);
    const list = await fetch(`${baseUrl}/v1/docs`, {
      headers: {
        authorization: `Bearer ${zenithToken}`,
        'x-quant-tenant': 'org_acme',
        'x-quant-user': 'alice',
      },
    });
    assert.equal(list.status, 200);
    const docs = (await list.json()).documents;
    assert.equal(docs.length, 0, 'ES256 token for org_zenith must not see org_acme docs despite spoofed headers');

    const aliceList = await fetch(`${baseUrl}/v1/docs`, { headers: { authorization: `Bearer ${aliceToken}` } });
    assert.equal(aliceList.status, 200);
    assert.equal((await aliceList.json()).documents[0].id, aliceDoc.id);

    const engines = await fetch(`${baseUrl}/v1/engines`, { headers: { authorization: `Bearer ${aliceToken}` } });
    assert.equal(engines.status, 200);
  } finally {
    await cleanup();
  }
});

test('JWKS discovery is cached and key rotation refreshes keys on unknown kid', async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const first = await fetch(`${baseUrl}/v1/docs`, { headers: { authorization: `Bearer ${testAuth.signToken(ALICE)}` } });
    assert.equal(first.status, 200);
    const fetches = testAuth.getJwksFetches();
    const second = await fetch(`${baseUrl}/v1/docs`, { headers: { authorization: `Bearer ${testAuth.signToken(ALICE)}` } });
    assert.equal(second.status, 200);
    assert.equal(testAuth.getJwksFetches(), fetches);
    testAuth.rotateKey('rsa-test-2');
    const rotated = await fetch(`${baseUrl}/v1/docs`, { headers: { authorization: `Bearer ${testAuth.signWithRotated(ALICE)}` } });
    assert.equal(rotated.status, 200);
    assert.ok(testAuth.getJwksFetches() > fetches);
  } finally {
    await cleanup();
  }
});

test('health, readiness and static studio preview stay public', async () => {
  const { baseUrl, cleanup } = await startApp();
  try {
    assert.equal((await fetch(`${baseUrl}/healthz`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/readyz`)).status, 200);
    const html = await fetch(`${baseUrl}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /QuantDocs/);
    assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/app.mjs`)).status, 200);
  } finally {
    await cleanup();
  }
});
