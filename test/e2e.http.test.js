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
  const broadcasts = [];
  const seen = { auth: new Set(), apikey: new Set(), patches: 0, conflicts: 0 };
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
      if (u.pathname !== '/rest/v1/rooms') return json(404, {});
      const code = eq('code');
      if (req.method === 'GET') { const r = rows.get(code); return json(200, r ? [{ data: r.data, version: r.version }] : []); }
      if (req.method === 'POST') {
        if (rows.has(body.code)) return json(409, { code: '23505' });
        rows.set(body.code, { data: body.data, version: body.version });
        return json(201);
      }
      if (req.method === 'PATCH') {
        seen.patches++;
        const r = rows.get(code);
        if (!r || String(r.version) !== eq('version')) { seen.conflicts++; return json(200, []); }
        rows.set(code, { data: body.data, version: body.version });
        return json(200, [{ code }]);
      }
      if (req.method === 'DELETE') { rows.delete(code); return json(204); }
      return json(405, {});
    });
  });
  await new Promise((r) => mock.listen(0, r));
  const url = `http://localhost:${mock.address().port}`;
  try {
    const { store, publish } = supabase({ url, serviceKey: 'sb_secret_testkey' });
    const svc = createService({ store, publish });
    const mk = (name) => {
      const c = { name, session: null, state: null, errors: [] };
      c.call = async (m) => {
        const msgs = await svc.handle(m.t === 'create' || m.t === 'join' ? m : { code: c.session.code, secret: c.session.secret, ...m });
        for (const x of msgs) { if (x.t === 'welcome') c.session = x; if (x.t === 'state') c.state = x; if (x.t === 'error') c.errors.push(x.msg); }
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
    console.log('e2e http: supabase store (CAS, conflicts, push, cleanup) OK');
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
