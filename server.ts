import express from 'express';
import path from 'path';
import fs from 'fs';

const PORT = Number(process.env.PORT || 3000);

async function createApp() {
  const app = express();

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      mode: 'local',
    });
  });

  // Frontend static assets (production) or Vite middleware (development)
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distDir);

  if (isProd) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Splitora server running locally on http://localhost:${PORT} (no API keys required)`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
