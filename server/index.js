'use strict';

const http = require('node:http');
const path = require('node:path');
const api = require('./api');
const { HttpError, send, sendJson, serveStatic } = require('./http');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

/** Pretty URLs that map onto a single-page file. */
const PAGES = [
  [/^\/$/, 'index.html'],
  [/^\/new\/?$/, 'new.html'],
  [/^\/staff\/?$/, 'staff.html'],
  [/^\/join\/[^/]+\/?$/, 'join.html'],
  [/^\/book\/[^/]+\/?$/, 'book.html'],
  [/^\/display\/[^/]+\/?$/, 'display.html'],
  [/^\/t\/[^/]+\/?$/, 'ticket.html'],
];

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};

const server = http.createServer(async (req, res) => {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(header, value);

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.replace(/\/{2,}/g, '/');

  try {
    const route = api.match(req.method, pathname);
    if (route) {
      await route.handler(req, res, route.params, url);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Unknown endpoint' });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      for (const [pattern, file] of PAGES) {
        if (pattern.test(pathname)) {
          if (serveStatic(PUBLIC_DIR, file, res)) return;
        }
      }
      if (serveStatic(PUBLIC_DIR, pathname, res)) return;
      if (serveStatic(PUBLIC_DIR, '404.html', res, 404)) return;
    }

    send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message, ...(error.details ? { details: error.details } : {}) });
      return;
    }
    console.error('[meinqueue]', req.method, pathname, error);
    sendJson(res, 500, { error: 'Something went wrong on our side' });
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`MeInQueue running on http://localhost:${PORT}`);
  });
}

module.exports = server;
