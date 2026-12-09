'use strict';
// Room storage + realtime push.
//   memoryStore   : in-process (tests, local dev)
//   supabaseStore : Supabase Postgres via its REST API (PostgREST) + Realtime Broadcast via REST. No SDK needed.
//
// Store contract (all async):
//   get(code)                        -> { data, version } | null
//   create(code, data)               -> true | false (false if the code is taken)
//   save(code, data, expectedVersion)-> true | false (false if someone else saved first)
//   delete(code)

function memoryStore() {
  const rooms = new Map();
  return {
    rooms,
    async get(code) {
      const r = rooms.get(code);
      return r ? { data: JSON.parse(JSON.stringify(r.data)), version: r.version } : null;
    },
    async create(code, data) {
      if (rooms.has(code)) return false;
      rooms.set(code, { data: JSON.parse(JSON.stringify(data)), version: 1 });
      return true;
    },
    async save(code, data, expectedVersion) {
      const r = rooms.get(code);
      if (!r || r.version !== expectedVersion) return false;
      rooms.set(code, { data: JSON.parse(JSON.stringify(data)), version: expectedVersion + 1 });
      return true;
    },
    async delete(code) {
      rooms.delete(code);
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

function supabase({ url, serviceKey, fetchImpl = fetch }) {
  url = url.replace(/\/+$/, '');
  const base = { ...authHeaders(serviceKey), 'Content-Type': 'application/json' };

  async function call(path, init) {
    const res = await fetchImpl(`${url}${path}`, {
      cache: 'no-store',
      ...init,
      headers: { ...base, ...(init && init.headers) },
    });
    return res;
  }
  const q = (code) => `code=eq.${encodeURIComponent(code)}`;

  const store = {
    async get(code) {
      const res = await call(`/rest/v1/rooms?${q(code)}&select=data,version`);
      if (!res.ok) throw new Error(`supabase get ${res.status}: ${await res.text()}`);
      const rows = await res.json();
      return rows[0] ? { data: rows[0].data, version: rows[0].version } : null;
    },
    async create(code, data) {
      const res = await call('/rest/v1/rooms', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ code, data, version: 1 }),
      });
      if (res.status === 409) return false; // primary-key clash: code already in use
      if (!res.ok) throw new Error(`supabase create ${res.status}: ${await res.text()}`);
      return true;
    },
    async save(code, data, expectedVersion) {
      // Compare-and-swap: only updates the row if its version is still the one we read.
      const res = await call(`/rest/v1/rooms?${q(code)}&version=eq.${expectedVersion}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ data, version: expectedVersion + 1, updated_at: new Date().toISOString() }),
      });
      if (!res.ok) throw new Error(`supabase save ${res.status}: ${await res.text()}`);
      const rows = await res.json();
      return rows.length === 1;
    },
    async delete(code) {
      const res = await call(`/rest/v1/rooms?${q(code)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      if (!res.ok) throw new Error(`supabase delete ${res.status}: ${await res.text()}`);
    },
  };

  // Realtime Broadcast over REST: one HTTP call pushes every player's private view to their own channel.
  async function publish(items) {
    const messages = items.map(({ chan, msg }) => ({ topic: `bg-${chan}`, event: 'state', payload: msg, private: false }));
    const res = await call('/realtime/v1/api/broadcast', { method: 'POST', body: JSON.stringify({ messages }) });
    if (!res.ok) throw new Error(`supabase broadcast ${res.status}`);
  }

  return { store, publish };
}

module.exports = { memoryStore, supabase };
