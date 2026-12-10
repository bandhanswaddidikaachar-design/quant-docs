/**
 * CRDT Vector Clock, Lamport Clock & Deterministic Multi-Format State Reducer.
 *
 * Provides:
 *   - Lamport logical revision monotonicity: next = max(server, client) + 1
 *   - Vector clock causal tracking & merge (element-wise max)
 *   - Deterministic LWW-Element-Set / LWW-Register reduction across doc, sheet,
 *     slide, note, and board formats so concurrent edits converge identically.
 */

import { createHash } from 'node:crypto';

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Hex(value) {
  const input = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(input).digest('hex');
}

export function mergeVectorClocks(left = {}, right = {}) {
  const merged = {};
  for (const [k, v] of Object.entries(left || {})) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) merged[k] = v;
  }
  for (const [k, v] of Object.entries(right || {})) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      merged[k] = Math.max(merged[k] ?? 0, v);
    }
  }
  return merged;
}

export function tickVectorClock(clock = {}, clientId) {
  const next = mergeVectorClocks(clock, {});
  next[clientId] = (next[clientId] ?? 0) + 1;
  return next;
}

export function compareVectorClocks(a = {}, b = {}) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let aLess = false;
  let bLess = false;
  for (const k of keys) {
    const av = a[k] ?? 0;
    const bv = b[k] ?? 0;
    if (av < bv) aLess = true;
    if (bv < av) bLess = true;
  }
  if (!aLess && !bLess) return 'equal';
  if (aLess && !bLess) return 'before';
  if (!aLess && bLess) return 'after';
  return 'concurrent';
}

export function nextLamportRev(serverRev = 0, clientRev = 0) {
  const s = Number.isFinite(Number(serverRev)) ? Number(serverRev) : 0;
  const c = Number.isFinite(Number(clientRev)) ? Number(clientRev) : 0;
  return Math.max(s, c) + 1;
}

function lwwWins(existingRev = -1, existingActor = '', nextRev, nextActor) {
  if (nextRev > existingRev) return true;
  if (nextRev < existingRev) return false;
  return String(nextActor).localeCompare(String(existingActor)) >= 0;
}

export function applyCrdtOp(format, currentState, op, meta) {
  const state = cloneJson(currentState);
  const rev = meta.lamportRev;
  const actor = meta.clientId;

  if (!op || typeof op !== 'object' || typeof op.kind !== 'string') {
    throw Object.assign(new Error('Invalid CRDT operation payload'), { status: 400, code: 'invalid_op' });
  }

  if (op.kind === 'doc_restore') {
    const restored = cloneJson(op.snapshotState);
    if (!restored || typeof restored !== 'object') {
      throw Object.assign(new Error('Invalid restore snapshot state'), { status: 400, code: 'invalid_restore' });
    }
    return restored;
  }

  if (op.kind === 'doc_title_set') {
    if (typeof op.title === 'string' && op.title.trim()) {
      state.title = op.title.trim();
    }
    return state;
  }

  if (format === 'doc' || format === 'note') {
    state.blocks ??= [];
    state.blockOrder ??= state.blocks.map((b) => b.id);
    if (format === 'note') state.tags ??= [];

    if (op.kind === 'doc_block_upsert') {
      const block = op.block;
      if (!block || typeof block.id !== 'string' || !block.id) {
        throw Object.assign(new Error('block.id is required'), { status: 400, code: 'invalid_op' });
      }
      const idx = state.blocks.findIndex((b) => b.id === block.id);
      if (idx === -1) {
        state.blocks.push({ ...cloneJson(block), _rev: rev, _actor: actor });
        if (!state.blockOrder.includes(block.id)) {
          if (typeof op.afterId === 'string' && state.blockOrder.includes(op.afterId)) {
            const afterIdx = state.blockOrder.indexOf(op.afterId);
            state.blockOrder.splice(afterIdx + 1, 0, block.id);
          } else {
            state.blockOrder.push(block.id);
          }
        }
      } else {
        const existing = state.blocks[idx];
        if (lwwWins(existing._rev ?? -1, existing._actor ?? '', rev, actor)) {
          state.blocks[idx] = { ...existing, ...cloneJson(block), _rev: rev, _actor: actor };
        }
      }
      return state;
    }

    if (op.kind === 'doc_block_delete') {
      state.blocks = state.blocks.filter((b) => b.id !== op.blockId);
      state.blockOrder = state.blockOrder.filter((id) => id !== op.blockId);
      return state;
    }

    if (op.kind === 'doc_tag_add' && format === 'note') {
      if (typeof op.tag === 'string' && op.tag.trim() && !state.tags.includes(op.tag.trim())) {
        state.tags.push(op.tag.trim());
      }
      return state;
    }

    if (op.kind === 'doc_tag_remove' && format === 'note') {
      state.tags = state.tags.filter((t) => t !== op.tag);
      return state;
    }
  }

  if (format === 'sheet') {
    state.cells ??= {};
    if (op.kind === 'sheet_cell_set') {
      const ref = String(op.ref || '').toUpperCase().trim();
      if (!/^[A-Z]{1,3}[1-9][0-9]{0,5}$/.test(ref)) {
        throw Object.assign(new Error(`Invalid cell ref: ${op.ref}`), { status: 400, code: 'invalid_cell_ref' });
      }
      const existing = state.cells[ref];
      if (!existing || lwwWins(existing._rev ?? -1, existing._actor ?? '', rev, actor)) {
        if (op.value === null || op.value === undefined || op.value === '') {
          delete state.cells[ref];
        } else {
          state.cells[ref] = { v: String(op.value), _rev: rev, _actor: actor };
        }
      }
      return state;
    }

    if (op.kind === 'sheet_cells_batch' && op.cells && typeof op.cells === 'object') {
      for (const [rawRef, rawVal] of Object.entries(op.cells)) {
        const ref = String(rawRef).toUpperCase().trim();
        if (!/^[A-Z]{1,3}[1-9][0-9]{0,5}$/.test(ref)) continue;
        const existing = state.cells[ref];
        if (!existing || lwwWins(existing._rev ?? -1, existing._actor ?? '', rev, actor)) {
          if (rawVal === null || rawVal === undefined || rawVal === '') {
            delete state.cells[ref];
          } else {
            state.cells[ref] = { v: String(rawVal), _rev: rev, _actor: actor };
          }
        }
      }
      return state;
    }
  }

  if (format === 'slide') {
    state.slides ??= [];
    state.slideOrder ??= state.slides.map((s) => s.id);

    if (op.kind === 'slide_upsert') {
      const slide = op.slide;
      if (!slide || typeof slide.id !== 'string' || !slide.id) {
        throw Object.assign(new Error('slide.id is required'), { status: 400, code: 'invalid_op' });
      }
      const idx = state.slides.findIndex((s) => s.id === slide.id);
      if (idx === -1) {
        state.slides.push({
          ...cloneJson(slide),
          index: state.slides.length,
          _rev: rev,
          _actor: actor,
        });
        if (!state.slideOrder.includes(slide.id)) state.slideOrder.push(slide.id);
      } else {
        const existing = state.slides[idx];
        if (lwwWins(existing._rev ?? -1, existing._actor ?? '', rev, actor)) {
          state.slides[idx] = { ...existing, ...cloneJson(slide), _rev: rev, _actor: actor };
        }
      }
      return state;
    }

    if (op.kind === 'slide_delete') {
      if (state.slides.length > 1) {
        state.slides = state.slides.filter((s) => s.id !== op.slideId);
        state.slideOrder = state.slideOrder.filter((id) => id !== op.slideId);
      }
      return state;
    }
  }

  if (format === 'board') {
    state.elements ??= {};
    state.elementOrder ??= Object.keys(state.elements);

    if (op.kind === 'board_element_upsert') {
      const el = op.element;
      if (!el || typeof el.id !== 'string' || !el.id) {
        throw Object.assign(new Error('element.id is required'), { status: 400, code: 'invalid_op' });
      }
      const existing = state.elements[el.id];
      if (!existing || lwwWins(existing._rev ?? -1, existing._actor ?? '', rev, actor)) {
        state.elements[el.id] = { ...(existing || {}), ...cloneJson(el), _rev: rev, _actor: actor };
        if (!state.elementOrder.includes(el.id)) state.elementOrder.push(el.id);
      }
      return state;
    }

    if (op.kind === 'board_element_delete') {
      delete state.elements[op.elementId];
      state.elementOrder = state.elementOrder.filter((id) => id !== op.elementId);
      return state;
    }
  }

  throw Object.assign(new Error(`Unsupported CRDT op "${op.kind}" for format "${format}"`), {
    status: 400,
    code: 'unsupported_op',
  });
}
