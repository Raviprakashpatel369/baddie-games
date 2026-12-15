'use strict';
// Room storage + realtime push.
//   memoryStore   : in-process (tests, local dev)
//   supabase      : Supabase Postgres via atomic PostgREST RPCs + Realtime Broadcast via REST. No SDK needed.
//
// Store contract (all async):
//   get(code, opts?)                        -> { data, version, heartbeats } | null
//   create(code, data, meta?)               -> true | false (false if the code is taken by a live room)
//   save(code, data, expectedVersion, meta?)-> true | false (false if someone else saved first)
//   delete(code)
//   pruneExpired?(nowIso?)                  -> background cleanup hook (optional)
//   health?()                               -> { ok: boolean } (optional)

const DEFAULT_TTL_MS = 30 * 60000;

const clone = (v) => JSON.parse(JSON.stringify(v));

function memoryStore() {
  const rooms = new Map();

  function activeHeartbeats(r) {
    const out = {};
    const players = Array.isArray(r.data && r.data.players) ? r.data.players : [];
    for (const p of players) {
      if (!p || !p.id || !(p.lastSeen > 0)) continue;
      const hb = r.heartbeats.get(p.id) || 0;
      if (hb > 0) out[p.id] = hb;
    }
    return out;
  }

  return {
    rooms,
    async get(code, opts = {}) {
      const r = rooms.get(code);
      if (!r) return null;
      const nowMs = Number(opts.nowMs) || 0;
      const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
      if (nowMs > 0 && r.expiresAt && nowMs >= r.expiresAt) {
        rooms.delete(code);
        return null;
      }
      if (opts.secret && nowMs > 0 && Array.isArray(r.data && r.data.players)) {
        const p = r.data.players.find((q) => q && q.secret === opts.secret && q.lastSeen > 0);
        if (p) {
          const prev = r.heartbeats.get(p.id) || 0;
          if (nowMs > prev) r.heartbeats.set(p.id, nowMs);
          if (!r.expiresAt || r.expiresAt < nowMs + ttlMs * 0.75) r.expiresAt = nowMs + ttlMs;
        }
      }
      return { data: clone(r.data), version: r.version, heartbeats: activeHeartbeats(r) };
    },
    async create(code, data, meta = {}) {
      const nowMs = Number(meta.nowMs) || 0;
      const ttlMs = Number(meta.ttlMs) > 0 ? Number(meta.ttlMs) : DEFAULT_TTL_MS;
      const existing = rooms.get(code);
      if (existing && !(nowMs > 0 && existing.expiresAt && nowMs >= existing.expiresAt)) return false;
      const heartbeats = new Map();
      const copy = clone(data);
      for (const p of Array.isArray(copy.players) ? copy.players : []) {
        if (p && p.id && p.lastSeen > 0) heartbeats.set(p.id, p.lastSeen);
      }
      rooms.set(code, {
        data: copy,
        version: 1,
        heartbeats,
        expiresAt: nowMs > 0 ? nowMs + ttlMs : null,
      });
      return true;
    },
    async save(code, data, expectedVersion, meta = {}) {
      const r = rooms.get(code);
      if (!r || r.version !== expectedVersion) return false;
      const nowMs = Number(meta.nowMs) || 0;
      const ttlMs = Number(meta.ttlMs) > 0 ? Number(meta.ttlMs) : DEFAULT_TTL_MS;
      const copy = clone(data);
      const players = Array.isArray(copy.players) ? copy.players : [];
      const activeIds = new Set();
      for (const p of players) {
        if (p && p.id && p.lastSeen > 0) {
          activeIds.add(p.id);
          const prev = r.heartbeats.get(p.id) || 0;
          r.heartbeats.set(p.id, Math.max(prev, p.lastSeen));
        }
      }
      for (const pid of [...r.heartbeats.keys()]) {
        if (!activeIds.has(pid)) r.heartbeats.set(pid, 0);
      }
      r.data = copy;
      r.version = expectedVersion + 1;
      if (nowMs > 0) r.expiresAt = nowMs + ttlMs;
      return true;
    },
    async delete(code) {
      rooms.delete(code);
    },
    async pruneExpired(nowMs) {
      const ts = Number(nowMs) || Date.now();
      for (const [code, r] of rooms) {
        if (r.expiresAt && ts >= r.expiresAt) rooms.delete(code);
      }
    },
    async health() {
      return { ok: true, backend: 'memory' };
    },
  };
}

// New-style Supabase keys (sb_secret_… / sb_publishable_…) aren't JWTs and go in `apikey` only;
// legacy anon/service_role keys are JWTs and also work as a Bearer token.
function authHeaders(key) {
  const h = { apikey: key };
  if (key.startsWith('eyJ')) h.Authorization = `Bearer ${key}`;
  return h;
}

function supabase({ url, serviceKey, table = 'baddie_rooms', rpcPrefix = 'baddie_room', fetchImpl = fetch }) {
  url = url.replace(/\/+$/, '');
  const base = { ...authHeaders(serviceKey), 'Content-Type': 'application/json' };

  async function call(path, init) {
    return fetchImpl(`${url}${path}`, {
      cache: 'no-store',
      ...init,
      headers: { ...base, ...(init && init.headers) },
    });
  }
  const q = (code) => `code=eq.${encodeURIComponent(code)}`;

  const store = {
    async get(code, opts = {}) {
      const res = await call(`/rest/v1/rpc/${rpcPrefix}_get`, {
        method: 'POST',
        body: JSON.stringify({
          p_code: code,
          p_secret: opts.secret || null,
          p_now_ms: Number(opts.nowMs) || null,
          p_ttl_ms: Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS,
        }),
      });
      if (!res.ok) throw new Error(`supabase get ${res.status}: ${await res.text()}`);
      const row = await res.json();
      if (!row || !row.data) return null;
      return { data: row.data, version: row.version, heartbeats: row.heartbeats || {} };
    },

    async create(code, data, meta = {}) {
      const players = Array.isArray(data && data.players) ? data.players : [];
      const res = await call(`/rest/v1/rpc/${rpcPrefix}_create`, {
        method: 'POST',
        body: JSON.stringify({
          p_code: code,
          p_data: data,
          p_phase: meta.phase || data.phase || 'lobby',
          p_game_key: meta.gameKey || data.gameKey || 'flip7',
          p_host_id: meta.hostId !== undefined ? meta.hostId : data.hostId || null,
          p_player_count: meta.playerCount !== undefined ? meta.playerCount : players.length,
          p_next_deadline_ms: meta.nextDeadlineMs !== undefined ? meta.nextDeadlineMs : null,
          p_ttl_ms: Number(meta.ttlMs) > 0 ? Number(meta.ttlMs) : DEFAULT_TTL_MS,
        }),
      });
      if (res.status === 409) return false;
      if (!res.ok) throw new Error(`supabase create ${res.status}: ${await res.text()}`);
      return Boolean(await res.json());
    },

    async save(code, data, expectedVersion, meta = {}) {
      const players = Array.isArray(data && data.players) ? data.players : [];
      const res = await call(`/rest/v1/rpc/${rpcPrefix}_save`, {
        method: 'POST',
        body: JSON.stringify({
          p_code: code,
          p_data: data,
          p_expected_version: expectedVersion,
          p_phase: meta.phase || data.phase || 'lobby',
          p_game_key: meta.gameKey || data.gameKey || 'flip7',
          p_host_id: meta.hostId !== undefined ? meta.hostId : data.hostId || null,
          p_player_count: meta.playerCount !== undefined ? meta.playerCount : players.length,
          p_next_deadline_ms: meta.nextDeadlineMs !== undefined ? meta.nextDeadlineMs : null,
          p_ttl_ms: Number(meta.ttlMs) > 0 ? Number(meta.ttlMs) : DEFAULT_TTL_MS,
        }),
      });
      if (!res.ok) throw new Error(`supabase save ${res.status}: ${await res.text()}`);
      return Boolean(await res.json());
    },

    async delete(code) {
      const res = await call(`/rest/v1/${table}?${q(code)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
      if (!res.ok) throw new Error(`supabase delete ${res.status}: ${await res.text()}`);
    },

    async pruneExpired() {
      const nowIso = new Date().toISOString();
      const res = await call(`/rest/v1/${table}?expires_at=lte.${encodeURIComponent(nowIso)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
      if (!res.ok) throw new Error(`supabase prune ${res.status}: ${await res.text()}`);
    },

    async health() {
      const res = await call(`/rest/v1/${table}?select=code&limit=1`);
      if (!res.ok) throw new Error(`supabase health ${res.status}: ${await res.text()}`);
      return { ok: true, backend: 'supabase' };
    },
  };

  // Realtime Broadcast over REST: one HTTP call pushes every player's private view to their own channel.
  async function publish(items) {
    if (!items || !items.length) return;
    const messages = items.map(({ chan, msg }) => ({ topic: `bg-${chan}`, event: 'state', payload: msg, private: false }));
    const res = await call('/realtime/v1/api/broadcast', { method: 'POST', body: JSON.stringify({ messages }) });
    if (!res.ok) throw new Error(`supabase broadcast ${res.status}`);
  }

  return { store, publish };
}

module.exports = { memoryStore, supabase };
