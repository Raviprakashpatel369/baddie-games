'use strict';
// HTTP glue shared by Vercel Functions and the local HTTP dev server.
const { metric, waitUntil } = require('@vercel/functions');
const { createService } = require('./core');
const { supabase, memoryStore } = require('./store');

const MAX_BODY = 4096;
const KNOWN_ACTIONS = new Set([
  'create',
  'join',
  'sync',
  'select',
  'start',
  'rematch',
  'act',
  'kick',
  'host',
  'lobby',
  'leave',
]);

function supabaseEnv(env = process.env) {
  const url = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = (
    env.SUPABASE_SERVICE_KEY ||
    env.SUPABASE_SECRET_KEY ||
    env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();
  const anonKey = (
    env.SUPABASE_ANON_KEY ||
    env.SUPABASE_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();
  const table = (env.SUPABASE_ROOMS_TABLE || 'baddie_rooms').trim();
  const rpcPrefix = (env.SUPABASE_ROOMS_RPC_PREFIX || 'baddie_room').trim();
  return { url, serviceKey, anonKey, table, rpcPrefix };
}

function recordRoomEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'room_created') {
    metric('rooms.created', 1, { game: String(ev.game || 'flip7') });
  } else if (ev.type === 'game_started' || ev.type === 'game_rematched') {
    metric('games.started', 1, {
      game: String(ev.game || 'unknown'),
      rematch: ev.type === 'game_rematched' ? 'true' : 'false',
    });
  }
}

// Build the room service from environment variables.
//   SUPABASE_URL + SUPABASE_SERVICE_KEY (or SUPABASE_SECRET_KEY) -> real storage + realtime push
//   (neither set)                                                -> in-memory store (local dev only; blocked on Vercel)
function serviceFromEnv(env = process.env) {
  const opts = {};
  for (const [k, e] of [
    ['presenceMs', 'PRESENCE_MS'],
    ['autoPlayMs', 'AUTO_PLAY_MS'],
    ['graceMs', 'GRACE_MS'],
    ['lobbyRejoinMs', 'LOBBY_REJOIN_MS'],
    ['emptyTtlMs', 'EMPTY_TTL_MS'],
  ]) {
    if (Number(env[e]) > 0) opts[k] = Number(env[e]);
  }
  const onBackground = (promise) => {
    if (promise && typeof promise.then === 'function') waitUntil(promise);
  };
  const { url, serviceKey, table, rpcPrefix } = supabaseEnv(env);
  if (url && serviceKey) {
    const { store, publish } = supabase({ url, serviceKey, table, rpcPrefix });
    return createService({ store, publish, onBackground, onEvent: recordRoomEvent, opts });
  }
  if (env.VERCEL) {
    // Serverless instances don't share memory: an in-memory store would silently lose rooms. Fail loudly instead.
    throw new Error('Supabase is not configured: set SUPABASE_URL and SUPABASE_SERVICE_KEY in the Vercel project env.');
  }
  return createService({ store: memoryStore(), onBackground, onEvent: recordRoomEvent, opts });
}

function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY) throw new RangeError('Payload too large');
      return JSON.parse(req.body || '{}');
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_BODY) throw new RangeError('Payload too large');
      return JSON.parse(req.body.toString('utf8') || '{}');
    }
    return req.body;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      bytes += buf.length;
      if (bytes > MAX_BODY) {
        aborted = true;
        reject(new RangeError('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(raw || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', (e) => {
      if (!aborted) reject(e);
    });
  });
}

// POST /api/rpc  { t, code?, secret?, ... }  ->  { msgs: [...] }
function rpcHandler(service) {
  return async (req, res) => {
    const startedAt = performance.now();
    let action = 'other';
    let outcome = 'ok';

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (status, obj) => {
      res.statusCode = status;
      res.end(JSON.stringify(obj));
    };

    try {
      if (req.method !== 'POST') {
        outcome = 'bad_request';
        return send(405, { msgs: [{ t: 'error', msg: 'POST only.' }] });
      }
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        outcome = 'bad_request';
        const status = e instanceof RangeError ? 413 : 400;
        return send(status, { msgs: [{ t: 'error', msg: 'Bad request.' }] });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        outcome = 'bad_request';
        return send(400, { msgs: [{ t: 'error', msg: 'Bad request.' }] });
      }
      const serialized = JSON.stringify(body);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_BODY) {
        outcome = 'bad_request';
        return send(413, { msgs: [{ t: 'error', msg: 'Bad request.' }] });
      }
      if (typeof body.t === 'string' && KNOWN_ACTIONS.has(body.t)) action = body.t;

      const msgs = await service.handle(body);
      if (msgs.some((m) => m && m.t === 'error')) {
        outcome = msgs.some((m) => m.msg === 'Server error.') ? 'server_error' : 'client_error';
      }
      return send(200, { msgs });
    } catch (e) {
      outcome = 'server_error';
      console.error('rpcHandler error:', e);
      return send(500, { msgs: [{ t: 'error', msg: 'Server error.' }] });
    } finally {
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
      metric('rpc.requests', 1, { action, outcome });
      metric('rpc.duration_ms', durationMs, { action, outcome });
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
          // Only the public (publishable / anon) key is ever sent to the browser.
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

// GET /api/health -> verifies service configuration & store reachability without exposing any secrets.
function healthHandler(getService, env = process.env) {
  return async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const { url, anonKey } = supabaseEnv(env);
      const svc = typeof getService === 'function' ? getService() : getService;
      const storeStatus = svc.store && svc.store.health ? await svc.store.health() : { ok: true, backend: 'custom' };
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          ok: true,
          backend: storeStatus.backend,
          realtime: Boolean(url && anonKey),
          region: env.VERCEL_REGION || 'local',
        })
      );
    } catch (e) {
      console.error('healthHandler error:', e.message);
      res.statusCode = 503;
      res.end(
        JSON.stringify({
          ok: false,
          error: env.VERCEL ? 'Database store is not configured or unreachable.' : e.message,
          region: env.VERCEL_REGION || 'local',
        })
      );
    }
  };
}

module.exports = { supabaseEnv, serviceFromEnv, rpcHandler, configHandler, healthHandler };
