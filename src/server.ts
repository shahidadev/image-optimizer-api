import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { createApp } from './app.js';
import { loadDotEnvIfPresent, loadEnv } from './lib/env.js';

loadDotEnvIfPresent(['.env', new URL('../.env', import.meta.url)]);
const config = loadEnv();
const serverApp = new Hono();
const apiApp = createApp({ config });

serverApp.route('/', apiApp);
serverApp.get('/docs', serveStatic({ path: './public/docs.html' }));
serverApp.get('/', serveStatic({ path: './public/index.html' }));
serverApp.use('/*', serveStatic({ root: './public' }));

serve({ fetch: serverApp.fetch, port: config.port }, (info) => {
  console.log(`image-studio-api listening on http://localhost:${info.port}`);
});
