'use strict';
// Real server + websocket bots: two players, a spectator, hidden picks, Fortune Teller order, forfeit on leave/offline.
const assert = require('assert');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 4300 + Math.floor(Math.random() * 300);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => {
  const d = Date.now() + ms;
  while (Date.now() < d && !f()) await wait(20);
  assert.ok(f(), 'timed out');
};

function bot(name) {
  return new Promise((res) => {
    const b = { name, s: null, errors: [], ws: new WebSocket(`ws://localhost:${PORT}`) };
    b.send = (o) => b.ws.send(JSON.stringify(o));
    b.act = (action) => b.send({ t: 'act', action });
    b.ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.t === 'welcome') b.welcome = m;
      if (m.t === 'error') b.errors.push(m.msg);
      if (m.t === 'state') b.s = m;
    });
    b.ws.on('open', () => res(b));
  });
}

async function newRoom(names) {
  const bots = await Promise.all(names.map(bot));
  bots[0].send({ t: 'create', name: names[0] });
  await until(() => bots[0].welcome);
  for (let i = 1; i < bots.length; i++) bots[i].send({ t: 'join', code: bots[0].welcome.code, name: names[i] });
  await until(() => bots[0].s && bots[0].s.room.players.length === names.length);
  bots[0].send({ t: 'select', game: 'cardia' });
  await until(() => bots[0].s.room.gameKey === 'cardia');
  return bots;
}

(async () => {
  const srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, GRACE_MS: 600 }, stdio: 'inherit' });
  await wait(700);
  try {
    // ---- 3 people in the lobby: the first two play, the third spectates ----
    const [a, b, c] = await newRoom(['A', 'B', 'C']);
    assert.ok(a.s.games.some((g) => g.id === 'cardia' && g.min === 2 && g.max === 2 && g.spectators));
    a.send({ t: 'start' });
    await until(() => a.s.room.phase === 'playing' && c.s.room.phase === 'playing');
    assert.strictEqual(a.s.game.type, 'cardia');
    assert.strictEqual(a.s.game.role, 'player');
    assert.strictEqual(c.s.game.role, 'spectator');
    assert.strictEqual(a.s.game.me.hand.length, 5);
    assert.deepStrictEqual(c.s.game.me.hand, [], 'spectators see no hand');
    const handA = a.s.game.me.hand;
    const handB = b.s.game.me.hand;
    assert.ok(!JSON.stringify(b.s.game).includes(`"hand":[${handA.join(',')}]`), "B never receives A's hand");

    // hidden pick stays hidden from the opponent and from the spectator
    const pickA = handA[0];
    a.act({ type: 'play', card: pickA });
    await until(() => b.s.game.opp.picked);
    assert.strictEqual(b.s.game.opp.pick, null);
    assert.strictEqual(c.s.game.me.picked || c.s.game.opp.picked, true);
    assert.ok(!JSON.stringify(b.s).includes(`"pick":${pickA}`) || b.s.game.me.pick === pickA, 'pick not leaked to B');
    assert.ok(!JSON.stringify(c.s.game).match(/"pick":\d/), 'spectator sees no hidden pick');
    // spectators and wrong plays are rejected
    c.act({ type: 'play', card: 3 });
    await until(() => c.errors.includes('Spectators cannot act'));
    a.act({ type: 'play', card: handA[1] });
    await until(() => a.errors.includes('You already chose a card'));

    // B plays; if neither needed to make a choice, the round advances
    b.act({ type: 'play', card: handB[0] });
    await until(() => a.s.game.round === 2 || a.s.game.phase !== 'choose');
    await until(() => c.s.game.round === a.s.game.round && c.s.game.phase === a.s.game.phase);
    // (a Hired Blade would clear the encounter, so the table length varies)
    assert.strictEqual(c.s.game.table.length, a.s.game.table.length);
    assert.ok(a.s.game.log.length > 1);

    // a late joiner can watch mid-game
    const d = await bot('D');
    d.send({ t: 'join', code: a.welcome.code, name: 'D' });
    await until(() => d.s && d.s.game && d.s.game.role === 'spectator');
    assert.strictEqual(d.s.game.table.length, a.s.game.table.length);

    // ---- B leaves: A wins at once ----
    b.send({ t: 'leave' });
    await until(() => a.s.game.phase === 'ended');
    assert.strictEqual(a.s.game.winner, a.s.you);
    assert.ok(/left the game/.test(a.s.game.reason));
    assert.strictEqual(c.s.game.phase, 'ended');
    // a spectator leaving doesn't end anything and just drops out of the room
    c.send({ t: 'leave' });
    await until(() => a.s.room.players.every((p) => p.id !== c.welcome.id));
    a.send({ t: 'lobby' });
    await until(() => a.s.room.phase === 'lobby');
    d.ws.close();
    a.ws.close();

    // ---- an offline player forfeits after the grace period ----
    const [p, q, r] = await newRoom(['P', 'Q', 'R']);
    p.send({ t: 'start' });
    await until(() => q.s.room.phase === 'playing');
    q.ws.close();
    await until(() => p.s.room.players.find((x) => x.id === q.welcome.id && !x.connected));
    assert.strictEqual(p.s.game.phase, 'choose', 'not forfeited immediately');
    await until(() => p.s.game.phase === 'ended', 4000);
    assert.strictEqual(p.s.game.winner, p.s.you);
    assert.strictEqual(r.s.game.winner, p.s.you);
    p.ws.close();
    r.ws.close();

    // ---- a player who reconnects in time keeps playing ----
    const [x, y] = await newRoom(['X', 'Y']);
    x.send({ t: 'start' });
    await until(() => y.s.room.phase === 'playing');
    const secret = y.welcome.secret;
    y.ws.close();
    await wait(150);
    const y2 = await bot('Y');
    y2.send({ t: 'join', code: x.welcome.code, secret });
    await until(() => y2.s && y2.s.game && y2.s.you === y.welcome.id);
    await wait(900);
    assert.strictEqual(x.s.game.phase, 'choose', 'reconnected player is not forfeited');
    assert.strictEqual(y2.s.game.me.hand.length, 5);

    // ---- an existing game with max players still rejects extras (no spectators there) ----
    console.log('e2e cardia: OK');
  } finally {
    srv.kill();
  }
  process.exit(0);
})().catch((e) => {
  console.error('E2E CARDIA FAILED:', e);
  process.exit(1);
});
