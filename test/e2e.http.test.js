'use strict';
// End-to-end for the serverless architecture:
//  1. the real HTTP server (dev-http.js = same /api handlers as Vercel) played by polling bots
//  2. the Supabase store + Realtime push against a mock Supabase (PostgREST + broadcast) server
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const { createService } = require('../lib/core');
const { supabase } = require('../lib/store');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 1. real HTTP server
async function part1() {
  const PORT = 4600 + Math.floor(Math.random() * 300);
  const base = `http://localhost:${PORT}`;
  const srv = spawn(process.execPath, ['dev-http.js'], {
    env: { ...process.env, PORT, PRESENCE_MS: 700, AUTO_PLAY_MS: 1500, GRACE_MS: 3000 },
    stdio: 'inherit',
  });
  try {
    for (let i = 0; i < 40; i++) {
      try { await fetch(`${base}/api/config`); break; } catch { await wait(100); }
    }
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.strictEqual(cfg.mode, 'http');
    assert.strictEqual(cfg.supabaseAnonKey, null, 'no keys configured locally');
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.backend, 'memory');
    assert.ok((await fetch(`${base}/`)).ok, 'static index is served');
    assert.strictEqual((await fetch(`${base}/api/rpc`)).status, 405, 'GET is not allowed');
    const bad = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
    assert.strictEqual(bad.status, 400);

    const bot = (name) => {
      const b = { name, state: null, session: null, errors: [], auto: false, away: false };
      b.call = async (m) => {
        const body = m.t === 'create' || m.t === 'join' ? m : { code: b.session.code, secret: b.session.secret, ...m };
        const r = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const { msgs } = await r.json();
        for (const x of msgs) {
          if (x.t === 'welcome') b.session = x;
          if (x.t === 'state') b.state = x;
          if (x.t === 'error') b.errors.push(x.msg);
        }
        return msgs;
      };
      b.think = async () => {
        const g = b.state && b.state.game;
        if (!g || g.phase !== 'playing') return;
        const me = g.players.find((p) => p.id === b.state.you);
        if (g.pending && g.pending.from === me.id) {
          const t = g.pending.targets[Math.floor(Math.random() * g.pending.targets.length)];
          await b.call({ t: 'act', action: { type: 'target', target: t } });
        } else if (!g.pending && g.turn === me.id) {
          const hand = me.numbers.length || me.mods.length;
          await b.call({ t: 'act', action: { type: !hand || Math.random() < 0.6 ? 'hit' : 'stay' } });
        }
      };
      return b;
    };

    const [a, b, c, d] = ['Ann', 'Bob', 'Bob', 'Dee'].map(bot);
    await a.call({ t: 'create', name: 'Ann' });
    const code = a.session.code;
    for (const x of [b, c, d]) await x.call({ t: 'join', code: code.toLowerCase(), name: x.name });
    await a.call({ t: 'sync' });
    const names = a.state.room.players.map((p) => p.name);
    assert.strictEqual(new Set(names.map((n) => n.toLowerCase())).size, 4, 'unique names: ' + names);
    await b.call({ t: 'start' });
    await a.call({ t: 'sync' });
    assert.strictEqual(a.state.room.phase, 'lobby', 'non-host cannot start');
    await a.call({ t: 'start' });
    assert.strictEqual(a.state.room.phase, 'playing');
    assert.ok(!JSON.stringify(a.state).includes(b.session.secret), 'state never leaks a secret');

    const late = bot('Late');
    await late.call({ t: 'join', code, name: 'Late' });
    assert.ok(late.errors.some((e) => /in progress/.test(e)));
    const g0 = a.state.game;
    const notTurn = [a, b, c, d].find((x) => x.state.you !== g0.turn);
    await notTurn.call({ t: 'act', action: { type: 'hit' } });
    assert.ok(notTurn.errors.includes('Not your turn'));

    // c goes away (never polls again): the server must auto-play for them. b "refreshes" mid-game.
    c.away = true;
    await wait(300);
    const bSession = b.session;
    const b2 = bot('Bob');
    const rejoin = await b2.call({ t: 'join', code, secret: bSession.secret });
    assert.strictEqual(b2.session.id, bSession.id, 'reconnect keeps identity');
    assert.ok(rejoin.some((m) => m.t === 'state'));

    const live = [a, b2, d];
    const deadline = Date.now() + 60000;
    let over = false;
    while (Date.now() < deadline && !over) {
      for (const x of live) {
        await x.call({ t: 'sync' });
        await x.think();
      }
      const g = a.state.game;
      if (g.phase === 'roundEnd') await a.call({ t: 'act', action: { type: 'next' } });
      over = g.phase === 'gameOver';
      await wait(60);
    }
    assert.ok(over, 'game should finish (stalled?)');
    const final = a.state.game;
    assert.ok(Math.max(...final.players.map((p) => p.total)) >= 200);
    console.log(`e2e http: game finished in ${final.round} rounds with one player away`);
    assert.strictEqual(a.state.room.players.find((p) => p.id === c.session.id).connected, false);

    await a.call({ t: 'lobby' });
    assert.strictEqual(a.state.room.phase, 'lobby');
    // the host stops polling -> hostship moves to someone still here (after the grace period)
    for (let i = 0; i < 70 && b2.state.room.hostId === a.session.id; i++) { await b2.call({ t: 'sync' }); await wait(60); }
    assert.notStrictEqual(b2.state.room.hostId, a.session.id, 'host must move off an away host');
    console.log('e2e http: lobby + host handover OK');
  } finally {
    srv.kill();
  }
}

// ---------------------------------------------------------------- 2. Supabase store against a mock
async function part2() {
  const rows = new Map();
  const heartbeats = new Map();
  const broadcasts = [];
  const seen = { auth: new Set(), apikey: new Set(), gets: 0, saves: 0, conflicts: 0 };
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.apikey.add(req.headers.apikey);
      seen.auth.add(req.headers.authorization);
      const u = new URL(req.url, 'http://x');
      const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(o === undefined ? '' : JSON.stringify(o)); };
      const body = raw ? JSON.parse(raw) : null;
      const eq = (k) => { const v = u.searchParams.get(k); return v && v.startsWith('eq.') ? v.slice(3) : null; };
      if (u.pathname === '/realtime/v1/api/broadcast') { broadcasts.push(...body.messages); return json(202); }
      if (u.pathname === '/rest/v1/rpc/baddie_room_create') {
        if (rows.has(body.p_code)) return json(200, false);
        const hb = new Map();
        for (const p of (body.p_data && body.p_data.players) || []) {
          if (p.lastSeen > 0) hb.set(p.id, p.lastSeen);
        }
        rows.set(body.p_code, { data: body.p_data, version: 1 });
        heartbeats.set(body.p_code, hb);
        return json(200, true);
      }
      if (u.pathname === '/rest/v1/rpc/baddie_room_get') {
        seen.gets++;
        const r = rows.get(body.p_code);
        if (!r) return json(200, null);
        const hb = heartbeats.get(body.p_code) || new Map();
        const players = (r.data && r.data.players) || [];
        if (body.p_secret && body.p_now_ms > 0) {
          const me = players.find((p) => p.secret === body.p_secret && p.lastSeen > 0);
          if (me) hb.set(me.id, Math.max(hb.get(me.id) || 0, body.p_now_ms));
        }
        const activeHb = {};
        for (const p of players) {
          if (p.lastSeen > 0 && (hb.get(p.id) || 0) > 0) activeHb[p.id] = hb.get(p.id);
        }
        return json(200, { data: r.data, version: r.version, heartbeats: activeHb });
      }
      if (u.pathname === '/rest/v1/rpc/baddie_room_save') {
        seen.saves++;
        const r = rows.get(body.p_code);
        if (!r || r.version !== body.p_expected_version) { seen.conflicts++; return json(200, false); }
        rows.set(body.p_code, { data: body.p_data, version: body.p_expected_version + 1 });
        const hb = heartbeats.get(body.p_code) || new Map();
        const players = (body.p_data && body.p_data.players) || [];
        const activeIds = new Set();
        for (const p of players) {
          if (p.lastSeen > 0) {
            activeIds.add(p.id);
            hb.set(p.id, Math.max(hb.get(p.id) || 0, p.lastSeen));
          }
        }
        for (const pid of [...hb.keys()]) if (!activeIds.has(pid)) hb.set(pid, 0);
        heartbeats.set(body.p_code, hb);
        return json(200, true);
      }
      if (u.pathname === '/rest/v1/baddie_rooms') {
        const code = eq('code');
        if (req.method === 'GET') return json(200, [...rows.keys()].slice(0, 1).map((c) => ({ code: c })));
        if (req.method === 'DELETE') {
          if (code) { rows.delete(code); heartbeats.delete(code); }
          return json(204);
        }
      }
      return json(404, {});
    });
  });
  await new Promise((r) => mock.listen(0, r));
  const url = `http://localhost:${mock.address().port}`;
  try {
    const { store, publish } = supabase({ url, serviceKey: 'sb_secret_testkey' });
    const h = await store.health();
    assert.strictEqual(h.ok, true);
    const svc = createService({ store, publish });
    const mk = (name) => {
      const c = { name, session: null, state: null, errors: [], acks: 0 };
      c.call = async (m) => {
        const msgs = await svc.handle(m.t === 'create' || m.t === 'join' ? m : { code: c.session.code, secret: c.session.secret, ...m });
        for (const x of msgs) {
          if (x.t === 'welcome') c.session = x;
          if (x.t === 'state') c.state = x;
          if (x.t === 'ack') c.acks++;
          if (x.t === 'error') c.errors.push(x.msg);
        }
      };
      return c;
    };
    const host = mk('Host');
    await host.call({ t: 'create', name: 'Host' });
    const code = host.session.code;
    assert.ok(rows.has(code));
    const guests = Array.from({ length: 8 }, (_, i) => mk('G' + i));
    await Promise.all(guests.map((g) => g.call({ t: 'join', code, name: g.name })));
    for (const g of guests) assert.ok(g.session, `${g.name} joined: ${g.errors}`);
    await host.call({ t: 'sync' });
    assert.strictEqual(host.state.room.players.length, 9, 'no join was lost to a write race');
    assert.ok(seen.conflicts > 0, 'the compare-and-swap path was actually exercised');

    // Rev-aware sync hits baddie_room_get ONLY (0 baddie_room_save calls!) and returns compact ack.
    const savesBeforeSync = seen.saves;
    await Promise.all(guests.map((g) => g.call({ t: 'sync', rev: host.state.rev })));
    assert.strictEqual(seen.saves, savesBeforeSync, '8 concurrent heartbeat syncs trigger 0 JSONB saves');
    assert.ok(guests.every((g) => g.acks === 1), 'rev-aware syncs return lightweight acks');

    // pushes: one message per other player, on their private channel, carrying only their own view
    broadcasts.length = 0;
    await host.call({ t: 'select', game: 'kittens' });
    assert.strictEqual(broadcasts.length, 8);
    assert.ok(broadcasts.every((m) => m.event === 'state' && /^bg-[0-9a-f]{24}$/.test(m.topic)));
    assert.deepStrictEqual(new Set(broadcasts.map((m) => m.topic)), new Set(guests.map((g) => 'bg-' + g.session.chan)));
    assert.ok(!JSON.stringify(broadcasts).includes(host.session.secret));

    // non-JWT (sb_secret_…) keys go in `apikey` only
    assert.deepStrictEqual([...seen.apikey], ['sb_secret_testkey']);
    assert.deepStrictEqual([...seen.auth], [undefined]);

    // last player leaving deletes the room
    for (const g of guests) await g.call({ t: 'leave' });
    await host.call({ t: 'leave' });
    assert.strictEqual(rows.has(code), false, 'room is deleted when the last player leaves');
    console.log('e2e http: supabase RPC store (CAS, zero-save heartbeats, push, cleanup) OK');
  } finally {
    mock.close();
  }
}

(async () => {
  await part1();
  await part2();
  console.log('e2e http: ALL OK');
  process.exit(0);
})().catch((e) => { console.error('E2E HTTP FAILED:', e); process.exit(1); });
