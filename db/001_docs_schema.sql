-- QuantDocs PostgreSQL Schema (001_docs_schema.sql)
-- Standalone schema `quant_docs` with strict fail-closed tenant RLS (ADR-031, ADR-025).
-- Mirrors the runtime SQLite WAL contract in services/docs-sync/src/store.mjs.

CREATE SCHEMA IF NOT EXISTS quant_docs;

CREATE TABLE IF NOT EXISTS quant_docs.documents (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  drive_node_id       TEXT NOT NULL,
  format              TEXT NOT NULL CHECK (format IN ('doc', 'sheet', 'slide', 'note', 'board')),
  engine_id           TEXT NOT NULL,
  title               TEXT NOT NULL,
  owner_id            TEXT NOT NULL,
  lamport_rev         BIGINT NOT NULL DEFAULT 0,
  vector_clock        JSONB NOT NULL DEFAULT '{}'::jsonb,
  current_seq         BIGINT NOT NULL DEFAULT 0,
  latest_snapshot_seq BIGINT NOT NULL DEFAULT 0,
  state_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_quant_docs_tenant_format
  ON quant_docs.documents (tenant_id, format, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_quant_docs_tenant_drive_node
  ON quant_docs.documents (tenant_id, drive_node_id);

CREATE TABLE IF NOT EXISTS quant_docs.crdt_updates (
  id            TEXT PRIMARY KEY,
  doc_id        TEXT NOT NULL REFERENCES quant_docs.documents(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  seq           BIGINT NOT NULL,
  base_seq      BIGINT NOT NULL,
  lamport_rev   BIGINT NOT NULL,
  client_id     TEXT NOT NULL,
  vector_clock  JSONB NOT NULL,
  op_type       TEXT NOT NULL,
  op_json       JSONB NOT NULL,
  op_sha256     TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (doc_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_quant_docs_updates_doc_seq
  ON quant_docs.crdt_updates (tenant_id, doc_id, seq ASC);

CREATE TABLE IF NOT EXISTS quant_docs.doc_snapshots (
  snapshot_id       TEXT PRIMARY KEY,
  doc_id            TEXT NOT NULL REFERENCES quant_docs.documents(id) ON DELETE CASCADE,
  tenant_id         TEXT NOT NULL,
  up_to_seq         BIGINT NOT NULL,
  lamport_rev       BIGINT NOT NULL,
  vector_clock      JSONB NOT NULL,
  state_json        JSONB NOT NULL,
  state_sha256      TEXT NOT NULL,
  compacted_updates BIGINT NOT NULL DEFAULT 0,
  label             TEXT,
  created_by        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_docs_snapshots_doc_seq
  ON quant_docs.doc_snapshots (tenant_id, doc_id, up_to_seq DESC);

CREATE TABLE IF NOT EXISTS quant_docs.doc_acl (
  doc_id          TEXT NOT NULL REFERENCES quant_docs.documents(id) ON DELETE CASCADE,
  tenant_id       TEXT NOT NULL,
  principal_type  TEXT NOT NULL CHECK (principal_type IN ('user', 'group', 'org')),
  principal_id    TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'commenter', 'viewer')),
  granted_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, principal_type, principal_id)
);

CREATE INDEX IF NOT EXISTS idx_quant_docs_acl_principal
  ON quant_docs.doc_acl (tenant_id, principal_type, principal_id);

CREATE TABLE IF NOT EXISTS quant_docs.comment_threads (
  thread_id     TEXT PRIMARY KEY,
  doc_id        TEXT NOT NULL REFERENCES quant_docs.documents(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  anchor_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_by    TEXT NOT NULL,
  resolved_by   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_quant_docs_threads_doc
  ON quant_docs.comment_threads (tenant_id, doc_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS quant_docs.comment_messages (
  message_id    TEXT PRIMARY KEY,
  thread_id     TEXT NOT NULL REFERENCES quant_docs.comment_threads(thread_id) ON DELETE CASCADE,
  doc_id        TEXT NOT NULL REFERENCES quant_docs.documents(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  body          TEXT NOT NULL,
  mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  author_id     TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_docs.doc_audit_log (
  audit_id        TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  doc_id          TEXT,
  actor_id        TEXT NOT NULL,
  action          TEXT NOT NULL,
  consent_id      TEXT,
  metadata_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION quant_docs.deny_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'quant_docs append-only table cannot be modified or deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_doc_audit_no_update ON quant_docs.doc_audit_log;
CREATE TRIGGER trg_doc_audit_no_update
  BEFORE UPDATE OR DELETE ON quant_docs.doc_audit_log
  FOR EACH ROW EXECUTE FUNCTION quant_docs.deny_append_only_mutation();

-- Strict fail-closed Tenant Row-Level Security
ALTER TABLE quant_docs.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.documents FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.crdt_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.crdt_updates FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.doc_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.doc_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.doc_acl ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.doc_acl FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.comment_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.comment_threads FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.comment_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.comment_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.doc_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_docs.doc_audit_log FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'documents',
    'crdt_updates',
    'doc_snapshots',
    'doc_acl',
    'comment_threads',
    'comment_messages',
    'doc_audit_log'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON quant_docs.%I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON quant_docs.%I USING (tenant_id = current_setting(''app.current_tenant'', true)) WITH CHECK (tenant_id = current_setting(''app.current_tenant'', true))',
      tbl
    );
  END LOOP;
END;
$$;
