import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { DatabaseManager } from '../db.js';
import { isLoopbackHost } from './http.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function startWebServer(port: number = 3000) {
  const app = express();

  // The UI is served from this same origin, so no CORS headers are needed. Checking the Host header
  // keeps a foreign site from reading memories by pointing its own domain at 127.0.0.1.
  app.use((req, res, next) => {
    if (!isLoopbackHost(req.hostname ?? '')) {
      res.status(403).json({ error: 'The dashboard is only available on localhost' });
      return;
    }
    next();
  });

  // API Endpoint to fetch the graph
  app.get('/api/graph', (_req, res) => {
    try {
      const db = DatabaseManager.getInstance();

      const nodes = db
        .prepare(`
        SELECT id, text, metadata, importance, is_active, 'local' as source_db FROM main.memory
        UNION ALL
        SELECT id, text, metadata, importance, is_active, 'global' as source_db FROM global.memory
      `)
        .all();

      const links = db
        .prepare(`
        SELECT id, source_id as source, target_id as target, relation_type, metadata, 'local' as source_db FROM main.edges
        UNION ALL
        SELECT id, source_id as source, target_id as target, relation_type, metadata, 'global' as source_db FROM global.edges
      `)
        .all();

      res.json({
        nodes: nodes.map((n: any) => ({
          id: n.id,
          name: n.text.substring(0, 50) + (n.text.length > 50 ? '...' : ''),
          fullText: n.text,
          val: Math.max(1, (n.importance || 0.5) * 10),
          metadata: n.metadata,
          isActive: n.is_active === 1,
          sourceDb: n.source_db,
        })),
        links: links.map((l: any) => ({
          id: l.id,
          source: l.source,
          target: l.target,
          label: l.relation_type,
          metadata: l.metadata,
          sourceDb: l.source_db,
        })),
      });
    } catch (err: any) {
      console.error('Error fetching graph:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Serve static files from the UI dist directory
  const uiDistPath = path.join(__dirname, '../../ui/dist');
  app.use(express.static(uiDistPath));

  // Fallback for SPA
  /* v8 ignore start */
  app.use((_req, res) => {
    res.sendFile(path.join(uiDistPath, 'index.html'));
  });
  /* v8 ignore stop */

  const server = app.listen(port, '127.0.0.1', (error?: Error) => {
    if (error) {
      console.error(
        `The dashboard could not start: ${error.message}. Use --port to choose another port.`
      );
      process.exitCode = 1;
      return;
    }
    const url = `http://localhost:${port}`;
    /* v8 ignore start */
    if (process.env.NODE_ENV !== 'test') {
      console.error(`Web UI Dashboard is running at ${url}`);

      // Auto-open browser
      import('node:child_process')
        .then(({ exec }) => {
          const start =
            process.platform === 'darwin'
              ? 'open'
              : process.platform === 'win32'
                ? 'start'
                : 'xdg-open';
          exec(`${start} ${url}`);
        })
        .catch((err) => console.error('Failed to open browser:', err));
    }
    /* v8 ignore stop */
  });

  return { app, server };
}
