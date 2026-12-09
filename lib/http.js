'use strict';
// HTTP glue shared by the Vercel function and the local dev server.
const { createService } = require('./core');
const { supabase, memoryStore } = require('./store');

const MAX_BODY = 4096;

function supabaseEnv(env = process.env) {
  const url = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = (env.SUPABASE_SERVICE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = (env.SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  return { url, serviceKey, anonKey };
}

// Build the room service from environment variables.
//   SUPABASE_URL, SUPABASE_SERVICE_KEY  -> real storage + realtime push
//   (neither set)                       -> in-memory store (local dev only; not safe on serverless)
function serviceFromEnv(env = process.env) {
  // Optional timing overrides (ms) — mainly so tests don't have to wait 20s for an "away" player to be auto-played.
  const opts = {};
  for (const [k, e] of [['presenceMs', 'PRESENCE_MS'], ['autoPlayMs', 'AUTO_PLAY_MS'], ['graceMs', 'GRACE_MS'], ['lobbyRejoinMs', 'LOBBY_REJOIN_MS']]) {
    if (Number(env[e]) > 0) opts[k] = Number(env[e]);
  }
  const { url, serviceKey } = supabaseEnv(env);
  if (url && serviceKey) {
    const { store, publish } = supabase({ url, serviceKey });
    return createService({ store, publish, opts });
  }
  if (env.VERCEL) {
    // Serverless instances don't share memory: an in-memory store would silently lose rooms. Fail loudly instead.
    throw new Error('Supabase is not configured: set SUPABASE_URL and SUPABASE_SERVICE_KEY in the Vercel project env.');
  }
  return createService({ store: memoryStore(), opts });
}

function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') return JSON.parse(req.body);
    return req.body;
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > MAX_BODY * 4) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// POST /api/rpc  { t, code?, secret?, ... }  ->  { msgs: [...] }
function rpcHandler(service) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (status, obj) => {
      res.statusCode = status;
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') return send(405, { msgs: [{ t: 'error', msg: 'POST only.' }] });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return send(400, { msgs: [{ t: 'error', msg: 'Bad request.' }] });
    }
    if (!body || typeof body !== 'object' || JSON.stringify(body).length > MAX_BODY) {
      return send(413, { msgs: [{ t: 'error', msg: 'Bad request.' }] });
    }
    try {
      return send(200, { msgs: await service.handle(body) });
    } catch (e) {
      console.error('rpcHandler error:', e);
      return send(500, { msgs: [{ t: 'error', msg: 'Server error.' }] });
    }
  };
}

// GET /api/config -> tells the browser to use the HTTP transport (+ where to listen for push, if configured).
function configHandler(env = process.env) {
  return (_req, res) => {
    try {
      const { url, anonKey } = supabaseEnv(env);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          mode: 'http',
          // Only the public (anon / publishable) key is ever sent to the browser.
          supabaseUrl: url && anonKey ? url : null,
          supabaseAnonKey: url && anonKey ? anonKey : null,
          pollMs: Number(env.POLL_MS) || 4000,
        })
      );
    } catch (e) {
      console.error('configHandler error:', e);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Config error.' }));
    }
  };
}

module.exports = { serviceFromEnv, rpcHandler, configHandler };
