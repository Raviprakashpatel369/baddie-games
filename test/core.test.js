'use strict';
// Serverless core: engine save/restore, room flow, presence, lazy timers, concurrency, push privacy.
const assert = require('assert');
const { registry } = require('../games');
const { dump, load } = require('../lib/serialize');
const { createService } = require('../lib/core');
const { memoryStore } = require('../lib/store');

// ---------- 1. every engine survives a JSON round trip at every step ----------
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundTrip(def, g, label) {
  const before = JSON.stringify(dump(g));
  const g2 = load(def, JSON.parse(before));
  assert.strictEqual(JSON.stringify(dump(g2)), before, `${label}: dump(load(dump)) differs`);
  for (const p of g.players) {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(g2.view(p.id))), JSON.parse(JSON.stringify(g.view(p.id))), `${label}: view differs`);
  }
  return g2;
}

for (const [key, n] of [['flip7', 3], ['kittens', 3], ['guesswho', 2]]) {
  const def = registry[key];
  let finished = 0;
  for (let seed = 1; seed <= 15; seed++) {
    let g = new def.Game(Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })));
    for (let step = 0; step < 4000; step++) {
      g = roundTrip(def, g, `${key} seed ${seed} step ${step}`);
      const over = g.phase === 'gameOver';
      if (over) { finished++; break; }
      const dl = g.nextDeadline && g.nextDeadline();
      if (dl) { g.tick(dl + 1); continue; }
      const a = g.actor();
      if (a) g.autoAct(a);
      else for (const p of g.players) if (g.handle(p.id, { type: 'next' }) === null) break;
    }
  }
  // (Guess Who's auto-play only passes turns, so it never finishes; the round-trip check above still ran.)
  if (key !== 'guesswho') assert.ok(finished > 0, `${key}: at least some auto-played games should finish`);
}

{
  // Cardia: random legal play with a save/restore between every move (rng is restored by rehydrate()).
  const def = registry.cardia;
  const A = { id: 'a', name: 'A' };
  const B = { id: 'b', name: 'B' };
  for (let seed = 1; seed <= 40; seed++) {
    const r = seeded(seed);
    const pick = (arr) => arr[Math.floor(r() * arr.length)];
    let g = new def.Game([A, B], { rng: seeded(seed * 7 + 3) });
    for (let step = 0; g.phase !== 'ended'; step++) {
      assert.ok(step < 400, 'cardia did not terminate');
      g = roundTrip(def, g, `cardia seed ${seed} step ${step}`);
      if (g.phase === 'choose') {
        for (const pid of ['a', 'b']) {
          const v = g.view(pid);
          if (v.canPlay) { assert.strictEqual(g.handle(pid, { type: 'play', card: pick(v.me.hand) }), null); break; }
        }
      } else {
        const pid = g.players[g.pending.side].id;
        assert.strictEqual(g.handle(pid, { type: 'choose', pick: pick(g.view(pid).pending.options) }), null);
      }
    }
  }
}
console.log('core: engine save/restore OK (flip7, kittens, guesswho, cardia)');

// ---------- 2. room service ----------
function setup(opts = {}) {
  const store = memoryStore();
  const pushes = [];
  const clock = { t: 1_000_000 };
  const svc = createService({
    store,
    publish: async (items) => { pushes.push(...items); },
    now: () => clock.t,
    opts,
  });
  // A tiny client: remembers its session like app.js does.
  const client = (name) => {
    const c = { name, session: null, state: null, errors: [] };
    c.call = async (m) => {
      const msgs = await svc.handle({ ...(m.t === 'create' || m.t === 'join' ? {} : { code: c.session.code, secret: c.session.secret }), ...m });
      for (const x of msgs) {
        if (x.t === 'welcome') c.session = x;
        else if (x.t === 'state') c.state = x;
        else if (x.t === 'error') c.errors.push(x);
      }
      return msgs;
    };
    return c;
  };
  return { store, svc, pushes, clock, client };
}
const last = (c) => c.errors[c.errors.length - 1];

(async () => {
  // --- lobby flow, host-only controls, names, push privacy ---
  {
    const { svc, pushes, client } = setup();
    const [a, b, c] = ['Ann', 'Bob', 'Bob'].map(client);
    await a.call({ t: 'create', name: 'Ann' });
    const code = a.session.code;
    assert.match(code, /^[A-Z]{4}$/);
    assert.ok(a.session.chan && a.session.secret && a.session.secret !== a.session.chan);
    await b.call({ t: 'join', code: code.toLowerCase(), name: 'Bob' });
    await c.call({ t: 'join', code, name: 'Bob' });
    const names = c.state.room.players.map((p) => p.name);
    assert.strictEqual(new Set(names.map((n) => n.toLowerCase())).size, 3, 'names unique: ' + names);

    pushes.length = 0;
    await b.call({ t: 'select', game: 'guesswho' });
    await a.call({ t: 'sync' });
    assert.strictEqual(a.state.room.gameKey, 'flip7', 'non-host cannot select a game');
    await b.call({ t: 'start' });
    assert.strictEqual(a.state.room.phase, 'lobby', 'non-host cannot start');

    // A real change pushes to everyone but the requester, each with their OWN view.
    pushes.length = 0;
    await a.call({ t: 'select', game: 'guesswho' });
    assert.strictEqual(pushes.length, 2);
    assert.deepStrictEqual(new Set(pushes.map((p) => p.chan)), new Set([b.session.chan, c.session.chan]));
    for (const p of pushes) assert.strictEqual(p.msg.you, [b, c].find((x) => x.session.chan === p.chan).session.id);
    assert.ok(!JSON.stringify(pushes).includes(a.session.secret), 'secrets never pushed');

    const bad = await a.call({ t: 'select', game: 'nope' });
    assert.strictEqual(bad[0].room.gameKey, 'guesswho');
    assert.deepStrictEqual((await svc.handle({ t: 'join', code: 'ZZZZ', name: 'X' }))[0].msg, 'Room not found.');
    assert.deepStrictEqual((await svc.handle({ t: 'join', code: 'ZZZZ', secret: 'abc' }))[0].fatal, true);
    assert.strictEqual((await svc.handle({ t: 'create', name: '   ' }))[0].msg, 'Enter a name first.');
    assert.strictEqual((await svc.handle({ t: 'act', code, secret: 'wrong', action: {} }))[0].fatal, true, 'bad secret is rejected');

    // Guess Who needs exactly two: three players can't start.
    await a.call({ t: 'start' });
    assert.match(last(a).msg, /at most 2|at least 2/);
    await c.call({ t: 'leave' });
    assert.strictEqual((await a.call({ t: 'sync' })).length, 1);
    assert.strictEqual(a.state.room.players.length, 2);
    await a.call({ t: 'start' });
    assert.strictEqual(a.state.room.phase, 'playing');
    assert.strictEqual(a.state.game.type, 'guesswho');
    const late = client('Late');
    await late.call({ t: 'join', code, name: 'Late' });
    assert.match(last(late).msg, /in progress/);
    console.log('core: lobby, host controls, push privacy OK');
  }

  // --- concurrency: many players joining at once all get in, nobody is lost ---
  {
    const { client, store } = setup();
    const host = client('Host');
    await host.call({ t: 'create', name: 'Host' });
    const code = host.session.code;
    const guests = Array.from({ length: 10 }, (_, i) => client('G' + i));
    await Promise.all(guests.map((g) => g.call({ t: 'join', code, name: g.name })));
    for (const g of guests) assert.ok(g.session, `${g.name} got in: ${JSON.stringify(g.errors)}`);
    await host.call({ t: 'sync' });
    assert.strictEqual(host.state.room.players.length, 11);
    const eleven = client('Over'); await eleven.call({ t: 'join', code, name: 'Over' });
    const twelve = client('Over2'); await twelve.call({ t: 'join', code, name: 'Over2' });
    const thirteen = client('Over3'); await thirteen.call({ t: 'join', code, name: 'Over3' });
    assert.match(last(thirteen).msg, /full/);
    assert.strictEqual(store.rooms.get(code).version, 12, 'rejected joins and clean syncs do not bump room version');
    console.log('core: 10 simultaneous joins + room cap + zero-write rejections OK');
  }

  // --- presence, host handover, lobby rejoin window, expiry ---
  {
    const { svc, clock, client, store } = setup();
    const [a, b] = ['Ann', 'Bob'].map(client);
    await a.call({ t: 'create', name: 'Ann' });
    await b.call({ t: 'join', code: a.session.code, name: 'Bob' });
    const code = a.session.code;

    clock.t += 16_000; // Ann stops pinging
    await b.call({ t: 'sync' });
    assert.strictEqual(b.state.room.players.find((p) => p.name === 'Ann').connected, false, 'Ann shows as away');
    assert.strictEqual(b.state.room.hostId, a.session.id, 'host not handed over yet');
    clock.t += 20_000;
    await b.call({ t: 'sync' });
    assert.strictEqual(b.state.room.hostId, b.session.id, 'host handed to the connected player');

    clock.t += 3 * 60_000; // Ann is away ~3.6 min: still holds her seat (this is what phone-lock needs)
    await b.call({ t: 'sync' });
    assert.strictEqual(b.state.room.players.length, 2);
    await a.call({ t: 'join', code, secret: a.session.secret });
    assert.strictEqual(a.state.room.players.find((p) => p.name === 'Ann').connected, true, 'Ann is back');
    assert.strictEqual(a.state.room.hostId, b.session.id);

    clock.t += 6 * 60_000; // both gone for 6 minutes -> seats freed
    await b.call({ t: 'sync' }); // b is touched, a is not
    assert.strictEqual(b.state.room.players.length, 1, 'long-gone player is removed');
    const gone = await svc.handle({ t: 'join', code, secret: a.session.secret });
    assert.strictEqual(gone[0].fatal, true, 'removed player is told to reset');

    clock.t += 40 * 60_000; // nobody left for 40 min -> room expires
    const r = await svc.handle({ t: 'join', code, name: 'Newbie' });
    assert.strictEqual(r[0].msg, 'Room not found.');
    assert.strictEqual(store.rooms.has(code), false, 'expired room is deleted');
    console.log('core: presence, host handover, rejoin window, expiry OK');
  }

  // --- lazy timers: auto-play for a vanished player, forfeit after grace ---
  {
    const { clock, client } = setup();
    const [a, b] = ['Ann', 'Bob'].map(client);
    await a.call({ t: 'create', name: 'Ann' });
    await b.call({ t: 'join', code: a.session.code, name: 'Bob' });
    await a.call({ t: 'select', game: 'guesswho' });
    await a.call({ t: 'start' });
    await a.call({ t: 'act', action: { type: 'pick', n: 3 } });
    assert.strictEqual(a.state.game.phase, 'pick', 'still waiting for Bob to pick');
    clock.t += 21_000; // Bob never comes back
    await a.call({ t: 'sync' });
    assert.notStrictEqual(a.state.game.phase, 'pick', 'Bob was auto-played past the pick phase');
    console.log('core: auto-play for an away player OK');
  }
  {
    const { clock, client } = setup();
    const [a, b] = ['Ann', 'Bob'].map(client);
    await a.call({ t: 'create', name: 'Ann' });
    await b.call({ t: 'join', code: a.session.code, name: 'Bob' });
    await a.call({ t: 'select', game: 'cardia' });
    await a.call({ t: 'start' });
    assert.strictEqual(a.state.game.winner, null);
    clock.t += 20_000;
    await a.call({ t: 'sync' });
    assert.strictEqual(a.state.game.winner, null, 'not forfeited before the grace period');
    clock.t += 15_000;
    await a.call({ t: 'sync' });
    assert.strictEqual(a.state.game.winner, a.session.id, 'opponent offline past grace forfeits');
    // explicit leave forfeits immediately and a spectator can join mid-game
    const { client: c2, svc: s2 } = setup();
    const [x, y] = ['X', 'Y'].map(c2);
    await x.call({ t: 'create', name: 'X' });
    await y.call({ t: 'join', code: x.session.code, name: 'Y' });
    await x.call({ t: 'select', game: 'cardia' });
    await x.call({ t: 'start' });
    const spec = c2('Spec');
    await spec.call({ t: 'join', code: x.session.code, name: 'Spec' });
    assert.ok(spec.state && spec.state.room.phase === 'playing', 'spectator can join a spectator game');
    await y.call({ t: 'leave' });
    await x.call({ t: 'sync' });
    assert.strictEqual(x.state.game.winner, x.session.id);
    assert.strictEqual(x.state.room.players.find((p) => p.name === 'Y').connected, false, 'leaver shows as away');
    await spec.call({ t: 'leave' }); // a spectator leaving is simply dropped
    await x.call({ t: 'sync' });
    assert.strictEqual(x.state.room.players.some((p) => p.name === 'Spec'), false);
    void s2;
    console.log('core: forfeit after grace / on leave, spectators OK');
  }

  // --- kittens (the timed game) starts and serves views through the service ---
  {
    const store = memoryStore();
    const svc = createService({ store, publish: async () => {} });
    const mk = (name) => ({ name, call: null });
    const players = ['A', 'B'].map(mk);
    const call = async (p, m) => {
      const out = await svc.handle(p.session ? { code: p.session.code, secret: p.session.secret, ...m } : m);
      for (const x of out) { if (x.t === 'welcome') p.session = x; if (x.t === 'state') p.state = x; }
      return out;
    };
    await call(players[0], { t: 'create', name: 'A' });
    await call(players[1], { t: 'join', code: players[0].session.code, name: 'B' });
    await call(players[0], { t: 'select', game: 'kittens' });
    await call(players[0], { t: 'start' });
    assert.strictEqual(players[0].state.game.type, 'kittens');
    console.log('core: kittens starts through the service OK');
  }

  // --- idle lobby survives past lobbyRejoinMs up to emptyTtlMs, and start/lobby don't drop briefly away players ---
  {
    const { clock, client, store } = setup();
    const [a, b, c] = ['Ann', 'Bob', 'Cat'].map(client);
    await a.call({ t: 'create', name: 'Ann' });
    const code = a.session.code;
    await b.call({ t: 'join', code, name: 'Bob' });

    // Bob's phone pauses for 18s (> presenceMs 15s, < graceMs 30s): host starting/returning must keep Bob.
    clock.t += 18_000;
    await a.call({ t: 'start' });
    assert.strictEqual(a.state.room.phase, 'playing');
    assert.strictEqual(a.state.room.players.length, 2, 'briefly away player is not kicked on start');
    clock.t += 18_000;
    await a.call({ t: 'lobby' });
    assert.strictEqual(a.state.room.phase, 'lobby');
    assert.strictEqual(a.state.room.players.length, 2, 'briefly away player is not kicked on return to lobby');

    // Both go away for 6 minutes (> lobbyRejoinMs 5m, < emptyTtlMs 30m): a bad join must not delete the room, and Cat can join.
    clock.t += 6 * 60_000;
    const badJoin = await c.call({ t: 'join', code, name: '   ' });
    assert.strictEqual(badJoin[0].msg, 'Enter a name first.');
    assert.strictEqual(store.rooms.has(code), true, 'failed join does not delete room before emptyTtlMs');
    await c.call({ t: 'join', code, name: 'Cat' });
    assert.ok(c.session && c.state, 'new player can join after idle lobby seats clear within emptyTtlMs');
    assert.strictEqual(c.state.room.players.length, 1);
    console.log('core: idle lobby survival + brief-away grace on start/lobby OK');
  }

  // --- decoupled heartbeats (ack without version bump), host kick/transfer, room rematch, all-leave cleanup ---
  {
    const { svc, clock, client, store, pushes } = setup();
    const [a, b, c] = ['Ann', 'Bob', 'Cat'].map(client);
    await a.call({ t: 'create', name: 'Ann' });
    const code = a.session.code;
    await b.call({ t: 'join', code, name: 'Bob' });
    await c.call({ t: 'join', code, name: 'Cat' });
    const vBefore = store.rooms.get(code).version;

    // Rev-aware sync updates decoupled heartbeat without bumping room version and returns compact ack.
    clock.t += 4000;
    const ackMsgs = await svc.handle({ t: 'sync', code, secret: b.session.secret, rev: vBefore });
    assert.strictEqual(ackMsgs.length, 1);
    assert.strictEqual(ackMsgs[0].t, 'ack');
    assert.strictEqual(ackMsgs[0].rev, vBefore);
    assert.strictEqual(store.rooms.get(code).version, vBefore, 'heartbeat sync does not bump version');
    assert.strictEqual(store.rooms.get(code).heartbeats.get(b.session.id), clock.t, 'heartbeat timestamp recorded');

    // Host transfer + kick in lobby (non-host cannot kick; new host can kick 3rd player to start Guess Who).
    await b.call({ t: 'kick', target: c.session.id });
    await a.call({ t: 'sync' });
    assert.strictEqual(a.state.room.players.length, 3, 'non-host cannot kick');
    await a.call({ t: 'host', target: b.session.id });
    assert.strictEqual(a.state.room.hostId, b.session.id, 'host transferred to Bob');

    pushes.length = 0;
    await b.call({ t: 'kick', target: c.session.id });
    assert.strictEqual(b.state.room.players.length, 2, 'new host kicked Cat');
    assert.ok(pushes.some((p) => p.chan === c.session.chan && p.msg.t === 'error' && p.msg.fatal), 'kicked player notified');
    const kickedSync = await svc.handle({ t: 'sync', code, secret: c.session.secret });
    assert.strictEqual(kickedSync[0].fatal, true, 'kicked player cannot sync');

    // Start Bomb Pussies, verify deadlineInMs during reaction, then test room-level rematch & all-leave cleanup.
    await b.call({ t: 'select', game: 'flip7' });
    await b.call({ t: 'start' });
    assert.strictEqual(b.state.room.phase, 'playing');
    // Fast-forward a win to verify host rematch on Flip 7.
    const rData = store.rooms.get(code).data;
    rData.game.phase = 'gameOver';
    rData.game.winner = b.session.id;
    rData.game.round = 5;
    await a.call({ t: 'rematch' });
    await b.call({ t: 'sync' });
    assert.strictEqual(b.state.game.phase, 'gameOver', 'non-host cannot trigger rematch');
    await b.call({ t: 'rematch' });
    assert.strictEqual(b.state.game.phase, 'playing', 'host rematch starts a fresh game');
    assert.strictEqual(b.state.game.round, 1, 'rematch resets to round 1');

    // When every remaining player explicitly leaves mid-game, the room is deleted immediately.
    await a.call({ t: 'leave' });
    assert.strictEqual(store.rooms.has(code), true, 'room stays while Bob is still in');
    await b.call({ t: 'leave' });
    assert.strictEqual(store.rooms.has(code), false, 'room deleted once all players explicitly leave');
    console.log('core: decoupled heartbeat ack, host transfer/kick, rematch, all-leave cleanup OK');
  }

  console.log('core: ALL OK');
})().catch((e) => { console.error(e); process.exit(1); });
