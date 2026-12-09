import { realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createApp } from './hono-app.js';
import { loadDotEnvIfPresent, loadEnv, type AppConfig } from './lib/env.js';

export function createStandaloneServer(config: AppConfig = loadEnv()): Server {
  const apiApp = createApp({ config });

  const requestListener = getRequestListener(apiApp.fetch, {
    errorHandler: (err) => {
      const message = err instanceof Error ? err.message : 'Invalid HTTP request';
      return Response.json(
        {
          ok: false,
          error: {
            code: 'BAD_REQUEST',
            message: `Invalid HTTP request: ${message}`,
          },
        },
        {
          status: 400,
          headers: { 'Access-Control-Allow-Origin': '*' },
        },
      );
    },
  });

  const server = createServer(requestListener);

  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    if (err?.code === 'ECONNRESET' || !socket.writable) return;
    const payload = JSON.stringify({
      ok: false,
      error: {
        code: 'HTTP_PARSE_ERROR',
        message: `Malformed HTTP request (${err?.code || 'PARSE_ERROR'}). Use http:// (not https://) for localhost, keep URLs clean without spaces/backslashes, and verify header syntax.`,
      },
    });
    socket.end(
      `HTTP/1.1 400 Bad Request\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload, 'utf8')}\r\nConnection: close\r\n\r\n${payload}`,
    );
  });

  return server;
}

function isMainEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  loadDotEnvIfPresent(['.env', new URL('../.env', import.meta.url)]);
  const config = loadEnv();
  const server = createStandaloneServer(config);
  server.listen(config.port, () => {
    console.log(`image-optimizer-api listening on http://localhost:${config.port}`);
  });
}
