/**
 * SQLite WAL store (node:sqlite) for QuantDocs docs-sync.
 *
 * Durability & immutability:
 *   - PRAGMA journal_mode = WAL; synchronous = FULL; foreign_keys = ON
 *   - crdt_updates is append-only (UPDATE always aborted; DELETE aborted unless
 *     an immutable SHA-256 snapshot already covers that sequence)
 *   - doc_snapshots and doc_audit_log are strictly append-only (UPDATE/DELETE aborted)
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  drive_node_id       TEXT NOT NULL,
  format              TEXT NOT NULL CHECK (format IN ('doc', 'sheet', 'slide', 'note', 'board')),
  engine_id           TEXT NOT NULL,
  title               TEXT NOT NULL,
  owner_id            TEXT NOT NULL,
  lamport_rev         INTEGER NOT NULL DEFAULT 0,
  vector_clock        TEXT NOT NULL DEFAULT '{}',
  current_seq         INTEGER NOT NULL DEFAULT 0,
  latest_snapshot_seq INTEGER NOT NULL DEFAULT 0,
  state_json          TEXT NOT NULL DEFAULT '{}',
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  archived_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_docs_tenant_format
  ON documents (tenant_id, format, updated_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_docs_tenant_drive_node
  ON documents (tenant_id, drive_node_id);

CREATE TABLE IF NOT EXISTS crdt_updates (
  id            TEXT PRIMARY KEY,
  doc_id        TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  base_seq      INTEGER NOT NULL,
  lamport_rev   INTEGER NOT NULL,
  client_id     TEXT NOT NULL,
  vector_clock  TEXT NOT NULL,
  op_type       TEXT NOT NULL,
  op_json       TEXT NOT NULL,
  op_sha256     TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (doc_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_crdt_updates_doc_seq
  ON crdt_updates (tenant_id, doc_id, seq);

CREATE TABLE IF NOT EXISTS doc_snapshots (
  snapshot_id       TEXT PRIMARY KEY,
  doc_id            TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id         TEXT NOT NULL,
  up_to_seq         INTEGER NOT NULL,
  lamport_rev       INTEGER NOT NULL,
  vector_clock      TEXT NOT NULL,
  state_json        TEXT NOT NULL,
  state_sha256      TEXT NOT NULL,
  compacted_updates INTEGER NOT NULL DEFAULT 0,
  label             TEXT,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_snapshots_doc_seq
  ON doc_snapshots (tenant_id, doc_id, up_to_seq);

CREATE TABLE IF NOT EXISTS doc_acl (
  doc_id          TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id       TEXT NOT NULL,
  principal_type  TEXT NOT NULL CHECK (principal_type IN ('user', 'group', 'org')),
  principal_id    TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'commenter', 'viewer')),
  granted_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (doc_id, principal_type, principal_id)
);

CREATE INDEX IF NOT EXISTS idx_doc_acl_principal
  ON doc_acl (tenant_id, principal_type, principal_id);

CREATE TABLE IF NOT EXISTS comment_threads (
  thread_id     TEXT PRIMARY KEY,
  doc_id        TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  anchor_json   TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_by    TEXT NOT NULL,
  resolved_by   TEXT,
  created_at    TEXT NOT NULL,
  resolved_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_comment_threads_doc
  ON comment_threads (tenant_id, doc_id, status, created_at);

CREATE TABLE IF NOT EXISTS comment_messages (
  message_id    TEXT PRIMARY KEY,
  thread_id     TEXT NOT NULL REFERENCES comment_threads(thread_id) ON DELETE CASCADE,
  doc_id        TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  body          TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  author_id     TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comment_messages_thread
  ON comment_messages (tenant_id, thread_id, created_at);

CREATE TABLE IF NOT EXISTS doc_audit_log (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id      TEXT NOT NULL UNIQUE,
  tenant_id     TEXT NOT NULL,
  doc_id        TEXT,
  actor_id      TEXT NOT NULL,
  action        TEXT NOT NULL,
  consent_id    TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_crdt_updates_no_update
BEFORE UPDATE ON crdt_updates
BEGIN
  SELECT RAISE(ABORT, 'crdt_updates is append-only (update denied)');
END;

CREATE TRIGGER IF NOT EXISTS trg_crdt_updates_no_delete_uncompacted
BEFORE DELETE ON crdt_updates
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM doc_snapshots s
      WHERE s.doc_id = OLD.doc_id AND s.up_to_seq >= OLD.seq
    )
    THEN RAISE(ABORT, 'crdt_updates cannot be deleted before snapshot compaction')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_doc_snapshots_no_update
BEFORE UPDATE ON doc_snapshots
BEGIN
  SELECT RAISE(ABORT, 'doc_snapshots is immutable (update denied)');
END;

CREATE TRIGGER IF NOT EXISTS trg_doc_snapshots_no_delete
BEFORE DELETE ON doc_snapshots
BEGIN
  SELECT RAISE(ABORT, 'doc_snapshots is immutable (delete denied)');
END;

CREATE TRIGGER IF NOT EXISTS trg_doc_audit_no_update
BEFORE UPDATE ON doc_audit_log
BEGIN
  SELECT RAISE(ABORT, 'doc_audit_log is append-only (update denied)');
END;

CREATE TRIGGER IF NOT EXISTS trg_doc_audit_no_delete
BEFORE DELETE ON doc_audit_log
BEGIN
  SELECT RAISE(ABORT, 'doc_audit_log is append-only (delete denied)');
END;
`;

export function openDocsStore(dbPath) {
  if (dbPath !== ':memory:' && isAbsolute(dbPath)) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

export function nowIso() {
  return new Date().toISOString();
}
