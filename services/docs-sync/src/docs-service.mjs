/**
 * QuantDocs Sync Service — Multi-format CRDT WAL, Compaction, Point-in-Time Restore,
 * Tenant Isolation, ACLs, and Comment Threads.
 */

import { randomUUID } from 'node:crypto';
import { nowIso } from './store.mjs';
import { defaultInitialState, isSupportedFormat, resolveEngine } from './engines.mjs';
import {
  applyCrdtOp,
  canonicalJson,
  mergeVectorClocks,
  nextLamportRev,
  sha256Hex,
  tickVectorClock,
} from './crdt.mjs';
import { ACL_ROLES, assertActor, isValidRole, requireDocAccess, resolveEffectiveRole } from './acl.mjs';

export class DocsService {
  constructor(db, options = {}) {
    this.db = db;
    this.env = options.env || process.env;
    this.autoCompactEvery = Number.isFinite(Number(options.autoCompactEvery))
      ? Number(options.autoCompactEvery)
      : 0;
  }

  #runTx(fn) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  #audit(tenantId, docId, actorId, action, metadata = {}, consentId = null) {
    this.db
      .prepare(
        `INSERT INTO doc_audit_log (audit_id, tenant_id, doc_id, actor_id, action, consent_id, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `aud_${randomUUID()}`,
        tenantId,
        docId,
        actorId,
        action,
        consentId,
        JSON.stringify(metadata),
        nowIso(),
      );
  }

  #formatDocRow(row, role) {
    const format = row.format;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      driveNodeId: row.drive_node_id,
      format,
      engineId: row.engine_id,
      engine: resolveEngine(format, this.env),
      title: row.title,
      ownerId: row.owner_id,
      role,
      lamportRev: row.lamport_rev,
      vectorClock: JSON.parse(row.vector_clock),
      currentSeq: row.current_seq,
      latestSnapshotSeq: row.latest_snapshot_seq,
      state: JSON.parse(row.state_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
    };
  }

  createDocument(rawActor, input = {}) {
    const actor = assertActor(rawActor);
    const format = String(input.format || 'doc').trim();
    if (!isSupportedFormat(format)) {
      throw Object.assign(new Error(`Unsupported format "${format}"`), {
        status: 400,
        code: 'invalid_format',
      });
    }

    const title = typeof input.title === 'string' && input.title.trim()
      ? input.title.trim()
      : `Untitled ${format.charAt(0).toUpperCase() + format.slice(1)}`;
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `qdoc_${randomUUID()}`;
    const driveNodeId = typeof input.driveNodeId === 'string' && input.driveNodeId.trim()
      ? input.driveNodeId.trim()
      : `drv_${id}`;
    const engine = resolveEngine(format, this.env);
    const initialState = input.initialState && typeof input.initialState === 'object'
      ? input.initialState
      : defaultInitialState(format, title);
    const now = nowIso();
    const stateJson = canonicalJson(initialState);
    const stateHash = sha256Hex(stateJson);
    const initialClock = { [actor.userId]: 1 };

    this.#runTx(() => {
      this.db
        .prepare(
          `INSERT INTO documents (
            id, tenant_id, drive_node_id, format, engine_id, title, owner_id,
            lamport_rev, vector_clock, current_seq, latest_snapshot_seq, state_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, ?, ?, ?)`,
        )
        .run(
          id,
          actor.tenantId,
          driveNodeId,
          format,
          engine.engineId,
          title,
          actor.userId,
          JSON.stringify(initialClock),
          stateJson,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO doc_acl (doc_id, tenant_id, principal_type, principal_id, role, granted_by, created_at, updated_at)
           VALUES (?, ?, 'user', ?, 'owner', ?, ?, ?)`,
        )
        .run(id, actor.tenantId, actor.userId, actor.userId, now, now);

      this.db
        .prepare(
          `INSERT INTO doc_snapshots (
            snapshot_id, doc_id, tenant_id, up_to_seq, lamport_rev, vector_clock,
            state_json, state_sha256, compacted_updates, label, created_by, created_at
          ) VALUES (?, ?, ?, 0, 1, ?, ?, ?, 0, 'initial', ?, ?)`,
        )
        .run(
          `snp_${randomUUID()}`,
          id,
          actor.tenantId,
          JSON.stringify(initialClock),
          stateJson,
          stateHash,
          actor.userId,
          now,
        );

      this.#audit(actor.tenantId, id, actor.userId, 'doc.create', { format, engineId: engine.engineId });
    });

    return this.getDocument(actor, id);
  }

  listDocuments(rawActor, filters = {}) {
    const actor = assertActor(rawActor);
    const rows = this.db
      .prepare(
        `SELECT * FROM documents
         WHERE tenant_id = ? AND archived_at IS NULL
         ORDER BY updated_at DESC, id ASC`,
      )
      .all(actor.tenantId);

    const results = [];
    const formatFilter = filters.format ? String(filters.format).trim() : null;
    const query = filters.q ? String(filters.q).trim().toLowerCase() : '';

    for (const row of rows) {
      if (formatFilter && row.format !== formatFilter) continue;
      const access = resolveEffectiveRole(this.db, row.id, actor);
      if (!access.role) continue;
      if (query) {
        const hay = `${row.title} ${row.state_json}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      results.push(this.#formatDocRow(row, access.role));
    }
    return results;
  }

  getDocument(rawActor, docId) {
    const { role } = requireDocAccess(this.db, docId, rawActor, 'read');
    const row = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
    return this.#formatDocRow(row, role);
  }

  listUpdates(rawActor, docId, sinceSeq = 0) {
    requireDocAccess(this.db, docId, rawActor, 'read');
    const rows = this.db
      .prepare(
        `SELECT id, doc_id, seq, base_seq, lamport_rev, client_id, vector_clock, op_type, op_json, op_sha256, created_by, created_at
         FROM crdt_updates
         WHERE doc_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(docId, Number(sinceSeq) || 0);

    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      seq: r.seq,
      baseSeq: r.base_seq,
      lamportRev: r.lamport_rev,
      clientId: r.client_id,
      vectorClock: JSON.parse(r.vector_clock),
      opType: r.op_type,
      op: JSON.parse(r.op_json),
      opSha256: r.op_sha256,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }

  appendUpdate(rawActor, docId, input = {}, auditMeta = {}) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'write');
    const mergeMode = input.mergeMode === 'crdt' ? 'crdt' : 'strict';
    const clientId = typeof input.clientId === 'string' && input.clientId.trim()
      ? input.clientId.trim()
      : actor.userId;

    const outcome = this.#runTx(() => {
      const doc = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
      if (!doc) {
        throw Object.assign(new Error('Document not found'), { status: 404, code: 'not_found' });
      }

      const currentClock = JSON.parse(doc.vector_clock);
      if (
        mergeMode === 'strict' &&
        input.expectedSeq !== undefined &&
        input.expectedSeq !== null &&
        Number(input.expectedSeq) !== doc.current_seq
      ) {
        throw Object.assign(new Error('Optimistic concurrency conflict'), {
          status: 409,
          code: 'version_conflict',
          details: {
            expectedSeq: Number(input.expectedSeq),
            currentSeq: doc.current_seq,
            lamportRev: doc.lamport_rev,
            vectorClock: currentClock,
          },
        });
      }

      const lamportRev = nextLamportRev(doc.lamport_rev, input.clientLamportRev ?? 0);
      const mergedClock = mergeVectorClocks(currentClock, input.clientVectorClock || {});
      const nextClock = tickVectorClock(mergedClock, clientId);
      const nextSeq = doc.current_seq + 1;
      const baseSeq =
        input.expectedSeq !== undefined && input.expectedSeq !== null
          ? Number(input.expectedSeq)
          : doc.current_seq;

      const currentState = JSON.parse(doc.state_json);
      const nextState = applyCrdtOp(doc.format, currentState, input.op, {
        lamportRev,
        clientId,
      });

      const nextTitle = typeof nextState.title === 'string' && nextState.title.trim()
        ? nextState.title.trim()
        : doc.title;

      const now = nowIso();
      const opJson = canonicalJson(input.op);
      const opHash = sha256Hex(opJson);
      const stateJson = canonicalJson(nextState);
      const updateId = `upd_${randomUUID()}`;

      this.db
        .prepare(
          `INSERT INTO crdt_updates (
            id, doc_id, tenant_id, seq, base_seq, lamport_rev, client_id,
            vector_clock, op_type, op_json, op_sha256, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          updateId,
          docId,
          actor.tenantId,
          nextSeq,
          baseSeq,
          lamportRev,
          clientId,
          JSON.stringify(nextClock),
          input.op.kind,
          opJson,
          opHash,
          actor.userId,
          now,
        );

      this.db
        .prepare(
          `UPDATE documents
           SET title = ?, lamport_rev = ?, vector_clock = ?, current_seq = ?, state_json = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .run(
          nextTitle,
          lamportRev,
          JSON.stringify(nextClock),
          nextSeq,
          stateJson,
          now,
          docId,
          actor.tenantId,
        );

      this.#audit(
        actor.tenantId,
        docId,
        actor.userId,
        'doc.update',
        { seq: nextSeq, lamportRev, opType: input.op.kind, mergeMode, ...auditMeta },
        auditMeta.consentId ?? null,
      );

      let compaction = null;
      if (this.autoCompactEvery > 0 && nextSeq - doc.latest_snapshot_seq >= this.autoCompactEvery) {
        compaction = this.#compactInsideTx(actor, docId, {
          label: `auto-seq-${nextSeq}`,
          pruneDeltas: true,
        });
      }

      return {
        updateId,
        docId,
        seq: nextSeq,
        baseSeq,
        lamportRev,
        vectorClock: nextClock,
        title: nextTitle,
        state: nextState,
        compacted: compaction,
      };
    });

    return outcome;
  }

  #compactInsideTx(actor, docId, options = {}) {
    const doc = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
    const now = nowIso();
    const snapshotId = `snp_${randomUUID()}`;
    const stateObj = JSON.parse(doc.state_json);
    const canonicalState = canonicalJson(stateObj);
    const stateSha256 = sha256Hex(canonicalState);

    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM crdt_updates WHERE doc_id = ? AND seq <= ?')
      .get(docId, doc.current_seq);
    const compactedUpdates = Number(countRow?.cnt ?? 0);

    this.db
      .prepare(
        `INSERT INTO doc_snapshots (
          snapshot_id, doc_id, tenant_id, up_to_seq, lamport_rev, vector_clock,
          state_json, state_sha256, compacted_updates, label, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshotId,
        docId,
        actor.tenantId,
        doc.current_seq,
        doc.lamport_rev,
        doc.vector_clock,
        canonicalState,
        stateSha256,
        compactedUpdates,
        options.label ?? `manual-seq-${doc.current_seq}`,
        actor.userId,
        now,
      );

    this.db
      .prepare(
        `UPDATE documents
         SET latest_snapshot_seq = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(doc.current_seq, now, docId, actor.tenantId);

    let prunedDeltas = 0;
    if (options.pruneDeltas !== false && doc.current_seq > 0) {
      const res = this.db
        .prepare('DELETE FROM crdt_updates WHERE doc_id = ? AND seq <= ?')
        .run(docId, doc.current_seq);
      prunedDeltas = Number(res.changes ?? 0);
    }

    const remainingRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM crdt_updates WHERE doc_id = ?')
      .get(docId);

    this.#audit(actor.tenantId, docId, actor.userId, 'doc.compact', {
      snapshotId,
      upToSeq: doc.current_seq,
      prunedDeltas,
      stateSha256,
    });

    return {
      snapshotId,
      docId,
      upToSeq: doc.current_seq,
      lamportRev: doc.lamport_rev,
      vectorClock: JSON.parse(doc.vector_clock),
      stateSha256,
      compactedUpdates,
      prunedDeltas,
      remainingDeltas: Number(remainingRow?.cnt ?? 0),
      label: options.label ?? `manual-seq-${doc.current_seq}`,
      createdAt: now,
    };
  }

  compactDocument(rawActor, docId, options = {}) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'compact');
    return this.#runTx(() => this.#compactInsideTx(actor, docId, options));
  }

  listSnapshots(rawActor, docId) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'read');
    const rows = this.db
      .prepare(
        `SELECT snapshot_id, doc_id, up_to_seq, lamport_rev, vector_clock, state_sha256, compacted_updates, label, created_by, created_at
         FROM doc_snapshots
         WHERE doc_id = ? AND tenant_id = ?
         ORDER BY up_to_seq DESC, created_at DESC`,
      )
      .all(docId, actor.tenantId);

    return rows.map((r) => ({
      snapshotId: r.snapshot_id,
      docId: r.doc_id,
      upToSeq: r.up_to_seq,
      lamportRev: r.lamport_rev,
      vectorClock: JSON.parse(r.vector_clock),
      stateSha256: r.state_sha256,
      compactedUpdates: r.compacted_updates,
      label: r.label,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }

  restoreVersion(rawActor, docId, input = {}, auditMeta = {}) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'restore');
    const snapshotId = typeof input.snapshotId === 'string' ? input.snapshotId.trim() : '';
    const targetSeq = input.targetSeq !== undefined && input.targetSeq !== null
      ? Number(input.targetSeq)
      : null;

    if (!snapshotId && (targetSeq === null || !Number.isInteger(targetSeq) || targetSeq < 0)) {
      throw Object.assign(new Error('Provide snapshotId or non-negative integer targetSeq'), {
        status: 400,
        code: 'invalid_restore_target',
      });
    }

    return this.#runTx(() => {
      const doc = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
      let snapshot;
      if (snapshotId) {
        snapshot = this.db
          .prepare('SELECT * FROM doc_snapshots WHERE snapshot_id = ? AND doc_id = ? AND tenant_id = ?')
          .get(snapshotId, docId, actor.tenantId);
      } else {
        snapshot = this.db
          .prepare(
            `SELECT * FROM doc_snapshots
             WHERE doc_id = ? AND tenant_id = ? AND up_to_seq <= ?
             ORDER BY up_to_seq DESC, created_at DESC LIMIT 1`,
          )
          .get(docId, actor.tenantId, targetSeq);
      }

      if (!snapshot) {
        throw Object.assign(new Error('Target snapshot not found'), {
          status: 404,
          code: 'snapshot_not_found',
        });
      }

      const computedHash = sha256Hex(canonicalJson(JSON.parse(snapshot.state_json)));
      if (computedHash !== snapshot.state_sha256) {
        throw Object.assign(new Error('Snapshot integrity check failed'), {
          status: 500,
          code: 'snapshot_corrupted',
        });
      }

      let restoredState = JSON.parse(snapshot.state_json);
      let restoredUpToSeq = snapshot.up_to_seq;

      if (targetSeq !== null && targetSeq > snapshot.up_to_seq) {
        const deltas = this.db
          .prepare(
            `SELECT * FROM crdt_updates
             WHERE doc_id = ? AND tenant_id = ? AND seq > ? AND seq <= ?
             ORDER BY seq ASC`,
          )
          .all(docId, actor.tenantId, snapshot.up_to_seq, targetSeq);
        for (const d of deltas) {
          restoredState = applyCrdtOp(doc.format, restoredState, JSON.parse(d.op_json), {
            lamportRev: d.lamport_rev,
            clientId: d.client_id,
          });
          restoredUpToSeq = d.seq;
        }
      }

      const currentClock = JSON.parse(doc.vector_clock);
      const nextClock = tickVectorClock(currentClock, actor.userId);
      const nextLamport = doc.lamport_rev + 1;
      const nextSeq = doc.current_seq + 1;
      const now = nowIso();

      const restoreOp = {
        kind: 'doc_restore',
        restoredFromSnapshotId: snapshot.snapshot_id,
        restoredUpToSeq,
        snapshotState: restoredState,
      };
      const opJson = canonicalJson(restoreOp);
      const stateJson = canonicalJson(restoredState);
      const nextTitle = typeof restoredState.title === 'string' && restoredState.title.trim()
        ? restoredState.title.trim()
        : doc.title;

      this.db
        .prepare(
          `INSERT INTO crdt_updates (
            id, doc_id, tenant_id, seq, base_seq, lamport_rev, client_id,
            vector_clock, op_type, op_json, op_sha256, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'doc_restore', ?, ?, ?, ?)`,
        )
        .run(
          `upd_${randomUUID()}`,
          docId,
          actor.tenantId,
          nextSeq,
          doc.current_seq,
          nextLamport,
          actor.userId,
          JSON.stringify(nextClock),
          opJson,
          sha256Hex(opJson),
          actor.userId,
          now,
        );

      this.db
        .prepare(
          `UPDATE documents
           SET title = ?, lamport_rev = ?, vector_clock = ?, current_seq = ?, state_json = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .run(nextTitle, nextLamport, JSON.stringify(nextClock), nextSeq, stateJson, now, docId, actor.tenantId);

      const postRestoreSnap = this.#compactInsideTx(actor, docId, {
        label: `restore-from-${snapshot.up_to_seq}`,
        pruneDeltas: false,
      });

      this.#audit(
        actor.tenantId,
        docId,
        actor.userId,
        'doc.restore',
        {
          restoredFromSnapshotId: snapshot.snapshot_id,
          restoredUpToSeq,
          newSeq: nextSeq,
          ...auditMeta,
        },
        auditMeta.consentId ?? null,
      );

      return {
        docId,
        restoredFromSnapshotId: snapshot.snapshot_id,
        restoredUpToSeq,
        seq: nextSeq,
        lamportRev: nextLamport,
        vectorClock: nextClock,
        state: restoredState,
        checkpoint: postRestoreSnap,
      };
    });
  }

  listAcl(rawActor, docId) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'read');
    const rows = this.db
      .prepare(
        `SELECT principal_type, principal_id, role, granted_by, created_at, updated_at
         FROM doc_acl
         WHERE doc_id = ? AND tenant_id = ?
         ORDER BY created_at ASC`,
      )
      .all(docId, actor.tenantId);

    return rows.map((r) => ({
      principalType: r.principal_type,
      principalId: r.principal_id,
      role: r.role,
      grantedBy: r.granted_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  grantAcl(rawActor, docId, input = {}) {
    const { actor, doc } = requireDocAccess(this.db, docId, rawActor, 'acl_manage');
    const principalType = String(input.principalType || 'user').trim();
    const principalId = String(input.principalId || '').trim();
    const role = String(input.role || '').trim();

    if (!['user', 'group', 'org'].includes(principalType)) {
      throw Object.assign(new Error('principalType must be user, group, or org'), { status: 400, code: 'invalid_principal_type' });
    }
    if (!principalId) {
      throw Object.assign(new Error('principalId is required'), { status: 400, code: 'invalid_principal' });
    }
    if (!isValidRole(role)) {
      throw Object.assign(new Error(`role must be one of: ${ACL_ROLES.join(', ')}`), { status: 400, code: 'invalid_role' });
    }
    if (principalType === 'org' && principalId !== actor.tenantId) {
      throw Object.assign(new Error('Cannot grant ACL to another organization/tenant'), {
        status: 403,
        code: 'cross_tenant_grant_denied',
      });
    }
    if (principalType === 'user' && principalId === doc.owner_id && role !== 'owner') {
      throw Object.assign(new Error('Cannot downgrade document owner role'), {
        status: 400,
        code: 'owner_role_locked',
      });
    }

    const now = nowIso();
    this.#runTx(() => {
      this.db
        .prepare(
          `INSERT INTO doc_acl (doc_id, tenant_id, principal_type, principal_id, role, granted_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (doc_id, principal_type, principal_id)
           DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, updated_at = excluded.updated_at`,
        )
        .run(docId, actor.tenantId, principalType, principalId, role, actor.userId, now, now);

      this.#audit(actor.tenantId, docId, actor.userId, 'doc.acl.grant', {
        principalType,
        principalId,
        role,
      });
    });

    return this.listAcl(actor, docId);
  }

  revokeAcl(rawActor, docId, principalType, principalId) {
    const { actor, doc } = requireDocAccess(this.db, docId, rawActor, 'acl_manage');
    if (principalType === 'user' && principalId === doc.owner_id) {
      throw Object.assign(new Error('Cannot revoke owner ACL'), { status: 400, code: 'owner_acl_locked' });
    }
    this.#runTx(() => {
      this.db
        .prepare(
          'DELETE FROM doc_acl WHERE doc_id = ? AND tenant_id = ? AND principal_type = ? AND principal_id = ?',
        )
        .run(docId, actor.tenantId, principalType, principalId);
      this.#audit(actor.tenantId, docId, actor.userId, 'doc.acl.revoke', { principalType, principalId });
    });
    return this.listAcl(actor, docId);
  }

  listComments(rawActor, docId) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'read');
    const threads = this.db
      .prepare(
        `SELECT * FROM comment_threads
         WHERE doc_id = ? AND tenant_id = ?
         ORDER BY created_at ASC`,
      )
      .all(docId, actor.tenantId);

    const msgStmt = this.db.prepare(
      `SELECT * FROM comment_messages
       WHERE thread_id = ? AND tenant_id = ?
       ORDER BY created_at ASC`,
    );

    return threads.map((t) => ({
      threadId: t.thread_id,
      docId: t.doc_id,
      anchor: JSON.parse(t.anchor_json),
      status: t.status,
      createdBy: t.created_by,
      resolvedBy: t.resolved_by,
      createdAt: t.created_at,
      resolvedAt: t.resolved_at,
      messages: msgStmt.all(t.thread_id, actor.tenantId).map((m) => ({
        messageId: m.message_id,
        threadId: m.thread_id,
        body: m.body,
        mentions: JSON.parse(m.mentions_json),
        authorId: m.author_id,
        createdAt: m.created_at,
      })),
    }));
  }

  createCommentThread(rawActor, docId, input = {}, auditMeta = {}) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'comment');
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!body) {
      throw Object.assign(new Error('Comment body is required'), { status: 400, code: 'invalid_comment' });
    }
    const anchor = input.anchor && typeof input.anchor === 'object' ? input.anchor : {};
    const mentions = Array.isArray(input.mentions)
      ? input.mentions.filter((m) => typeof m === 'string' && m.trim())
      : [];
    const threadId = `thr_${randomUUID()}`;
    const messageId = `msg_${randomUUID()}`;
    const now = nowIso();

    this.#runTx(() => {
      this.db
        .prepare(
          `INSERT INTO comment_threads (thread_id, doc_id, tenant_id, anchor_json, status, created_by, created_at)
           VALUES (?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(threadId, docId, actor.tenantId, JSON.stringify(anchor), actor.userId, now);

      this.db
        .prepare(
          `INSERT INTO comment_messages (message_id, thread_id, doc_id, tenant_id, body, mentions_json, author_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(messageId, threadId, docId, actor.tenantId, body, JSON.stringify(mentions), actor.userId, now);

      this.#audit(
        actor.tenantId,
        docId,
        actor.userId,
        'doc.comment.create',
        { threadId, messageId, ...auditMeta },
        auditMeta.consentId ?? null,
      );
    });

    return this.listComments(actor, docId).find((t) => t.threadId === threadId);
  }

  replyCommentThread(rawActor, docId, threadId, input = {}) {
    const { actor } = requireDocAccess(this.db, docId, rawActor, 'comment');
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!body) {
      throw Object.assign(new Error('Reply body is required'), { status: 400, code: 'invalid_comment' });
    }
    const thread = this.db
      .prepare('SELECT * FROM comment_threads WHERE thread_id = ? AND doc_id = ? AND tenant_id = ?')
      .get(threadId, docId, actor.tenantId);
    if (!thread) {
      throw Object.assign(new Error('Comment thread not found'), { status: 404, code: 'thread_not_found' });
    }

    const messageId = `msg_${randomUUID()}`;
    const mentions = Array.isArray(input.mentions)
      ? input.mentions.filter((m) => typeof m === 'string' && m.trim())
      : [];
    const now = nowIso();

    this.#runTx(() => {
      this.db
        .prepare(
          `INSERT INTO comment_messages (message_id, thread_id, doc_id, tenant_id, body, mentions_json, author_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(messageId, threadId, docId, actor.tenantId, body, JSON.stringify(mentions), actor.userId, now);

      this.#audit(actor.tenantId, docId, actor.userId, 'doc.comment.reply', { threadId, messageId });
    });

    return this.listComments(actor, docId).find((t) => t.threadId === threadId);
  }

  resolveCommentThread(rawActor, docId, threadId, resolved = true) {
    const preActor = assertActor(rawActor);
    const thread = this.db
      .prepare('SELECT * FROM comment_threads WHERE thread_id = ? AND doc_id = ? AND tenant_id = ?')
      .get(threadId, docId, preActor.tenantId);
    if (!thread) {
      // Check tenant access cleanly before revealing anything
      requireDocAccess(this.db, docId, preActor, 'read');
      throw Object.assign(new Error('Comment thread not found'), { status: 404, code: 'thread_not_found' });
    }

    const isAuthor = thread.created_by === preActor.userId;
    requireDocAccess(this.db, docId, preActor, 'resolve_comment', { isAuthor });

    const nextStatus = resolved ? 'resolved' : 'open';
    const now = nowIso();
    this.#runTx(() => {
      this.db
        .prepare(
          `UPDATE comment_threads
           SET status = ?, resolved_by = ?, resolved_at = ?
           WHERE thread_id = ? AND doc_id = ? AND tenant_id = ?`,
        )
        .run(
          nextStatus,
          resolved ? preActor.userId : null,
          resolved ? now : null,
          threadId,
          docId,
          preActor.tenantId,
        );
      this.#audit(preActor.tenantId, docId, preActor.userId, `doc.comment.${nextStatus}`, { threadId });
    });

    return this.listComments(preActor, docId).find((t) => t.threadId === threadId);
  }
}
