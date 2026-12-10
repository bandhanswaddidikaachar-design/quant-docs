/**
 * QuantDocs /mcp Scoped Tool Contract (ADR-025).
 *
 * Enforces:
 *   - QuantID delegated scope allowlist (`docs.read`, `docs.comment`, `docs.write`)
 *   - Strict tenant isolation & per-document ACL
 *   - Mandatory ADR-025 Consent Sheet verification on every mutating AI action
 */

import { assertActor } from './acl.mjs';
import { getGraduationMatrix } from './engines.mjs';

export const MCP_TOOLS = Object.freeze([
  {
    name: 'docs.read',
    description: 'Read a tenant-scoped document and its current materialized state (doc/sheet/slide/note/board).',
    requiredScope: 'docs.read',
    requiresConsent: false,
    inputSchema: {
      type: 'object',
      required: ['docId'],
      properties: { docId: { type: 'string' } },
    },
  },
  {
    name: 'docs.search',
    description: 'Search documents accessible to the authenticated actor within their tenant.',
    requiredScope: 'docs.read',
    requiresConsent: false,
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        format: { type: 'string', enum: ['doc', 'sheet', 'slide', 'note', 'board'] },
      },
    },
  },
  {
    name: 'docs.append_update',
    description: 'Append a CRDT operation to a document (requires docs.write scope + editor ACL + ADR-025 Consent Sheet).',
    requiredScope: 'docs.write',
    requiresConsent: true,
    inputSchema: {
      type: 'object',
      required: ['docId', 'op', 'consent'],
      properties: {
        docId: { type: 'string' },
        expectedSeq: { type: 'integer' },
        mergeMode: { type: 'string', enum: ['strict', 'crdt'] },
        op: { type: 'object' },
        consent: { type: 'object' },
      },
    },
  },
  {
    name: 'docs.comment.create',
    description: 'Create an anchored comment thread (requires docs.comment scope + commenter ACL + ADR-025 Consent Sheet).',
    requiredScope: 'docs.comment',
    requiresConsent: true,
    inputSchema: {
      type: 'object',
      required: ['docId', 'body', 'consent'],
      properties: {
        docId: { type: 'string' },
        body: { type: 'string' },
        anchor: { type: 'object' },
        consent: { type: 'object' },
      },
    },
  },
  {
    name: 'docs.snapshot.restore',
    description: 'Restore a document to a point-in-time snapshot (requires docs.write scope + editor ACL + ADR-025 Consent Sheet).',
    requiredScope: 'docs.write',
    requiresConsent: true,
    inputSchema: {
      type: 'object',
      required: ['docId', 'consent'],
      properties: {
        docId: { type: 'string' },
        snapshotId: { type: 'string' },
        targetSeq: { type: 'integer' },
        consent: { type: 'object' },
      },
    },
  },
  {
    name: 'docs.engine.graduation_status',
    description: 'Inspect Day-1 permissive engines and ArtCraft Rust/WASM progressive graduation gates.',
    requiredScope: 'docs.read',
    requiresConsent: false,
    inputSchema: { type: 'object', properties: {} },
  },
]);

function assertScope(actor, requiredScope) {
  if (!actor.scopes.includes(requiredScope)) {
    throw Object.assign(new Error(`Missing required QuantID delegated scope "${requiredScope}"`), {
      status: 403,
      code: 'insufficient_scope',
      details: { requiredScope, grantedScopes: actor.scopes },
    });
  }
}

function assertConsentSheet(tool, args, actor) {
  const consent = args?.consent;
  const docId = String(args?.docId || '');
  const valid =
    consent &&
    typeof consent === 'object' &&
    consent.approved === true &&
    typeof consent.consentId === 'string' &&
    consent.consentId.trim().length > 0 &&
    (!consent.scope || consent.scope === tool.requiredScope) &&
    (!consent.targetDocId || consent.targetDocId === docId) &&
    (!consent.actorId || consent.actorId === actor.userId);

  if (!valid) {
    throw Object.assign(new Error(`ADR-025 Consent Sheet approval required before executing "${tool.name}"`), {
      status: 403,
      code: 'consent_required',
      details: {
        consentSheet: {
          adr: 'ADR-025',
          tool: tool.name,
          requiredScope: tool.requiredScope,
          targetDocId: docId || null,
          tenantId: actor.tenantId,
          actorId: actor.userId,
          summary: `Approve AI write action "${tool.name}" on document "${docId}" under scope "${tool.requiredScope}".`,
        },
      },
    });
  }
  return consent.consentId.trim();
}

export function createMcpHandler(service) {
  return {
    listTools() {
      return {
        protocol: 'quant-mcp/2026-01',
        adr: 'ADR-025',
        tools: MCP_TOOLS,
      };
    },

    invokeTool(rawActor, toolName, args = {}) {
      const actor = assertActor(rawActor);
      const tool = MCP_TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        throw Object.assign(new Error(`Unknown MCP tool "${toolName}"`), {
          status: 404,
          code: 'unknown_mcp_tool',
        });
      }

      assertScope(actor, tool.requiredScope);

      let consentId = null;
      if (tool.requiresConsent) {
        consentId = assertConsentSheet(tool, args, actor);
      }

      switch (tool.name) {
        case 'docs.read':
          return service.getDocument(actor, String(args.docId || ''));
        case 'docs.search':
          return {
            tenantId: actor.tenantId,
            documents: service.listDocuments(actor, { q: args.q, format: args.format }),
          };
        case 'docs.append_update':
          return service.appendUpdate(
            actor,
            String(args.docId || ''),
            {
              op: args.op,
              expectedSeq: args.expectedSeq,
              mergeMode: args.mergeMode || 'crdt',
              clientId: args.clientId || `mcp:${actor.userId}`,
            },
            { source: 'mcp', tool: tool.name, consentId },
          );
        case 'docs.comment.create':
          return service.createCommentThread(
            actor,
            String(args.docId || ''),
            { body: args.body, anchor: args.anchor, mentions: args.mentions },
            { source: 'mcp', tool: tool.name, consentId },
          );
        case 'docs.snapshot.restore':
          return service.restoreVersion(
            actor,
            String(args.docId || ''),
            { snapshotId: args.snapshotId, targetSeq: args.targetSeq },
            { source: 'mcp', tool: tool.name, consentId },
          );
        case 'docs.engine.graduation_status':
          return getGraduationMatrix(service.env);
        default:
          throw Object.assign(new Error(`Unhandled MCP tool "${tool.name}"`), { status: 500 });
      }
    },
  };
}
