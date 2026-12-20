# QuantDocs — `quant-docs`

Standalone repository for **QuantDocs** (`docs.quantrinity.in`) — Quantrinity's collaborative Docs, Sheets, Slides, Notes, and Board suite built exclusively on **permissive OSS engines** (ADR-023, ADR-031).

## Architectural Boundaries & License Posture

- **Standalone Repository (ADR-031):** Lives strictly outside `quant-platform` at `C:\antigravity\quant-os\quant-docs`. Zero consumer UI or document engines live inside `quant-platform`.
- **Canonical File Ownership:** Documents link via `driveNodeId` to `QuantDrive` (`quant-drive`) so permissions, folders, and trash never drift.
- **Strictly Permissive Stack (ADR-023):**
  - **Docs & Notes (`.qdoc`, `.qnote`):** `ueberdosis/tiptap` (**MIT**) + `yjs/yjs` (**MIT**) -> progressive graduation target `storytold/wordcraft` (**Apache-2.0**)
  - **Sheets (`.qsheet`):** `dream-num/univer` Core (**Apache-2.0**) -> progressive graduation target `storytold/gridcraft` (**Apache-2.0**)
  - **Slides (`.qslide`):** `dream-num/univer` Slides (**Apache-2.0**) -> progressive graduation target `storytold/deckcraft` (**Apache-2.0**)
  - **PDF (`.pdf`):** `mozilla/pdf.js` (**Apache-2.0**) -> progressive graduation target `storytold/pdfcraft` (**Apache-2.0**, pilots first)
  - **QuantBoard (`.qboard`):** `excalidraw/excalidraw` (**MIT**) + `yjs/yjs` (**MIT**)
- **Hard Bans Enforced by CI (`scripts/license-firewall.mjs`):** `toeverything/AFFiNE` (EE backend), `@blocknote/xl-*` (GPL-3.0), `tldraw` (non-OSI commercial), `@univerjs-pro/*` (commercial), `storytold/artcraft-services` (Fair-Source), `LibreOffice` (GPL-3.0), and any `ee/` / `enterprise/` directory or AGPL/GPL/SSPL/BSL/RSAL dependency.

## Repository Layout

```text
quant-docs/
├── .github/workflows/ci.yml              # QuantOS reusable firewall + docs-sync tests
├── LICENSE                               # MIT
├── NOTICES.txt                           # Permissive upstream attributions & ban notice
├── REPO_MANIFEST.json                    # Ports, domains, upstreams, ArtCraft graduation flags
├── package.json                          # Zero-dependency Node 24 ESM scripts
├── db/
│   └── 001_docs_schema.sql               # PostgreSQL `quant_docs` DDL + strict tenant RLS
├── scripts/
│   └── license-firewall.mjs              # Fail-closed ADR-023 license & EE firewall
├── services/docs-sync/                   # Zero-dependency Node 24 ESM + node:sqlite WAL service
│   ├── package.json
│   ├── src/
│   │   ├── index.mjs                     # HTTP entrypoint (:4290)
│   │   ├── store.mjs                     # node:sqlite WAL + append-only immutability triggers
│   │   ├── engines.mjs                   # Permissive engine registry + ArtCraft WASM flags
│   │   ├── crdt.mjs                      # Vector clock, Lamport clock, multi-format CRDT reducer
│   │   ├── acl.mjs                       # Fail-closed tenant isolation + owner/editor/commenter/viewer
│   │   ├── docs-service.mjs              # Document store, compaction, point-in-time restore, comments
│   │   ├── mcp.mjs                       # /mcp scoped tool contract + ADR-025 Consent Sheet
│   │   └── server.mjs                    # node:http API + static apps/web studio host
│   └── tests/
│       └── docs-sync.test.mjs            # Acceptance suite (node --test)
└── apps/web/                             # Notion/Linear-grade static studio preview
    ├── index.html                        # Docs, Sheets, Slides, Notes, Board + QuantID + Cmd+K
    ├── styles.css                        # Light paper & Obsidian Dark theme tokens
    └── app.mjs                           # Modality switcher, CRDT client, inspector & palette
```

## Quick Start (Node 24+)

Zero `npm install` required (`node:sqlite`, `node:http`, `node:crypto`, `node:test`).

```bash
# Run the docs-sync & license firewall acceptance suite
node --test services/docs-sync/tests/docs-sync.test.mjs

# Run the standalone License & EE Firewall
node scripts/license-firewall.mjs

# Start the local docs-sync server + QuantDocs studio UI (http://127.0.0.1:4290)
node services/docs-sync/src/index.mjs
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `QUANT_DOCS_PORT` | `4290` | Listen port (`REPO_MANIFEST.json` `docsSync`) |
| `QUANT_DOCS_BIND` | `127.0.0.1` | Bind address |
| `QUANT_DOCS_DB_PATH` | `.data/quant-docs.db` | SQLite WAL file path |
| `QUANT_DOCS_COMPACT_EVERY` | `50` | Auto-compaction delta threshold (`0` disables auto) |
| `ARTCRAFT_WORDCRAFT_ENABLED` | `false` | Feature flag for WordCraft WASM graduation |
| `ARTCRAFT_GRIDCRAFT_ENABLED` | `false` | Feature flag for GridCraft WASM graduation |
| `ARTCRAFT_DECKCRAFT_ENABLED` | `false` | Feature flag for DeckCraft WASM graduation |
| `ARTCRAFT_PDFCRAFT_ENABLED` | `false` | Feature flag for PdfCraft WASM graduation |
| `QUANTID_ISSUER` | `https://id.quantmail.in/oidc` | QuantID OIDC issuer (discovery + JWKS) |
| `QUANTID_CLIENT_ID` | â€” (**required**) | Accepted JWT `aud` value(s), comma-separated; protected routes fail closed without it |
| `QUANTID_ALLOWED_ALGS` | `ES256,RS256` | JWT algorithm allowlist intersected with IdP discovery |
| `QUANTID_CLOCK_TOLERANCE_SEC` | `30` | Allowed clock skew for `exp`/`nbf`/`iat` |
| `QUANTID_COOKIE_NAME` | â€” | Optional cookie fallback if an app session cookie is configured |

### Authentication

All `/v1/*` (including `/v1/engines`) and `/mcp` routes require a verified QuantID
bearer JWT (`Authorization: Bearer <token>`). Identity (`tenantId`, `userId`, `groups`,
`scopes`) is derived only from verified claims (`sub`, `email` domain or
`tenant_id`/`org_id`, `groups`, `scope`). Raw `x-quant-*` identity headers are ignored.
Missing or invalid tokens return `401 {"error":"unauthorized"}`. Public: `GET /healthz`,
`GET /readyz`, and the static studio shell (`/`, `/styles.css`, `/app.mjs`).

## Port Allocation & Rollback

- **Ports (`REPO_MANIFEST.json`):** `web: 3014`, `docsSync: 4290`
- **Postgres Schema:** `db/001_docs_schema.sql` (`quant_docs` schema with `FORCE ROW LEVEL SECURITY` on `app.current_tenant`)
- **Rollback:** Point-in-time document rollback (`POST /v1/docs/:id/restore`) appends a forward-moving `doc_restore` revision from a SHA-256 verified snapshot without mutating append-only WAL history.
