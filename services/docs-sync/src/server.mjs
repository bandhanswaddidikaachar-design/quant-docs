/**
 * Zero-dependency Node 24 ESM HTTP Server for QuantDocs (`services/docs-sync`).
 *
 * Serves:
 *   - Health & readiness: GET /healthz, GET /readyz
 *   - Engine graduation status: GET /v1/engines
 *   - Multi-format Docs CRUD + CRDT updates + Compaction + Restore + Comments + ACLs: /v1/docs/*
 *   - ADR-025 scoped MCP contract: GET /mcp/tools, POST /mcp
 *   - Static Notion/Linear-grade studio preview (`apps/web/`): /, /styles.css, /app.mjs
 */

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDocsStore } from './store.mjs';
import { DocsService } from './docs-service.mjs';
import { createMcpHandler } from './mcp.mjs';
import { getGraduationMatrix } from './engines.mjs';
import { createQuantIdAuth, isAuthError } from './quantid-auth.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = resolve(__dirname, '../../../apps/web');
const MAX_BODY_BYTES = 1024 * 1024;

function applyHeaders(res, isHtml = false) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    isHtml
      ? "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self'; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
      : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  );
}

function sendJson(res, status, payload) {
  applyHeaders(res, false);
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendStatic(res, filePath, contentType) {
  const buf = readFileSync(filePath);
  applyHeaders(res, contentType.startsWith('text/html'));
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': buf.length,
    'cache-control': 'no-cache',
  });
  res.end(buf);
}

function readJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectPromise(Object.assign(new Error('Payload too large'), { status: 413, code: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolvePromise({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return rejectPromise(Object.assign(new Error('JSON body must be an object'), { status: 400, code: 'invalid_json' }));
        }
        return resolvePromise(parsed);
      } catch {
        return rejectPromise(Object.assign(new Error('Invalid JSON body'), { status: 400, code: 'invalid_json' }));
      }
    });
    req.on('error', rejectPromise);
  });
}

function safeDecodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw Object.assign(new Error('Malformed path segment'), { status: 400, code: 'invalid_path' });
  }
}

export function createDocsApp(options = {}) {
  const dbPath = options.dbPath || ':memory:';
  const db = openDocsStore(dbPath);
  const env = options.env || process.env;
  const service = new DocsService(db, {
    env,
    autoCompactEvery: options.autoCompactEvery ?? 0,
  });
  const mcp = createMcpHandler(service);
  const webDir = options.webDir || DEFAULT_WEB_DIR;
  const auth =
    options.authenticator ??
    (typeof options.auth?.authenticate === 'function'
      ? options.auth
      : createQuantIdAuth({ ...process.env, ...env }, options.auth || {}));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && (pathname === '/healthz' || pathname === '/readyz')) {
        return sendJson(res, 200, {
          ok: true,
          service: 'quant-docs-sync',
          wal: true,
          engines: 'permissive-only',
        });
      }

      // Static studio preview (`apps/web/`) — public shell assets only
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const file = join(webDir, 'index.html');
        if (existsSync(file)) return sendStatic(res, file, 'text/html; charset=utf-8');
      }
      if (method === 'GET' && pathname === '/styles.css') {
        const file = join(webDir, 'styles.css');
        if (existsSync(file)) return sendStatic(res, file, 'text/css; charset=utf-8');
      }
      if (method === 'GET' && pathname === '/app.mjs') {
        const file = join(webDir, 'app.mjs');
        if (existsSync(file)) return sendStatic(res, file, 'application/javascript; charset=utf-8');
      }

      // Every remaining route requires a verified QuantID bearer JWT.
      // Raw x-quant-* identity headers are ignored and never trusted.
      let actor;
      try {
        actor = await auth.authenticate(req);
      } catch (err) {
        if (isAuthError(err)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        throw err;
      }

      // Engine graduation status (authenticated)
      if (method === 'GET' && pathname === '/v1/engines') {
        return sendJson(res, 200, getGraduationMatrix(service.env));
      }

      // MCP endpoints (ADR-025)
      if (method === 'GET' && pathname === '/mcp/tools') {
        return sendJson(res, 200, mcp.listTools());
      }
      if (method === 'POST' && pathname === '/mcp') {
        const body = await readJson(req);
        if (body.jsonrpc === '2.0') {
          if (body.method === 'tools/list') {
            return sendJson(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result: mcp.listTools() });
          }
          if (body.method === 'tools/call') {
            const name = body.params?.name;
            const args = body.params?.arguments || {};
            const result = mcp.invokeTool(actor, name, args);
            return sendJson(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result });
          }
          return sendJson(res, 400, {
            jsonrpc: '2.0',
            id: body.id ?? null,
            error: { code: -32601, message: `Unsupported JSON-RPC method "${body.method}"` },
          });
        }
        const toolName = body.tool || body.name;
        const result = mcp.invokeTool(actor, toolName, body.arguments || body.args || {});
        return sendJson(res, 200, { ok: true, result });
      }

      // /v1/docs collection
      if (pathname === '/v1/docs' && method === 'GET') {
        const docs = service.listDocuments(actor, {
          format: url.searchParams.get('format') || undefined,
          q: url.searchParams.get('q') || undefined,
        });
        return sendJson(res, 200, { documents: docs });
      }
      if (pathname === '/v1/docs' && method === 'POST') {
        const body = await readJson(req);
        const doc = service.createDocument(actor, body);
        return sendJson(res, 201, { document: doc });
      }

      // /v1/docs/:id/* routes
      const matchDoc = /^\/v1\/docs\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (matchDoc) {
        const docId = safeDecodeSegment(matchDoc[1]);
        const sub = matchDoc[2] || '';

        if (sub === '' && method === 'GET') {
          return sendJson(res, 200, { document: service.getDocument(actor, docId) });
        }
        if (sub === 'updates' && method === 'GET') {
          const since = Number(url.searchParams.get('since') || '0');
          return sendJson(res, 200, { updates: service.listUpdates(actor, docId, since) });
        }
        if (sub === 'updates' && method === 'POST') {
          const body = await readJson(req);
          const result = service.appendUpdate(actor, docId, body);
          return sendJson(res, 200, result);
        }
        if (sub === 'compact' && method === 'POST') {
          const body = await readJson(req);
          const snapshot = service.compactDocument(actor, docId, body);
          return sendJson(res, 201, { snapshot });
        }
        if (sub === 'snapshots' && method === 'GET') {
          return sendJson(res, 200, { snapshots: service.listSnapshots(actor, docId) });
        }
        if (sub === 'restore' && method === 'POST') {
          const body = await readJson(req);
          const restored = service.restoreVersion(actor, docId, body);
          return sendJson(res, 200, restored);
        }
        if (sub === 'acl' && method === 'GET') {
          return sendJson(res, 200, { acl: service.listAcl(actor, docId) });
        }
        if (sub === 'acl' && method === 'POST') {
          const body = await readJson(req);
          return sendJson(res, 200, { acl: service.grantAcl(actor, docId, body) });
        }
        const aclDelMatch = /^acl\/([^/]+)\/([^/]+)$/.exec(sub);
        if (aclDelMatch && method === 'DELETE') {
          const acl = service.revokeAcl(
            actor,
            docId,
            safeDecodeSegment(aclDelMatch[1]),
            safeDecodeSegment(aclDelMatch[2]),
          );
          return sendJson(res, 200, { acl });
        }
        if (sub === 'comments' && method === 'GET') {
          return sendJson(res, 200, { threads: service.listComments(actor, docId) });
        }
        if (sub === 'comments' && method === 'POST') {
          const body = await readJson(req);
          const thread = service.createCommentThread(actor, docId, body);
          return sendJson(res, 201, { thread });
        }
        const replyMatch = /^comments\/([^/]+)\/replies$/.exec(sub);
        if (replyMatch && method === 'POST') {
          const body = await readJson(req);
          const thread = service.replyCommentThread(actor, docId, safeDecodeSegment(replyMatch[1]), body);
          return sendJson(res, 201, { thread });
        }
        const resolveMatch = /^comments\/([^/]+)\/(resolve|reopen)$/.exec(sub);
        if (resolveMatch && method === 'POST') {
          const thread = service.resolveCommentThread(
            actor,
            docId,
            safeDecodeSegment(resolveMatch[1]),
            resolveMatch[2] === 'resolve',
          );
          return sendJson(res, 200, { thread });
        }
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const body = {
        error: err?.code || 'internal_error',
        message: err?.message || 'Unexpected error',
      };
      if (err?.details) body.details = err.details;
      return sendJson(res, status, body);
    }
  });

  return {
    server,
    db,
    service,
    mcp,
    close() {
      return new Promise((resolveClose) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // already closed
          }
          resolveClose();
        });
      });
    },
  };
}
