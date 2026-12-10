/**
 * Permissive Document Engine Registry & ArtCraft Rust/WASM Progressive Graduation Contract.
 *
 * Strictly permissive engines only (MIT / Apache-2.0):
 *   - doc / note : Tiptap + Yjs (MIT)         -> graduation: WordCraft (Apache-2.0)
 *   - sheet      : Univer Core (Apache-2.0)   -> graduation: GridCraft (Apache-2.0)
 *   - slide      : Univer Slides (Apache-2.0) -> graduation: DeckCraft (Apache-2.0)
 *   - board      : Excalidraw + Yjs (MIT)     -> permanent primary (MIT)
 *   - pdf        : PDF.js (Apache-2.0)        -> graduation: PdfCraft (Apache-2.0, pilot first)
 */

export const SUPPORTED_FORMATS = Object.freeze(['doc', 'sheet', 'slide', 'note', 'board']);

export const ENGINE_CATALOG = Object.freeze({
  doc: {
    format: 'doc',
    extension: '.qdoc',
    primaryEngine: {
      id: 'tiptap-yjs',
      upstream: 'ueberdosis/tiptap + yjs/yjs',
      license: 'MIT',
      pattern: 'PINNED-LIB',
    },
    graduationContract: {
      targetEngineId: 'wordcraft-wasm',
      upstream: 'storytold/wordcraft',
      license: 'Apache-2.0',
      pattern: 'SOFT-FORK',
      featureFlag: 'ARTCRAFT_WORDCRAFT_ENABLED',
      defaultEnabled: false,
      gates: [
        'pagination-fidelity',
        'track-changes-comments',
        'docx-lossless-roundtrip',
        'cold-open-lte-150ms',
        'zero-upstream-trademarks',
      ],
    },
  },
  sheet: {
    format: 'sheet',
    extension: '.qsheet',
    primaryEngine: {
      id: 'univer-core',
      upstream: 'dream-num/univer',
      license: 'Apache-2.0',
      pattern: 'PINNED-LIB',
    },
    graduationContract: {
      targetEngineId: 'gridcraft-wasm',
      upstream: 'storytold/gridcraft',
      license: 'Apache-2.0',
      pattern: 'SOFT-FORK',
      featureFlag: 'ARTCRAFT_GRIDCRAFT_ENABLED',
      defaultEnabled: false,
      gates: [
        'excel-400-plus-formulas-parity',
        '100k-cell-60fps-scroll',
        'xlsx-style-preservation',
        'crdt-multi-user-sync',
      ],
    },
  },
  slide: {
    format: 'slide',
    extension: '.qslide',
    primaryEngine: {
      id: 'univer-slides',
      upstream: 'dream-num/univer',
      license: 'Apache-2.0',
      pattern: 'PINNED-LIB',
    },
    graduationContract: {
      targetEngineId: 'deckcraft-wasm',
      upstream: 'storytold/deckcraft',
      license: 'Apache-2.0',
      pattern: 'SOFT-FORK',
      featureFlag: 'ARTCRAFT_DECKCRAFT_ENABLED',
      defaultEnabled: false,
      gates: [
        'master-layouts',
        'speaker-notes-presenter-timer',
        'pptx-pdf-crisp-export',
      ],
    },
  },
  note: {
    format: 'note',
    extension: '.qnote',
    primaryEngine: {
      id: 'tiptap-yjs',
      upstream: 'ueberdosis/tiptap + yjs/yjs',
      license: 'MIT',
      pattern: 'PINNED-LIB',
    },
    graduationContract: {
      targetEngineId: 'wordcraft-wasm',
      upstream: 'storytold/wordcraft',
      license: 'Apache-2.0',
      pattern: 'SOFT-FORK',
      featureFlag: 'ARTCRAFT_WORDCRAFT_ENABLED',
      defaultEnabled: false,
      gates: [
        'markdown-instant-open',
        'offline-crdt-merge',
        'zero-upstream-trademarks',
      ],
    },
  },
  board: {
    format: 'board',
    extension: '.qboard',
    primaryEngine: {
      id: 'excalidraw-yjs',
      upstream: 'excalidraw/excalidraw + yjs/yjs',
      license: 'MIT',
      pattern: 'PINNED-LIB',
    },
    graduationContract: {
      targetEngineId: 'excalidraw-yjs',
      upstream: 'excalidraw/excalidraw',
      license: 'MIT',
      pattern: 'PINNED-LIB',
      featureFlag: null,
      defaultEnabled: true,
      gates: ['quantdrive-embeds', 'quanti-ai-diagram-generation'],
    },
  },
});

export const PDF_GRADUATION_CONTRACT = Object.freeze({
  format: 'pdf',
  extension: '.pdf',
  primaryEngine: {
    id: 'pdfjs-yjs',
    upstream: 'mozilla/pdf.js + yjs/yjs',
    license: 'Apache-2.0',
    pattern: 'PINNED-LIB',
  },
  graduationContract: {
    targetEngineId: 'pdfcraft-wasm',
    upstream: 'storytold/pdfcraft',
    license: 'Apache-2.0',
    pattern: 'SOFT-FORK',
    featureFlag: 'ARTCRAFT_PDFCRAFT_ENABLED',
    defaultEnabled: false,
    pilotFirst: true,
    gates: [
      '100-page-wasm-raster-lt-500ms',
      'text-selection-form-fill',
      'highlight-redaction-signature-burnin',
      'zero-upstream-trademarks',
    ],
  },
});

export function isSupportedFormat(format) {
  return SUPPORTED_FORMATS.includes(format);
}

export function resolveEngine(format, env = process.env) {
  const spec = ENGINE_CATALOG[format];
  if (!spec) {
    throw Object.assign(new Error(`Unsupported document format: ${format}`), { status: 400, code: 'invalid_format' });
  }
  const flagName = spec.graduationContract.featureFlag;
  const graduated = Boolean(flagName && String(env[flagName] ?? '').toLowerCase() === 'true');
  return {
    format,
    engineId: graduated ? spec.graduationContract.targetEngineId : spec.primaryEngine.id,
    license: graduated ? spec.graduationContract.license : spec.primaryEngine.license,
    graduated,
    graduationFlag: flagName,
    graduationTarget: spec.graduationContract.targetEngineId,
  };
}

export function getGraduationMatrix(env = process.env) {
  return {
    modalities: [...SUPPORTED_FORMATS.map((f) => ({
      ...ENGINE_CATALOG[f],
      active: resolveEngine(f, env),
    })), {
      ...PDF_GRADUATION_CONTRACT,
      active: {
        format: 'pdf',
        engineId:
          String(env[PDF_GRADUATION_CONTRACT.graduationContract.featureFlag] ?? '').toLowerCase() === 'true'
            ? PDF_GRADUATION_CONTRACT.graduationContract.targetEngineId
            : PDF_GRADUATION_CONTRACT.primaryEngine.id,
        license: 'Apache-2.0',
        graduated:
          String(env[PDF_GRADUATION_CONTRACT.graduationContract.featureFlag] ?? '').toLowerCase() === 'true',
      },
    }],
  };
}

export function defaultInitialState(format, title) {
  switch (format) {
    case 'doc':
      return {
        format: 'doc',
        title,
        blocks: [
          {
            id: 'blk-1',
            type: 'heading',
            level: 1,
            text: title,
            _rev: 0,
            _actor: 'system',
          },
          {
            id: 'blk-2',
            type: 'paragraph',
            text: 'Start writing with slash commands (/) or summon Quanti AI with Cmd+J.',
            _rev: 0,
            _actor: 'system',
          },
        ],
        blockOrder: ['blk-1', 'blk-2'],
      };
    case 'sheet':
      return {
        format: 'sheet',
        title,
        sheets: ['Sheet1'],
        cells: {
          A1: { v: 'Metric', _rev: 0, _actor: 'system' },
          B1: { v: 'Q1', _rev: 0, _actor: 'system' },
          C1: { v: 'Q2', _rev: 0, _actor: 'system' },
          A2: { v: 'ARR', _rev: 0, _actor: 'system' },
          B2: { v: '120', _rev: 0, _actor: 'system' },
          C2: { v: '185', _rev: 0, _actor: 'system' },
          A3: { v: 'Total', _rev: 0, _actor: 'system' },
          B3: { v: '=SUM(B2:C2)', _rev: 0, _actor: 'system' },
        },
      };
    case 'slide':
      return {
        format: 'slide',
        title,
        slides: [
          {
            id: 'sld-1',
            index: 0,
            layout: 'title',
            heading: title,
            body: 'QuantSlides — Apache-2.0 Univer & DeckCraft Ready',
            notes: 'Welcome stakeholders and review architecture milestones.',
            _rev: 0,
            _actor: 'system',
          },
        ],
        slideOrder: ['sld-1'],
      };
    case 'note':
      return {
        format: 'note',
        title,
        tags: ['daily', 'quant-os'],
        blocks: [
          {
            id: 'note-1',
            type: 'checklist',
            checked: false,
            text: 'Capture meeting action items & sync to QuantDrive',
            _rev: 0,
            _actor: 'system',
          },
        ],
        blockOrder: ['note-1'],
      };
    case 'board':
      return {
        format: 'board',
        title,
        viewport: { x: 0, y: 0, zoom: 1 },
        elements: {
          'el-1': {
            id: 'el-1',
            kind: 'rect',
            x: 80,
            y: 70,
            w: 190,
            h: 84,
            text: 'QuantID OIDC',
            fill: '#eff6ff',
            stroke: '#2563eb',
            _rev: 0,
            _actor: 'system',
          },
          'el-2': {
            id: 'el-2',
            kind: 'rect',
            x: 350,
            y: 70,
            w: 210,
            h: 84,
            text: 'QuantDocs CRDT WAL',
            fill: '#ecfdf5',
            stroke: '#059669',
            _rev: 0,
            _actor: 'system',
          },
          'el-3': {
            id: 'el-3',
            kind: 'arrow',
            x: 270,
            y: 112,
            w: 80,
            h: 0,
            text: 'scoped token',
            stroke: '#475569',
            _rev: 0,
            _actor: 'system',
          },
        },
        elementOrder: ['el-1', 'el-2', 'el-3'],
      };
    default:
      throw new Error(`Unsupported format ${format}`);
  }
}
