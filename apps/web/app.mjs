/**
 * QuantDocs Studio Client (`apps/web/app.mjs`)
 *
 * Switches cleanly across Docs, Sheets, Slides, Notes, and Board canvases,
 * wired to `services/docs-sync` (/v1/docs/*), QuantID Switcher, and Cmd+K palette.
 */

const FORMAT_META = {
  doc: { ext: '.qdoc', engine: 'Tiptap + Yjs · MIT', label: 'Docs' },
  sheet: { ext: '.qsheet', engine: 'Univer Core · Apache-2.0', label: 'Sheets' },
  slide: { ext: '.qslide', engine: 'Univer Slides · Apache-2.0', label: 'Slides' },
  note: { ext: '.qnote', engine: 'Tiptap + Yjs · MIT', label: 'Notes' },
  board: { ext: '.qboard', engine: 'Excalidraw + Yjs · MIT', label: 'Board' },
};

const state = {
  tenantId: 'org_acme',
  userId: 'alice',
  scopes: 'docs.read docs.comment docs.write',
  docs: [],
  activeDoc: null,
  activeFormat: 'doc',
  activeCell: 'A1',
  activeSlideIdx: 0,
  boardTool: 'select',
  dragElementId: null,
  snapshots: [],
  comments: [],
  acl: [],
  engines: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-quant-tenant': state.tenantId,
      'x-quant-user': state.userId,
      'x-quant-scopes': state.scopes,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function ensureSeedDocs() {
  const { documents } = await api('/v1/docs');
  state.docs = documents;
  if (documents.length === 0 && state.userId === 'alice') {
    const seeds = [
      { format: 'doc', title: 'Q4 Sovereign Architecture' },
      { format: 'sheet', title: 'Unit Economics FY27' },
      { format: 'slide', title: 'QuantDocs Roadmap Deck' },
      { format: 'note', title: 'Standup Notes' },
      { format: 'board', title: 'CRDT Sync Topology' },
    ];
    for (const seed of seeds) {
      await api('/v1/docs', { method: 'POST', body: JSON.stringify(seed) });
    }
    const refreshed = await api('/v1/docs');
    state.docs = refreshed.documents;
  }
}

async function selectDocument(docId) {
  const { document } = await api(`/v1/docs/${encodeURIComponent(docId)}`);
  state.activeDoc = document;
  state.activeFormat = document.format;
  state.activeSlideIdx = 0;
  await Promise.all([refreshInspectorData(), refreshEngines()]);
  render();
}

async function switchFormat(format) {
  state.activeFormat = format;
  const existing = state.docs.find((d) => d.format === format);
  if (existing) {
    await selectDocument(existing.id);
    return;
  }
  const titleMap = {
    doc: 'Untitled Document',
    sheet: 'Untitled Sheet',
    slide: 'Untitled Deck',
    note: 'Quick Note',
    board: 'Untitled Board',
  };
  const { document } = await api('/v1/docs', {
    method: 'POST',
    body: JSON.stringify({ format, title: titleMap[format] }),
  });
  state.docs.unshift(document);
  await selectDocument(document.id);
}

async function appendOp(op) {
  if (!state.activeDoc) return;
  try {
    const res = await api(`/v1/docs/${encodeURIComponent(state.activeDoc.id)}/updates`, {
      method: 'POST',
      body: JSON.stringify({ mergeMode: 'crdt', op }),
    });
    state.activeDoc.state = res.state;
    state.activeDoc.title = res.title;
    state.activeDoc.currentSeq = res.seq;
    state.activeDoc.lamportRev = res.lamportRev;
    state.activeDoc.vectorClock = res.vectorClock;
    const idx = state.docs.findIndex((d) => d.id === state.activeDoc.id);
    if (idx !== -1) state.docs[idx] = { ...state.docs[idx], ...state.activeDoc };
    renderHeader();
    renderSidebar();
  } catch (err) {
    showToast(`Write blocked: ${err.message}`);
  }
}

async function refreshInspectorData() {
  if (!state.activeDoc) return;
  const id = encodeURIComponent(state.activeDoc.id);
  const [snaps, threads, acl] = await Promise.all([
    api(`/v1/docs/${id}/snapshots`),
    api(`/v1/docs/${id}/comments`),
    api(`/v1/docs/${id}/acl`),
  ]);
  state.snapshots = snaps.snapshots || [];
  state.comments = threads.threads || [];
  state.acl = acl.acl || [];
}

async function refreshEngines() {
  if (state.engines) return;
  state.engines = await api('/v1/engines');
}

function evalFormula(raw, cells) {
  const s = String(raw ?? '');
  if (!s.startsWith('=')) return s;
  const sumMatch = /^=SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/i.exec(s.trim());
  if (sumMatch) {
    const colStart = sumMatch[1].toUpperCase().charCodeAt(0);
    const rowStart = Number(sumMatch[2]);
    const colEnd = sumMatch[3].toUpperCase().charCodeAt(0);
    const rowEnd = Number(sumMatch[4]);
    let total = 0;
    for (let c = Math.min(colStart, colEnd); c <= Math.max(colStart, colEnd); c += 1) {
      for (let r = Math.min(rowStart, rowEnd); r <= Math.max(rowStart, rowEnd); r += 1) {
        const ref = `${String.fromCharCode(c)}${r}`;
        const n = Number(cells[ref]?.v ?? 0);
        if (Number.isFinite(n)) total += n;
      }
    }
    return String(total);
  }
  return s;
}

function renderSidebar() {
  const list = $('doc-list');
  list.replaceChildren();
  for (const doc of state.docs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `doc-item${state.activeDoc?.id === doc.id ? ' active' : ''}`;
    btn.addEventListener('click', () => selectDocument(doc.id));

    const title = document.createElement('span');
    title.className = 'doc-item-title';
    title.textContent = doc.title;

    const tag = document.createElement('span');
    tag.className = 'doc-item-tag';
    tag.textContent = FORMAT_META[doc.format]?.ext || doc.format;

    btn.append(title, tag);
    list.append(btn);
  }
}

function renderHeader() {
  const fmt = state.activeDoc?.format || state.activeFormat;
  const meta = FORMAT_META[fmt] || FORMAT_META.doc;
  $('active-format-pill').textContent = meta.ext;
  $('doc-title-input').value = state.activeDoc?.title || 'No document selected';
  $('sync-pill').textContent = state.activeDoc
    ? `seq ${state.activeDoc.currentSeq} · rev ${state.activeDoc.lamportRev}`
    : 'offline';
  $('engine-badge-text').textContent = meta.engine;
  for (const el of document.querySelectorAll('[data-engine-label]')) {
    el.textContent = `${state.activeDoc?.engineId || meta.engine}`;
  }
  for (const btn of document.querySelectorAll('.mod-tab')) {
    btn.classList.toggle('active', btn.dataset.format === fmt);
  }
  $('quantid-user').textContent = state.userId;
  $('quantid-tenant').textContent = state.tenantId;
  $('quantid-avatar').textContent = state.userId.slice(0, 1).toUpperCase();
}

function renderDocOrNoteSurface() {
  const doc = state.activeDoc;
  if (!doc) return;
  const isNote = doc.format === 'note';
  $('note-tags-bar').hidden = !isNote;
  if (isNote) {
    const tagsEl = $('note-tags-list');
    tagsEl.replaceChildren();
    for (const t of doc.state.tags || []) {
      const chip = document.createElement('span');
      chip.className = 'note-tag';
      chip.textContent = `#${t}`;
      tagsEl.append(chip);
    }
  }

  const container = $('doc-blocks');
  container.replaceChildren();
  const blocks = doc.state.blocks || [];
  for (const block of blocks) {
    const row = document.createElement('div');
    row.className = 'doc-block-row';

    if (block.type === 'checklist') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(block.checked);
      cb.addEventListener('change', () =>
        appendOp({ kind: 'doc_block_upsert', block: { ...block, checked: cb.checked } }),
      );
      row.append(cb);
    }

    const input = document.createElement('textarea');
    input.rows = block.type === 'heading' ? 1 : 2;
    input.className = `doc-block-input ${
      block.type === 'heading' ? (block.level === 1 ? 'h1' : 'h2') : 'para'
    }`;
    input.value = block.text || '';
    input.addEventListener('change', () =>
      appendOp({ kind: 'doc_block_upsert', block: { ...block, text: input.value } }),
    );
    row.append(input);
    container.append(row);
  }
}

function renderSheetSurface() {
  const doc = state.activeDoc;
  if (!doc) return;
  const cells = doc.state.cells || {};
  const cols = ['A', 'B', 'C', 'D', 'E', 'F'];
  const rows = 10;

  $('sheet-active-ref').textContent = state.activeCell;
  $('sheet-formula-input').value = cells[state.activeCell]?.v ?? '';

  const table = $('sheet-grid');
  table.replaceChildren();

  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  const corner = document.createElement('th');
  corner.className = 'row-hdr';
  htr.append(corner);
  for (const c of cols) {
    const th = document.createElement('th');
    th.textContent = c;
    htr.append(th);
  }
  thead.append(htr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (let r = 1; r <= rows; r += 1) {
    const tr = document.createElement('tr');
    const rh = document.createElement('th');
    rh.className = 'row-hdr';
    rh.textContent = String(r);
    tr.append(rh);
    for (const c of cols) {
      const ref = `${c}${r}`;
      const td = document.createElement('td');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sheet-cell-btn${state.activeCell === ref ? ' selected' : ''}`;
      btn.textContent = evalFormula(cells[ref]?.v ?? '', cells);
      btn.addEventListener('click', () => {
        state.activeCell = ref;
        renderSheetSurface();
      });
      td.append(btn);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
}

function renderSlidesSurface() {
  const doc = state.activeDoc;
  if (!doc) return;
  const slides = doc.state.slides || [];
  if (state.activeSlideIdx >= slides.length) state.activeSlideIdx = 0;
  const active = slides[state.activeSlideIdx] || slides[0];

  const thumbs = $('slide-thumbs');
  thumbs.replaceChildren();
  slides.forEach((s, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `slide-thumb${idx === state.activeSlideIdx ? ' active' : ''}`;
    const num = document.createElement('small');
    num.textContent = `Slide ${idx + 1}`;
    const title = document.createElement('span');
    title.textContent = s.heading || 'Untitled';
    btn.append(num, title);
    btn.addEventListener('click', () => {
      state.activeSlideIdx = idx;
      renderSlidesSurface();
    });
    thumbs.append(btn);
  });

  if (active) {
    $('slide-heading-input').value = active.heading || '';
    $('slide-body-input').value = active.body || '';
    $('slide-notes-input').value = active.notes || '';
  }
}

function renderBoardSurface() {
  const doc = state.activeDoc;
  if (!doc) return;
  const svg = $('board-svg');
  svg.replaceChildren();
  const ns = 'http://www.w3.org/2000/svg';
  const elements = Object.values(doc.state.elements || {});

  for (const el of elements) {
    const g = document.createElementNS(ns, 'g');
    g.style.cursor = 'grab';

    if (el.kind === 'arrow') {
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', String(el.x));
      line.setAttribute('y1', String(el.y));
      line.setAttribute('x2', String(el.x + (el.w || 90)));
      line.setAttribute('y2', String(el.y + (el.h || 0)));
      line.setAttribute('stroke', el.stroke || '#475569');
      line.setAttribute('stroke-width', '2.5');
      g.append(line);
    } else if (el.kind === 'diamond') {
      const w = el.w || 130;
      const h = el.h || 84;
      const poly = document.createElementNS(ns, 'polygon');
      const cx = el.x + w / 2;
      const cy = el.y + h / 2;
      poly.setAttribute('points', `${cx},${el.y} ${el.x + w},${cy} ${cx},${el.y + h} ${el.x},${cy}`);
      poly.setAttribute('fill', el.fill || '#fef3c7');
      poly.setAttribute('stroke', el.stroke || '#d97706');
      poly.setAttribute('stroke-width', '2');
      g.append(poly);
    } else {
      const rect = document.createElementNS(ns, 'rect');
      rect.setAttribute('x', String(el.x));
      rect.setAttribute('y', String(el.y));
      rect.setAttribute('width', String(el.w || 160));
      rect.setAttribute('height', String(el.h || 80));
      rect.setAttribute('rx', el.kind === 'sticky' ? '4' : '10');
      rect.setAttribute('fill', el.fill || (el.kind === 'sticky' ? '#fef9c3' : '#eff6ff'));
      rect.setAttribute('stroke', el.stroke || (el.kind === 'sticky' ? '#eab308' : '#2563eb'));
      rect.setAttribute('stroke-width', '2');
      g.append(rect);
    }

    if (el.text) {
      const txt = document.createElementNS(ns, 'text');
      txt.setAttribute('x', String(el.x + (el.w || 140) / 2));
      txt.setAttribute('y', String(el.y + (el.h || 70) / 2 + 4));
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('font-size', '12.5');
      txt.setAttribute('fill', '#111827');
      txt.textContent = el.text;
      g.append(txt);
    }

    g.addEventListener('mousedown', (evt) => {
      if (state.boardTool !== 'select') return;
      evt.stopPropagation();
      state.dragElementId = el.id;
    });
    svg.append(g);
  }
}

function renderInspector() {
  const commentsEl = $('comments-list');
  commentsEl.replaceChildren();
  for (const thr of state.comments) {
    const card = document.createElement('div');
    card.className = 'card-item';
    const top = document.createElement('div');
    top.className = 'card-row';
    const author = document.createElement('strong');
    author.textContent = `${thr.createdBy} · ${thr.status}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-btn';
    btn.textContent = thr.status === 'open' ? 'Resolve' : 'Reopen';
    btn.addEventListener('click', async () => {
      const action = thr.status === 'open' ? 'resolve' : 'reopen';
      await api(`/v1/docs/${encodeURIComponent(state.activeDoc.id)}/comments/${encodeURIComponent(thr.threadId)}/${action}`, {
        method: 'POST',
        body: '{}',
      });
      await refreshInspectorData();
      renderInspector();
    });
    top.append(author, btn);
    card.append(top);
    for (const msg of thr.messages) {
      const p = document.createElement('div');
      p.textContent = `${msg.authorId}: ${msg.body}`;
      card.append(p);
    }
    commentsEl.append(card);
  }

  const snapsEl = $('snapshots-list');
  snapsEl.replaceChildren();
  for (const snap of state.snapshots) {
    const card = document.createElement('div');
    card.className = 'card-item';
    const top = document.createElement('div');
    top.className = 'card-row';
    const label = document.createElement('strong');
    label.textContent = `${snap.label || 'snapshot'} (seq ${snap.upToSeq})`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-btn';
    btn.textContent = 'Restore';
    btn.addEventListener('click', async () => {
      await api(`/v1/docs/${encodeURIComponent(state.activeDoc.id)}/restore`, {
        method: 'POST',
        body: JSON.stringify({ snapshotId: snap.snapshotId }),
      });
      showToast(`Restored to seq ${snap.upToSeq}`);
      await selectDocument(state.activeDoc.id);
    });
    top.append(label, btn);
    const meta = document.createElement('div');
    meta.className = 'mono';
    meta.textContent = `sha256: ${snap.stateSha256.slice(0, 14)}… · rev ${snap.lamportRev}`;
    card.append(top, meta);
    snapsEl.append(card);
  }

  const aclEl = $('acl-list');
  aclEl.replaceChildren();
  for (const entry of state.acl) {
    const card = document.createElement('div');
    card.className = 'card-item';
    const row = document.createElement('div');
    row.className = 'card-row';
    row.textContent = `${entry.principalType}:${entry.principalId}`;
    const role = document.createElement('span');
    role.className = 'doc-item-tag';
    role.textContent = entry.role;
    row.append(role);
    card.append(row);
    aclEl.append(card);
  }

  const engEl = $('engine-matrix-list');
  engEl.replaceChildren();
  for (const mod of state.engines?.modalities || []) {
    const card = document.createElement('div');
    card.className = 'card-item';
    const top = document.createElement('strong');
    top.textContent = `${mod.extension} · ${mod.active.engineId} (${mod.active.license})`;
    const sub = document.createElement('span');
    sub.className = 'mono';
    sub.textContent = `Graduation: ${mod.graduationContract.targetEngineId} (${mod.active.graduated ? 'ACTIVE' : 'GATED'})`;
    card.append(top, sub);
    engEl.append(card);
  }
}

function render() {
  renderSidebar();
  renderHeader();
  const fmt = state.activeDoc?.format || state.activeFormat;
  $('surface-doc').hidden = !(fmt === 'doc' || fmt === 'note');
  $('surface-sheet').hidden = fmt !== 'sheet';
  $('surface-slide').hidden = fmt !== 'slide';
  $('surface-board').hidden = fmt !== 'board';

  if (fmt === 'doc' || fmt === 'note') renderDocOrNoteSurface();
  if (fmt === 'sheet') renderSheetSurface();
  if (fmt === 'slide') renderSlidesSurface();
  if (fmt === 'board') renderBoardSurface();
  renderInspector();
}

function openCmdPalette() {
  const dlg = $('cmd-dialog');
  $('cmd-input').value = '';
  renderCmdResults('');
  dlg.showModal();
  $('cmd-input').focus();
}

function renderCmdResults(query) {
  const q = query.trim().toLowerCase();
  const commands = [
    ...['doc', 'sheet', 'slide', 'note', 'board'].map((fmt) => ({
      label: `Switch to ${FORMAT_META[fmt].label} (${FORMAT_META[fmt].ext})`,
      hint: FORMAT_META[fmt].engine,
      run: () => switchFormat(fmt),
    })),
    ...state.docs.map((d) => ({
      label: `Open: ${d.title}`,
      hint: FORMAT_META[d.format]?.ext || d.format,
      run: () => selectDocument(d.id),
    })),
    {
      label: 'Create Snapshot / Compact WAL Deltas',
      hint: 'SHA-256 checkpoint',
      run: () => $('compact-btn').click(),
    },
    {
      label: 'Switch QuantID Tenant / User',
      hint: `${state.userId}@${state.tenantId}`,
      run: () => $('quantid-dialog').showModal(),
    },
    {
      label: 'Toggle Light / Obsidian Dark Theme',
      hint: 'Theme',
      run: () => $('theme-toggle').click(),
    },
  ].filter((item) => !q || `${item.label} ${item.hint}`.toLowerCase().includes(q));

  const box = $('cmd-results');
  box.replaceChildren();
  for (const cmd of commands) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cmd-row';
    const left = document.createElement('span');
    left.textContent = cmd.label;
    const right = document.createElement('span');
    right.className = 'mono';
    right.textContent = cmd.hint;
    btn.append(left, right);
    btn.addEventListener('click', () => {
      $('cmd-dialog').close();
      cmd.run();
    });
    box.append(btn);
  }
}

function wireEvents() {
  $('theme-toggle').addEventListener('click', () => {
    const html = document.documentElement;
    html.dataset.theme = html.dataset.theme === 'dark' ? 'light' : 'dark';
  });

  for (const btn of document.querySelectorAll('[data-new-format]')) {
    btn.addEventListener('click', async () => {
      const format = btn.dataset.newFormat;
      const { document } = await api('/v1/docs', {
        method: 'POST',
        body: JSON.stringify({ format, title: `New ${FORMAT_META[format].label}` }),
      });
      state.docs.unshift(document);
      await selectDocument(document.id);
    });
  }

  for (const btn of document.querySelectorAll('.mod-tab')) {
    btn.addEventListener('click', () => switchFormat(btn.dataset.format));
  }

  $('doc-title-input').addEventListener('change', (e) => {
    appendOp({ kind: 'doc_title_set', title: e.target.value });
  });

  $('doc-add-heading').addEventListener('click', () =>
    appendOp({ kind: 'doc_block_upsert', block: { id: `blk_${Date.now()}`, type: 'heading', level: 2, text: 'Section Heading' } }),
  );
  $('doc-add-para').addEventListener('click', () =>
    appendOp({ kind: 'doc_block_upsert', block: { id: `blk_${Date.now()}`, type: 'paragraph', text: 'New paragraph block...' } }),
  );
  $('doc-add-check').addEventListener('click', () =>
    appendOp({ kind: 'doc_block_upsert', block: { id: `blk_${Date.now()}`, type: 'checklist', checked: false, text: 'Action item' } }),
  );
  $('note-add-tag').addEventListener('click', () =>
    appendOp({ kind: 'doc_tag_add', tag: `tag-${(state.activeDoc?.state?.tags?.length || 0) + 1}` }),
  );

  $('sheet-apply-btn').addEventListener('click', () => {
    appendOp({ kind: 'sheet_cell_set', ref: state.activeCell, value: $('sheet-formula-input').value });
  });

  const saveSlide = () => {
    const slides = state.activeDoc?.state?.slides || [];
    const active = slides[state.activeSlideIdx];
    if (!active) return;
    appendOp({
      kind: 'slide_upsert',
      slide: {
        ...active,
        heading: $('slide-heading-input').value,
        body: $('slide-body-input').value,
        notes: $('slide-notes-input').value,
      },
    });
  };
  $('slide-heading-input').addEventListener('change', saveSlide);
  $('slide-body-input').addEventListener('change', saveSlide);
  $('slide-notes-input').addEventListener('change', saveSlide);
  $('slide-add-btn').addEventListener('click', () => {
    const count = (state.activeDoc?.state?.slides?.length || 0) + 1;
    appendOp({
      kind: 'slide_upsert',
      slide: { id: `sld_${Date.now()}`, layout: 'content', heading: `Slide ${count}`, body: 'Key takeaway...', notes: '' },
    });
  });

  for (const btn of document.querySelectorAll('[data-board-tool]')) {
    btn.addEventListener('click', () => {
      state.boardTool = btn.dataset.boardTool;
      for (const b of document.querySelectorAll('[data-board-tool]')) {
        b.classList.toggle('active', b === btn);
      }
    });
  }

  $('board-svg').addEventListener('click', (evt) => {
    if (state.boardTool === 'select') return;
    const rect = evt.currentTarget.getBoundingClientRect();
    const x = Math.round(((evt.clientX - rect.left) / rect.width) * 920);
    const y = Math.round(((evt.clientY - rect.top) / rect.height) * 480);
    appendOp({
      kind: 'board_element_upsert',
      element: {
        id: `el_${Date.now()}`,
        kind: state.boardTool,
        x,
        y,
        w: state.boardTool === 'arrow' ? 110 : 150,
        h: state.boardTool === 'arrow' ? 0 : 76,
        text: state.boardTool === 'sticky' ? 'Sticky note' : state.boardTool.toUpperCase(),
      },
    });
  });

  $('board-svg').addEventListener('mouseup', (evt) => {
    if (!state.dragElementId || !state.activeDoc) return;
    const el = state.activeDoc.state.elements?.[state.dragElementId];
    state.dragElementId = null;
    if (!el) return;
    const rect = evt.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.round(((evt.clientX - rect.left) / rect.width) * 920 - (el.w || 120) / 2));
    const y = Math.max(0, Math.round(((evt.clientY - rect.top) / rect.height) * 480 - (el.h || 60) / 2));
    appendOp({ kind: 'board_element_upsert', element: { ...el, x, y } });
  });

  $('compact-btn').addEventListener('click', async () => {
    if (!state.activeDoc) return;
    const { snapshot } = await api(`/v1/docs/${encodeURIComponent(state.activeDoc.id)}/compact`, {
      method: 'POST',
      body: '{}',
    });
    showToast(`Compacted ${snapshot.prunedDeltas} deltas at seq ${snapshot.upToSeq}`);
    await selectDocument(state.activeDoc.id);
  });

  for (const tab of document.querySelectorAll('.insp-tab')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('.insp-tab')) t.classList.toggle('active', t === tab);
      $('pane-comments').hidden = tab.dataset.insp !== 'comments';
      $('pane-versions').hidden = tab.dataset.insp !== 'versions';
      $('pane-acl').hidden = tab.dataset.insp !== 'acl';
    });
  }

  $('comment-form').addEventListener('submit', async (evt) => {
    evt.preventDefault();
    const body = $('comment-input').value.trim();
    if (!body || !state.activeDoc) return;
    try {
      await api(`/v1/docs/${encodeURIComponent(state.activeDoc.id)}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body, anchor: { format: state.activeDoc.format } }),
      });
      $('comment-input').value = '';
      await refreshInspectorData();
      renderInspector();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('acl-form').addEventListener('submit', async (evt) => {
    evt.preventDefault();
    const principalId = $('acl-user-input').value.trim();
    const role = $('acl-role-select').value;
    if (!principalId || !state.activeDoc) return;
    try {
      await api(`/v1/docs/${encodeURIComponent(state.activeDoc.id)}/acl`, {
        method: 'POST',
        body: JSON.stringify({ principalType: 'user', principalId, role }),
      });
      $('acl-user-input').value = '';
      await refreshInspectorData();
      renderInspector();
      showToast(`Granted ${role} to ${principalId}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('cmd-trigger').addEventListener('click', openCmdPalette);
  $('cmd-input').addEventListener('input', (e) => renderCmdResults(e.target.value));
  window.addEventListener('keydown', (evt) => {
    if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === 'k') {
      evt.preventDefault();
      if ($('cmd-dialog').open) $('cmd-dialog').close();
      else openCmdPalette();
    }
  });

  $('quantid-btn').addEventListener('click', () => {
    $('switch-tenant').value = state.tenantId;
    $('switch-user').value = state.userId;
    $('quantid-dialog').showModal();
  });
  $('quantid-close').addEventListener('click', () => $('quantid-dialog').close());
  $('quantid-apply-btn').addEventListener('click', async () => {
    state.tenantId = $('switch-tenant').value;
    state.userId = $('switch-user').value;
    $('quantid-dialog').close();
    await ensureSeedDocs();
    if (state.docs[0]) await selectDocument(state.docs[0].id);
    else {
      state.activeDoc = null;
      state.snapshots = [];
      state.comments = [];
      state.acl = [];
      render();
    }
    showToast(`QuantID switched to ${state.userId}@${state.tenantId}`);
  });
  $('quantid-oidc-btn').addEventListener('click', () => {
    showToast('QuantID OIDC PKCE hook ready (quant-mail issuer)');
  });
}

async function boot() {
  wireEvents();
  try {
    await ensureSeedDocs();
    if (state.docs[0]) {
      await selectDocument(state.docs[0].id);
    } else {
      render();
    }
  } catch (err) {
    showToast(`Studio offline preview: ${err.message}`);
    render();
  }
}

boot();
