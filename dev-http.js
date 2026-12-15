'use strict';
// Local server for the serverless architecture: same static files + /api routes as Vercel, no Supabase needed
// (uses the in-memory store unless SUPABASE_URL / SUPABASE_SERVICE_KEY are set).   npm run dev:http
const http = require('http');
const fs = require('fs');
const path = require('path');
const { serviceFromEnv, rpcHandler, configHandler, healthHandler } = require('./lib/http');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const svc = serviceFromEnv();
const rpc = rpcHandler(svc);
const config = configHandler();
const health = healthHandler(svc);

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/api/rpc') return rpc(req, res);
  if (url === '/api/config') return config(req, res);
  if (url === '/api/health') return health(req, res);
  const rel = url === '/' ? '/index.html' : url;
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) return res.writeHead(403).end();
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end('Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, () => console.log(`Baddie Games (HTTP mode) on http://localhost:${PORT}`));
