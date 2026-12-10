/**
 * Fail-closed Tenant Isolation & Per-Document ACL Enforcement (ADR-025).
 *
 * Role hierarchy (strictly ordered):
 *   viewer (1) < commenter (2) < editor (3) < owner (4)
 */

export const ACL_ROLES = Object.freeze(['viewer', 'commenter', 'editor', 'owner']);

export const ROLE_RANK = Object.freeze({
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
});

const ACTION_MIN_ROLE = Object.freeze({
  read: 'viewer',
  comment: 'commenter',
  resolve_comment: 'editor',
  write: 'editor',
  compact: 'editor',
  restore: 'editor',
  acl_manage: 'owner',
  archive: 'owner',
});

export function assertActor(actor) {
  if (!actor || typeof actor !== 'object') {
    throw Object.assign(new Error('Authentication context required'), {
      status: 401,
      code: 'missing_identity',
    });
  }
  const tenantId = typeof actor.tenantId === 'string' ? actor.tenantId.trim() : '';
  const userId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  if (!tenantId || !userId) {
    throw Object.assign(new Error('Both tenantId and userId are required (fail-closed)'), {
      status: 401,
      code: 'missing_tenant_or_user',
    });
  }
  const groups = Array.isArray(actor.groups)
    ? actor.groups.filter((g) => typeof g === 'string' && g.trim())
    : [];
  const scopes = Array.isArray(actor.scopes)
    ? actor.scopes.filter((s) => typeof s === 'string' && s.trim())
    : [];
  return { tenantId, userId, groups, scopes };
}

export function isValidRole(role) {
  return Object.hasOwn(ROLE_RANK, role);
}

export function canRolePerform(role, action, extra = {}) {
  if (!role || !isValidRole(role)) return false;
  if (action === 'resolve_comment' && extra.isAuthor && ROLE_RANK[role] >= ROLE_RANK.commenter) {
    return true;
  }
  const minRole = ACTION_MIN_ROLE[action];
  if (!minRole) return false;
  return ROLE_RANK[role] >= ROLE_RANK[minRole];
}

export function resolveEffectiveRole(db, docId, actor) {
  const doc = db
    .prepare('SELECT id, tenant_id, owner_id FROM documents WHERE id = ?')
    .get(docId);

  if (!doc) {
    return { exists: false, tenantMatch: false, role: null, doc: null };
  }

  // Strict fail-closed tenant isolation: never cross tenant boundaries.
  if (doc.tenant_id !== actor.tenantId) {
    return { exists: true, tenantMatch: false, role: null, doc: null };
  }

  if (doc.owner_id === actor.userId) {
    return { exists: true, tenantMatch: true, role: 'owner', doc };
  }

  const rows = db
    .prepare(
      `SELECT principal_type, principal_id, role
       FROM doc_acl
       WHERE doc_id = ? AND tenant_id = ?`,
    )
    .all(docId, actor.tenantId);

  let bestRole = null;
  let bestRank = 0;

  for (const row of rows) {
    const matches =
      (row.principal_type === 'user' && row.principal_id === actor.userId) ||
      (row.principal_type === 'org' && row.principal_id === actor.tenantId) ||
      (row.principal_type === 'group' && actor.groups.includes(row.principal_id));
    if (!matches) continue;
    const rank = ROLE_RANK[row.role] ?? 0;
    if (rank > bestRank) {
      bestRank = rank;
      bestRole = row.role;
    }
  }

  return { exists: true, tenantMatch: true, role: bestRole, doc };
}

export function requireDocAccess(db, docId, rawActor, action, extra = {}) {
  const actor = assertActor(rawActor);
  const access = resolveEffectiveRole(db, docId, actor);

  if (!access.exists) {
    throw Object.assign(new Error('Document not found'), { status: 404, code: 'not_found' });
  }
  if (!access.tenantMatch) {
    throw Object.assign(new Error('Cross-tenant document access denied'), {
      status: 403,
      code: 'tenant_isolation_denied',
    });
  }
  if (!access.role || !canRolePerform(access.role, action, extra)) {
    throw Object.assign(new Error(`Insufficient document ACL for action "${action}"`), {
      status: 403,
      code: 'acl_forbidden',
    });
  }

  return { actor, role: access.role, doc: access.doc };
}
