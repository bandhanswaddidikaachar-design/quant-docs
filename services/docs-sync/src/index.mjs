import { resolve } from 'node:path';
import { createDocsApp } from './server.mjs';

const port = Number(process.env.QUANT_DOCS_PORT || 4290);
const host = process.env.QUANT_DOCS_BIND || '127.0.0.1';
const dbPath = resolve(process.env.QUANT_DOCS_DB_PATH || '.data/quant-docs.db');
const autoCompactEvery = Number(process.env.QUANT_DOCS_COMPACT_EVERY || 50);

const app = createDocsApp({ dbPath, autoCompactEvery });

app.server.listen(port, host, () => {
  console.log(`[quant-docs] docs-sync listening on http://${host}:${port} (db=${dbPath})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
}
