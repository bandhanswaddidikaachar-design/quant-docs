import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDocsApp } from '../src/server.mjs';
import { auditQuantDocs } from '../../../scripts/license-firewall.mjs';
import { getGraduationMatrix } from '../src/engines.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

async function startTestApp(options = {}) {
  const app = createDocsApp(options);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function req(method, urlPath, actor, body) {
    const headers = { 'content-type': 'application/json' };
    if (actor?.tenantId) headers['x-quant-tenant'] = actor.tenantId;
    if (actor?.userId) headers['x-quant-user'] = actor.userId;
    if (actor?.groups?.length) headers['x-quant-groups'] = actor.groups.join(',');
    if (actor?.scopes?.length) headers['x-quant-scopes'] = actor.scopes.join(' ');

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  return { app, baseUrl, req };
}

test('1. WAL restart persistence across all 5 formats (doc, sheet, slide, note, board)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-docs-wal-'));
  const dbPath = path.join(tmpDir, 'docs-sync.db');
  const alice = { tenantId: 'org_acme', userId: 'alice', scopes: ['docs.read', 'docs.write', 'docs.comment'] };

  const createdIds = {};
  {
    const { app, req } = await startTestApp({ dbPath });
    try {
      for (const format of ['doc', 'sheet', 'slide', 'note', 'board']) {
        const res = await req('POST', '/v1/docs', alice, {
          format,
          title: `Persist ${format}`,
        });
        assert.equal(res.status, 201);
        assert.equal(res.json.document.format, format);
        createdIds[format] = res.json.document.id;
      }

      const updDoc = await req('POST', `/v1/docs/${createdIds.doc}/updates`, alice, {
        expectedSeq: 0,
        op: { kind: 'doc_block_upsert', block: { id: 'b-persisted', type: 'paragraph', text: 'Survives WAL restart' } },
      });
      assert.equal(updDoc.status, 200);
      assert.equal(updDoc.json.seq, 1);

      const updSheet = await req('POST', `/v1/docs/${createdIds.sheet}/updates`, alice, {
        expectedSeq: 0,
        op: { kind: 'sheet_cell_set', ref: 'D4', value: '999' },
      });
      assert.equal(updSheet.status, 200);

      const aclRes = await req('POST', `/v1/docs/${createdIds.doc}/acl`, alice, {
        principalType: 'user',
        principalId: 'bob',
        role: 'editor',
      });
      assert.equal(aclRes.status, 200);

      const cmtRes = await req('POST', `/v1/docs/${createdIds.doc}/comments`, alice, {
        body: 'Persisted comment across restart',
        anchor: { blockId: 'b-persisted' },
      });
      assert.equal(cmtRes.status, 201);

      // Append-only trigger check: direct SQLite UPDATE on crdt_updates must abort
      assert.throws(() => {
        app.db.exec("UPDATE crdt_updates SET op_type = 'tampered'");
      }, /append-only/i);
    } finally {
      await app.close();
    }
  }

  // Reopen fresh instance from the same SQLite WAL path
  {
    const { app, req } = await startTestApp({ dbPath });
    try {
      const list = await req('GET', '/v1/docs', alice);
      assert.equal(list.status, 200);
      assert.equal(list.json.documents.length, 5);

      const docRes = await req('GET', `/v1/docs/${createdIds.doc}`, alice);
      assert.equal(docRes.status, 200);
      assert.equal(docRes.json.document.currentSeq, 1);
      assert.ok(docRes.json.document.state.blocks.some((b) => b.id === 'b-persisted' && b.text === 'Survives WAL restart'));

      const sheetRes = await req('GET', `/v1/docs/${createdIds.sheet}`, alice);
      assert.equal(sheetRes.json.document.state.cells.D4.v, '999');

      const comments = await req('GET', `/v1/docs/${createdIds.doc}/comments`, alice);
      assert.equal(comments.json.threads.length, 1);
      assert.equal(comments.json.threads[0].messages[0].body, 'Persisted comment across restart');

      const bob = { tenantId: 'org_acme', userId: 'bob' };
      const bobRead = await req('GET', `/v1/docs/${createdIds.doc}`, bob);
      assert.equal(bobRead.status, 200);
      assert.equal(bobRead.json.document.role, 'editor');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('2. Optimistic concurrency conflict, concurrent CRDT merge, snapshot compaction & point-in-time rollback', async () => {
  const { app, req } = await startTestApp({ dbPath: ':memory:' });
  const alice = { tenantId: 'org_acme', userId: 'alice' };
  const bob = { tenantId: 'org_acme', userId: 'bob' };

  try {
    const created = await req('POST', '/v1/docs', alice, { format: 'sheet', title: 'Concurrent Sheet' });
    const docId = created.json.document.id;
    await req('POST', `/v1/docs/${docId}/acl`, alice, { principalType: 'user', principalId: 'bob', role: 'editor' });

    // 2a. Strict optimistic concurrency check rejects stale expectedSeq with 409
    const r1 = await req('POST', `/v1/docs/${docId}/updates`, alice, {
      expectedSeq: 0,
      mergeMode: 'strict',
      clientId: 'client-a',
      op: { kind: 'sheet_cell_set', ref: 'A4', value: 'Alpha' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.seq, 1);

    const staleStrict = await req('POST', `/v1/docs/${docId}/updates`, bob, {
      expectedSeq: 0,
      mergeMode: 'strict',
      clientId: 'client-b',
      op: { kind: 'sheet_cell_set', ref: 'B4', value: 'Stale' },
    });
    assert.equal(staleStrict.status, 409);
    assert.equal(staleStrict.json.error, 'version_conflict');
    assert.equal(staleStrict.json.details.currentSeq, 1);

    // 2b. Concurrent CRDT merge with vector clock preserves both clients' edits
    const [mergeA, mergeB] = await Promise.all([
      req('POST', `/v1/docs/${docId}/updates`, alice, {
        expectedSeq: 1,
        mergeMode: 'crdt',
        clientId: 'client-a',
        clientLamportRev: 2,
        clientVectorClock: { 'client-a': 2 },
        op: { kind: 'sheet_cell_set', ref: 'C4', value: '250' },
      }),
      req('POST', `/v1/docs/${docId}/updates`, bob, {
        expectedSeq: 1,
        mergeMode: 'crdt',
        clientId: 'client-b',
        clientLamportRev: 2,
        clientVectorClock: { 'client-b': 1 },
        op: { kind: 'sheet_cell_set', ref: 'D4', value: '750' },
      }),
    ]);
    assert.equal(mergeA.status, 200);
    assert.equal(mergeB.status, 200);

    const afterConcurrent = await req('GET', `/v1/docs/${docId}`, alice);
    assert.equal(afterConcurrent.json.document.currentSeq, 3);
    assert.equal(afterConcurrent.json.document.state.cells.C4.v, '250');
    assert.equal(afterConcurrent.json.document.state.cells.D4.v, '750');
    assert.ok(afterConcurrent.json.document.vectorClock['client-a'] >= 2);
    assert.ok(afterConcurrent.json.document.vectorClock['client-b'] >= 1);

    // 2c. Snapshot compaction writes verified SHA-256 snapshot and prunes delta rows
    const compact1 = await req('POST', `/v1/docs/${docId}/compact`, alice, { label: 'milestone-v1' });
    assert.equal(compact1.status, 201);
    assert.equal(compact1.json.snapshot.upToSeq, 3);
    assert.equal(compact1.json.snapshot.prunedDeltas, 3);
    assert.equal(compact1.json.snapshot.remainingDeltas, 0);
    assert.match(compact1.json.snapshot.stateSha256, /^[a-f0-9]{64}$/);
    const milestoneSnapId = compact1.json.snapshot.snapshotId;

    // 2d. Apply a destructive/undesired edit, then roll back to milestone-v1
    const badEdit = await req('POST', `/v1/docs/${docId}/updates`, bob, {
      mergeMode: 'crdt',
      clientId: 'client-b',
      op: { kind: 'sheet_cell_set', ref: 'C4', value: 'CORRUPTED' },
    });
    assert.equal(badEdit.status, 200);
    assert.equal(badEdit.json.state.cells.C4.v, 'CORRUPTED');

    const restored = await req('POST', `/v1/docs/${docId}/restore`, alice, {
      snapshotId: milestoneSnapId,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.restoredFromSnapshotId, milestoneSnapId);
    assert.equal(restored.json.state.cells.C4.v, '250');
    assert.equal(restored.json.state.cells.D4.v, '750');
    assert.ok(restored.json.seq > 4);
  } finally {
    await app.close();
  }
});

test('3. Strict tenant isolation, per-document ACL enforcement & ADR-025 /mcp scoped tool contract', async () => {
  const { app, req } = await startTestApp({ dbPath: ':memory:' });
  const acmeAlice = { tenantId: 'org_acme', userId: 'alice', scopes: ['docs.read', 'docs.write', 'docs.comment'] };
  const acmeViewer = { tenantId: 'org_acme', userId: 'veronica', scopes: ['docs.read', 'docs.write', 'docs.comment'] };
  const acmeCommenter = { tenantId: 'org_acme', userId: 'carol', scopes: ['docs.read', 'docs.comment', 'docs.write'] };
  const acmeEditor = { tenantId: 'org_acme', userId: 'bob', scopes: ['docs.read', 'docs.write'] };
  const acmeStranger = { tenantId: 'org_acme', userId: 'mallory', scopes: ['docs.read', 'docs.write'] };
  const zenithUser = { tenantId: 'org_zenith', userId: 'alice', scopes: ['docs.read', 'docs.write', 'docs.comment'] };

  try {
    const created = await req('POST', '/v1/docs', acmeAlice, { format: 'board', title: 'Secret Architecture Board' });
    const docId = created.json.document.id;

    await req('POST', `/v1/docs/${docId}/acl`, acmeAlice, { principalType: 'user', principalId: 'veronica', role: 'viewer' });
    await req('POST', `/v1/docs/${docId}/acl`, acmeAlice, { principalType: 'user', principalId: 'carol', role: 'commenter' });
    await req('POST', `/v1/docs/${docId}/acl`, acmeAlice, { principalType: 'user', principalId: 'bob', role: 'editor' });

    // Cross-tenant isolation (even with same userId "alice" in org_zenith)
    const zenithList = await req('GET', '/v1/docs', zenithUser);
    assert.equal(zenithList.status, 200);
    assert.equal(zenithList.json.documents.length, 0);

    for (const [method, pathUrl, body] of [
      ['GET', `/v1/docs/${docId}`, undefined],
      ['POST', `/v1/docs/${docId}/updates`, { op: { kind: 'doc_title_set', title: 'Hijacked' } }],
      ['POST', `/v1/docs/${docId}/comments`, { body: 'Cross-tenant leak' }],
      ['POST', `/v1/docs/${docId}/compact`, {}],
      ['POST', `/v1/docs/${docId}/acl`, { principalType: 'user', principalId: 'eve', role: 'owner' }],
    ]) {
      const denied = await req(method, pathUrl, zenithUser, body);
      assert.equal(denied.status, 403);
      assert.equal(denied.json.error, 'tenant_isolation_denied');
    }

    // Same-tenant ungranted stranger denied
    const strangerRead = await req('GET', `/v1/docs/${docId}`, acmeStranger);
    assert.equal(strangerRead.status, 403);
    assert.equal(strangerRead.json.error, 'acl_forbidden');

    // Viewer: read OK, comment & write DENIED
    assert.equal((await req('GET', `/v1/docs/${docId}`, acmeViewer)).status, 200);
    assert.equal((await req('POST', `/v1/docs/${docId}/comments`, acmeViewer, { body: 'No' })).status, 403);
    assert.equal((await req('POST', `/v1/docs/${docId}/updates`, acmeViewer, { op: { kind: 'doc_title_set', title: 'No' } })).status, 403);

    // Commenter: comment OK, write & compact DENIED
    const cmt = await req('POST', `/v1/docs/${docId}/comments`, acmeCommenter, { body: 'Looks clean' });
    assert.equal(cmt.status, 201);
    assert.equal((await req('POST', `/v1/docs/${docId}/updates`, acmeCommenter, { op: { kind: 'doc_title_set', title: 'No' } })).status, 403);
    assert.equal((await req('POST', `/v1/docs/${docId}/compact`, acmeCommenter, {})).status, 403);

    // Editor: write OK, ACL manage DENIED
    const editRes = await req('POST', `/v1/docs/${docId}/updates`, acmeEditor, {
      mergeMode: 'crdt',
      op: { kind: 'board_element_upsert', element: { id: 'el-9', kind: 'sticky', x: 100, y: 200, text: 'Editor note' } },
    });
    assert.equal(editRes.status, 200);
    assert.equal((await req('POST', `/v1/docs/${docId}/acl`, acmeEditor, { principalType: 'user', principalId: 'mallory', role: 'editor' })).status, 403);

    // /mcp ADR-025 scoped tool contract
    const tools = await req('GET', '/mcp/tools', acmeAlice);
    assert.equal(tools.status, 200);
    assert.equal(tools.json.adr, 'ADR-025');

    // Insufficient scope denied fail-closed
    const readOnlyActor = { tenantId: 'org_acme', userId: 'bob', scopes: ['docs.read'] };
    const noScope = await req('POST', '/mcp', readOnlyActor, {
      tool: 'docs.append_update',
      arguments: { docId, op: { kind: 'doc_title_set', title: 'AI' }, consent: { approved: true, consentId: 'c1' } },
    });
    assert.equal(noScope.status, 403);
    assert.equal(noScope.json.error, 'insufficient_scope');

    // Missing ADR-025 Consent Sheet denied fail-closed with consentSheet descriptor
    const noConsent = await req('POST', '/mcp', acmeEditor, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'docs.append_update',
        arguments: { docId, op: { kind: 'doc_title_set', title: 'AI Edit' } },
      },
    });
    assert.equal(noConsent.status, 403);
    assert.equal(noConsent.json.error, 'consent_required');
    assert.equal(noConsent.json.details.consentSheet.adr, 'ADR-025');
    assert.equal(noConsent.json.details.consentSheet.targetDocId, docId);

    // Approved ADR-025 Consent Sheet succeeds
    const withConsent = await req('POST', '/mcp', acmeEditor, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'docs.append_update',
        arguments: {
          docId,
          op: { kind: 'doc_title_set', title: 'Consented AI Update' },
          consent: { approved: true, consentId: 'cs_123', scope: 'docs.write', targetDocId: docId, actorId: 'bob' },
        },
      },
    });
    assert.equal(withConsent.status, 200);
    assert.equal(withConsent.json.result.title, 'Consented AI Update');

    // Cross-tenant MCP read denied
    const mcpZenith = await req('POST', '/mcp', zenithUser, {
      tool: 'docs.read',
      arguments: { docId },
    });
    assert.equal(mcpZenith.status, 403);
    assert.equal(mcpZenith.json.error, 'tenant_isolation_denied');
  } finally {
    await app.close();
  }
});

test('4. License firewall passes quant-docs repo and blocks AFFiNE, BlockNote xl-*, AGPL/GPL & EE paths', () => {
  // 4a. Real quant-docs repo must be 100% clean
  const cleanReport = auditQuantDocs(REPO_ROOT);
  assert.equal(cleanReport.ok, true, `Expected 0 violations, got: ${JSON.stringify(cleanReport.violations)}`);

  // 4b. ArtCraft graduation contract defaults to gated (false) and toggles cleanly via env
  const gated = getGraduationMatrix({});
  assert.equal(gated.modalities.find((m) => m.format === 'doc').active.engineId, 'tiptap-yjs');
  assert.equal(gated.modalities.find((m) => m.format === 'pdf').active.graduated, false);
  const pdfGraduated = getGraduationMatrix({ ARTCRAFT_PDFCRAFT_ENABLED: 'true' });
  assert.equal(pdfGraduated.modalities.find((m) => m.format === 'pdf').active.engineId, 'pdfcraft-wasm');

  // 4c. Synthetic banned repos must fail closed
  const makeFixture = (setupFn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-docs-fw-'));
    fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT');
    fs.writeFileSync(path.join(dir, 'NOTICES.txt'), 'ok');
    fs.writeFileSync(path.join(dir, 'README.md'), '# test');
    fs.writeFileSync(
      path.join(dir, 'REPO_MANIFEST.json'),
      JSON.stringify({ upstreams: [{ repo: 'yjs/yjs', license: 'MIT', pattern: 'pinned-lib' }] }),
    );
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', license: 'MIT', dependencies: {} }),
    );
    setupFn(dir);
    try {
      return auditQuantDocs(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const affineDep = makeFixture((dir) => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', license: 'MIT', dependencies: { '@affine/core': '1.0.0' } }),
    );
  });
  assert.equal(affineDep.ok, false);
  assert.ok(affineDep.violations.some((v) => v.type === 'BANNED_DEPENDENCY' && /affine/i.test(v.message)));

  const blocknoteXl = makeFixture((dir) => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', license: 'MIT', dependencies: { '@blocknote/xl-docx-exporter': '0.20.0' } }),
    );
  });
  assert.equal(blocknoteXl.ok, false);
  assert.ok(blocknoteXl.violations.some((v) => v.type === 'BANNED_DEPENDENCY' && /blocknote xl-\*/i.test(v.message)));

  const gplPkg = makeFixture((dir) => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', license: 'GPL-3.0' }),
    );
  });
  assert.equal(gplPkg.ok, false);
  assert.ok(gplPkg.violations.some((v) => v.type === 'BANNED_LICENSE'));

  const eeDir = makeFixture((dir) => {
    fs.mkdirSync(path.join(dir, 'enterprise'));
  });
  assert.equal(eeDir.ok, false);
  assert.ok(eeDir.violations.some((v) => v.type === 'BANNED_EE_DIRECTORY'));

  const tldrawImport = makeFixture((dir) => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'board.mjs'), "import { Tldraw } from 'tldraw';\n");
  });
  assert.equal(tldrawImport.ok, false);
  assert.ok(tldrawImport.violations.some((v) => v.type === 'BANNED_SYMBOL' && /tldraw/i.test(v.message)));
});

test('5. HTTP server serves apps/web static studio preview with hardened headers', async () => {
  const { app, req } = await startTestApp({ dbPath: ':memory:' });
  try {
    const htmlRes = await req('GET', '/', null);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(htmlRes.text.includes('QuantDocs'));
    assert.ok(htmlRes.text.includes('data-format="board"'));
    assert.ok(htmlRes.text.includes('quantid-btn'));

    const cssRes = await req('GET', '/styles.css', null);
    assert.equal(cssRes.status, 200);
    assert.ok(cssRes.text.includes('--bg-chrome'));

    const jsRes = await req('GET', '/app.mjs', null);
    assert.equal(jsRes.status, 200);
    assert.ok(jsRes.text.includes('openCmdPalette'));
  } finally {
    await app.close();
  }
});
