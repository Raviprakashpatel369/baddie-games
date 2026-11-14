'use strict';
const assert = require('assert');
const cardia = require('../games/cardia');
const { CARDS } = cardia._internals;

const A = { id: 'a', name: 'A' };
const B = { id: 'b', name: 'B' };

// Small deterministic RNG so failures are reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Game with chosen starting hands; the rest of each deck is shuffled.
const mk = (handA, handB, seed = 1) => new cardia.Game([A, B], { rng: rng(seed), hands: [handA, handB] });
const ok = (g, pid, action) => {
  const err = g.handle(pid, action);
  assert.strictEqual(err, null, `${pid} ${JSON.stringify(action)}: ${err}`);
};
const play = (g, a, b) => {
  ok(g, 'a', { type: 'play', card: a });
  ok(g, 'b', { type: 'play', card: b });
};
const choose = (g, pid, pick) => ok(g, pid, { type: 'choose', pick });
const uidOf = (g, side, n) => g.allCards().find((c) => c.side === side && c.n === n).uid;
const totals = (g) => g.signets();

// Every card is in exactly one of: hand, deck, discard, table.
function conserved(g, label = '') {
  const seen = [];
  for (const s of g.sides) seen.push(...s.hand, ...s.deck, ...s.discard);
  const perSide = [[], []];
  for (const s of [0, 1]) perSide[s].push(...g.sides[s].hand, ...g.sides[s].deck, ...g.sides[s].discard);
  for (const c of g.allCards()) perSide[c.side].push(c.n);
  for (const s of [0, 1]) {
    assert.deepStrictEqual(
      perSide[s].slice().sort((x, y) => x - y),
      Array.from({ length: 16 }, (_, i) => i + 1),
      `side ${s} cards not conserved ${label}`
    );
  }
  assert.strictEqual(perSide[0].length + perSide[1].length, 32);
}

// ---------- setup ----------
{
  const g = new cardia.Game([A, B]);
  assert.strictEqual(g.sides[0].hand.length, 5);
  assert.strictEqual(g.sides[0].deck.length, 11);
  assert.strictEqual(g.phase, 'choose');
  conserved(g);
  assert.deepStrictEqual([cardia.min, cardia.max, cardia.spectators], [2, 2, true]);
  assert.throws(() => new cardia.Game([A]), /exactly two/);
  assert.strictEqual(Object.keys(CARDS).length, 16);
  // factions: 1 Rebellion, 2 Academy, 3 Guild, 0 Dynasty
  const { FACTIONS, factionOf } = cardia._internals;
  assert.deepStrictEqual([1, 2, 3, 4, 16].map((n) => FACTIONS[factionOf(n)]), ['Rebellion', 'Academy', 'Guild', 'Dynasty', 'Dynasty']);
  // the four reconstructed texts are flagged
  assert.deepStrictEqual(Object.entries(CARDS).filter(([, c]) => c.recon).map(([n]) => +n), [2, 3, 7, 12]);
}

// ---------- hidden picks ----------
{
  const g = mk([9, 3, 5, 6, 7], [10, 1, 2, 4, 8]);
  ok(g, 'a', { type: 'play', card: 9 });
  const vb = g.view('b');
  assert.strictEqual(vb.opp.picked, true);
  assert.strictEqual(vb.opp.pick, null, 'blind pick is hidden from the opponent');
  assert.ok(!JSON.stringify(vb).includes('"hand":[9'), 'no leak');
  assert.deepStrictEqual(vb.me.hand, [10, 1, 2, 4, 8]);
  assert.strictEqual(g.view('a').me.pick, 9);
  const vs = g.view('spectator-1');
  assert.strictEqual(vs.role, 'spectator');
  assert.deepStrictEqual(vs.me.hand, [], 'spectators see no hands');
  assert.strictEqual(vs.me.pick, null, 'spectators do not see hidden picks');
  assert.ok(g.handle('a', { type: 'play', card: 3 }), 'cannot play twice');
  assert.ok(g.handle('b', { type: 'play', card: 9 }), 'card not in hand');
  assert.ok(g.handle('spectator-1', { type: 'play', card: 3 }), 'spectators cannot act');
  conserved(g, 'with pick');
}

// ---------- basic encounter: higher wins a signet, loser's ability runs ----------
{
  const g = mk([13, 3, 5, 6, 7], [14, 1, 2, 4, 8]);
  play(g, 13, 14); // Swamp Guardian loses -> A draws 1
  assert.deepStrictEqual(totals(g), [0, 1]);
  // A drew 1 (ability) + 1 (end of round); B drew 1 (end of round)
  assert.strictEqual(g.sides[0].hand.length, 4 + 2);
  assert.strictEqual(g.sides[1].hand.length, 4 + 1);
  assert.strictEqual(g.round, 2);
  conserved(g);
}

// ---------- tie: no signet, no ability ----------
{
  const g = mk([10, 3], [10, 1]);
  play(g, 10, 10);
  assert.deepStrictEqual(totals(g), [0, 0]);
  assert.strictEqual(g.phase, 'choose');
  assert.strictEqual(g.table.length, 1);
}

// ---------- Hired Blade clears the encounter ----------
{
  const g = mk([1, 3], [2, 4]);
  play(g, 1, 2);
  assert.strictEqual(g.table.length, 0, 'encounter disappears');
  assert.deepStrictEqual(totals(g), [0, 0]);
  assert.deepStrictEqual(g.sides[0].discard, [1]);
  assert.deepStrictEqual(g.sides[1].discard, [2]);
  conserved(g);
}

// ---------- Mediator makes the encounter a tie ----------
{
  const g = mk([4, 3], [5, 1]);
  play(g, 4, 5);
  assert.strictEqual(g.table[0].cards[0].token, 'mediator');
  assert.deepStrictEqual(totals(g), [0, 0], 'B is higher but the encounter is tied');
}

// ---------- Judge wins ties (including upcoming ones) ----------
{
  const g = mk([8, 10, 3], [9, 10, 1]);
  play(g, 8, 9); // A's Judge loses: B gets 1, Judge activates
  assert.strictEqual(g.table[0].cards[0].token, 'judge');
  assert.deepStrictEqual(totals(g), [0, 1]);
  play(g, 10, 10); // upcoming tie goes to A
  assert.deepStrictEqual(totals(g), [1, 1]);
  assert.deepStrictEqual(g.view('a').table[1], { id: 2, n: 2, me: g.view('a').table[1].me, opp: g.view('a').table[1].opp, tie: true });
  assert.strictEqual(g.view('a').table[1].me.coins, 1);
  assert.strictEqual(g.view('a').table[1].opp.coins, 0);
}

// ---------- Fortune Teller forces the face-up order ----------
{
  const g = mk([6, 3, 5, 9], [7, 4, 1, 2]);
  play(g, 6, 7); // A's Fortune Teller loses -> B must play face up next
  assert.strictEqual(g.phase, 'choose');
  assert.strictEqual(g.view('b').mustFaceUp, 'me');
  assert.strictEqual(g.view('a').mustFaceUp, 'opp');
  assert.strictEqual(g.view('a').canPlay, false);
  assert.strictEqual(g.view('b').canPlay, true);
  const err = g.handle('a', { type: 'play', card: 3 });
  assert.ok(err && /face up first/.test(err), 'A is rejected until B has played: ' + err);
  assert.strictEqual(g.sides[0].pick, null);
  ok(g, 'b', { type: 'play', card: 4 });
  assert.strictEqual(g.view('a').opp.pick, 4, 'B\'s card is visible to A');
  assert.strictEqual(g.view('spectator').me.pick === null && g.view('spectator').opp.pick === 4 || g.view('spectator').me.pick === 4, true, 'spectators also see the face-up card');
  assert.strictEqual(g.view('a').canPlay, true);
  ok(g, 'a', { type: 'play', card: 3 });
  assert.strictEqual(g.table.length, 2);
  // flags clear after one encounter
  assert.strictEqual(g.faceUpSide(), null);
  assert.strictEqual(g.view('a').mustFaceUp, null);
  conserved(g);
}

// ---------- Inventor can flip a signet after the fact ----------
{
  const g = mk([15, 3], [16, 4]);
  play(g, 15, 16); // A loses; Inventor activates
  assert.strictEqual(g.phase, 'ability');
  assert.strictEqual(g.pending.purpose, 'plus');
  assert.deepStrictEqual(totals(g), [0, 1]);
  const a15 = uidOf(g, 0, 15), b16 = uidOf(g, 1, 16);
  assert.ok(g.handle('b', { type: 'choose', pick: { uid: a15 } }), 'only the activating player chooses');
  choose(g, 'a', { uid: a15 });
  assert.strictEqual(g.pending.purpose, 'minus');
  assert.ok(g.handle('a', { type: 'choose', pick: { uid: a15 } }), 'the second card must be a different one');
  assert.ok(g.handle('a', { type: 'choose', pick: { uid: 9999 } }), 'illegal card rejected');
  choose(g, 'a', { uid: b16 });
  assert.deepStrictEqual(totals(g), [1, 0], 'old encounter flipped: 18 vs 13');
  assert.strictEqual(g.phase, 'choose');
  conserved(g);
}
// ---------- Djinn wins immediately ----------
{
  const g = mk([8, 16], [7, 16]);
  play(g, 8, 7); // B's Palace Guard loses? no: 8 beats 7, B activates Palace Guard (+5 next card)
  assert.strictEqual(g.sides[1].bonus, 5);
  play(g, 16, 16); // B's Djinn is 21, A's Djinn (16) loses and activates
  assert.strictEqual(g.phase, 'ended');
  assert.strictEqual(g.winner, 'a');
  assert.ok(/Djinn/.test(g.reason));
  assert.ok(g.handle('a', { type: 'play', card: 3 }), 'no moves after the end');
}

// ---------- Treasurer: an extra signet counts ----------
{
  const g = mk([12, 3], [13, 4]);
  play(g, 12, 13); // A's Treasurer loses; B has 1
  assert.strictEqual(g.phase, 'ability');
  assert.strictEqual(g.pending.purpose, 'target');
  assert.strictEqual(g.pending.options.length, 2);
  choose(g, 'a', { uid: uidOf(g, 0, 12) });
  assert.deepStrictEqual(totals(g), [1, 1], 'extra signet on own card');
  assert.strictEqual(g.view('a').table[0].me.coins, 1);
  assert.strictEqual(g.table[0].cards[0].token, 'treasurer');
}
// Treasurer's signet disappears when its target is discarded; Void Mage removes the token
{
  const g = mk([12, 2, 3], [13, 3, 4]);
  play(g, 12, 13);
  choose(g, 'a', { uid: uidOf(g, 0, 12) });
  assert.deepStrictEqual(totals(g), [1, 1]);
  play(g, 2, 3); // A's Void Mage loses (2 < 3) -> removes the Treasurer token
  choose(g, 'a', { uid: uidOf(g, 0, 12) });
  assert.strictEqual(g.table[0].cards[0].token, null);
  assert.deepStrictEqual(totals(g), [0, 2]);
}

// ---------- Puppeteer ----------
{
  // opponent's hand empty -> the activating player wins
  const g = mk([10], [16]);
  play(g, 10, 16);
  assert.strictEqual(g.phase, 'ended');
  assert.strictEqual(g.winner, 'a');
  assert.deepStrictEqual(g.sides[1].discard, [16]);
  conserved(g);
}
{
  // otherwise a random card from their hand replaces it and decides the encounter
  const g = mk([10, 3], [16, 1, 2]);
  play(g, 10, 16);
  assert.strictEqual(g.phase, 'choose');
  const enc = g.table[0];
  assert.ok([1, 2].includes(enc.cards[1].n));
  assert.deepStrictEqual(g.sides[1].discard, [16]);
  assert.deepStrictEqual(totals(g), [1, 0], 'A\'s 10 beats the replacement');
  conserved(g);
}

// ---------- other abilities ----------
{
  // Surgeon: -5 on the opposing card
  const g = mk([3, 9], [4, 9]);
  play(g, 3, 4);
  assert.strictEqual(g.table[0].cards[1].mod, -5);
  assert.deepStrictEqual(totals(g), [1, 0]);
}
{
  // Saboteur: opponent discards 2 off the deck
  const g = mk([5], [6]);
  const top = g.sides[1].deck.slice(0, 2);
  play(g, 5, 6);
  assert.deepStrictEqual(g.sides[1].discard, top);
  conserved(g);
}
{
  // Palace Guard: +5 on the next card
  const g = mk([7, 6], [8, 5]);
  play(g, 7, 8);
  play(g, 6, 5);
  assert.strictEqual(g.table[1].cards[0].mod, 5);
  assert.strictEqual(g.sides[0].bonus, 0, 'bonus is cleared once used');
}
{
  // Ambusher: discard a faction from hand (Dynasty = multiples of 4)
  const g = mk([9, 3], [10, 4, 8, 1]);
  play(g, 9, 10);
  assert.strictEqual(g.pending.purpose, 'faction');
  assert.ok(g.handle('a', { type: 'choose', pick: { faction: 7 } }));
  choose(g, 'a', { faction: 0 });
  assert.deepStrictEqual(g.sides[1].discard.sort(), [4, 8]);
  assert.ok(!g.sides[1].hand.some((n) => n % 4 === 0));
  conserved(g);
}
{
  // Clockmaker: +3 to your card in the previous encounter and to the next card
  const g = mk([9, 11, 3], [16, 12, 4]);
  play(g, 9, 16); // Ambusher loses; choose a faction
  choose(g, 'a', { faction: 1 });
  play(g, 11, 12); // Clockmaker loses, previous encounter card gets +3
  assert.strictEqual(g.table[0].cards[0].mod, 3);
  assert.strictEqual(g.sides[0].bonus, 3);
}
{
  // Swamp Guardian with an empty deck draws nothing; Magistra copies Surgeon (-5 on Magistra's opposing card)
  const g = mk([3, 14, 9], [16, 15, 4]);
  play(g, 3, 16); // Surgeon loses: B's 16 -> 11
  assert.strictEqual(g.table[0].cards[1].mod, -5);
  play(g, 14, 15); // Magistra (14) loses to Inventor (15): options = my played cards with influence >= 14, not Magistra -> none (Surgeon is 3)
  assert.strictEqual(g.phase, 'choose', 'no valid copy: nothing happens');
}
{
  // Magistra copies Inventor (influence 15 >= 14) and the copied ability asks for its own choices
  const g = mk([15, 14, 3], [2, 16, 4]);
  play(g, 15, 2); // A wins; B's Void Mage activates: remove modifiers from any card
  choose(g, 'b', { uid: uidOf(g, 0, 15) });
  assert.strictEqual(g.phase, 'choose');
  play(g, 14, 16); // Magistra loses to Djinn
  assert.strictEqual(g.phase, 'ability');
  assert.strictEqual(g.pending.purpose, 'copy');
  assert.strictEqual(g.pending.options.length, 1);
  assert.ok(g.handle('b', { type: 'choose', pick: { uid: uidOf(g, 0, 15) } }), 'only the activator chooses');
  choose(g, 'a', { uid: uidOf(g, 0, 15) });
  assert.strictEqual(g.pending.as, 15);
  assert.strictEqual(g.pending.purpose, 'plus', 'the copied ability asks for its own choices');
  choose(g, 'a', { uid: uidOf(g, 0, 14) });
  choose(g, 'a', { uid: uidOf(g, 1, 16) });
  assert.strictEqual(g.table[1].cards[0].mod, 3);
  assert.strictEqual(g.table[1].cards[1].mod, -3);
  assert.deepStrictEqual(totals(g), [2, 0], 'Magistra 17 vs Djinn 13 flips the encounter');
  conserved(g);
}
{
  // No valid card to copy: the ability does nothing
  const g = mk([3, 14, 9], [16, 15, 4]);
  play(g, 3, 16); // Surgeon loses: B's 16 -> 11
  assert.strictEqual(g.table[0].cards[1].mod, -5);
  play(g, 14, 15); // Magistra loses; Surgeon (3) is too weak to copy
  assert.strictEqual(g.phase, 'choose');
}
{
  // Magistra copying an ongoing ability marks itself with the copied ability (Treasurer boosted to 17 by Palace Guard)
  const g = mk([7, 12, 14, 3], [8, 13, 15, 4]);
  play(g, 7, 8); // Palace Guard loses: A's next card gets +5
  play(g, 12, 13); // Treasurer 17 beats Swamp Guardian 13: no ability for A
  assert.strictEqual(g.table[1].cards[0].mod, 5);
  play(g, 14, 15); // Magistra loses
  assert.strictEqual(g.pending.options.length, 1, 'only the Treasurer qualifies (17 >= 14)');
  choose(g, 'a', { uid: uidOf(g, 0, 12) });
  assert.strictEqual(g.pending.purpose, 'target');
  const mag = uidOf(g, 0, 14);
  choose(g, 'a', { uid: mag });
  const m = g.allCards().find((c) => c.uid === mag);
  assert.strictEqual(m.token, 'treasurer');
  assert.strictEqual(m.copied, 12);
  assert.deepStrictEqual(totals(g), [2, 2]); // B: enc 1 and 3; A: enc 2 and the extra signet
}

// ---------- no card to play / 5 signets ----------
{
  // neither player can play: level signets is a draw
  const g = mk([10], [10]);
  g.sides[0].deck = [];
  g.sides[1].deck = [];
  play(g, 10, 10);
  assert.strictEqual(g.phase, 'ended');
  assert.strictEqual(g.winner, null, 'neither can play and signets are level -> draw');
}
{
  const g = mk([3, 9], [4]);
  g.sides[0].deck = [];
  g.sides[1].deck = [];
  play(g, 3, 4);
  assert.strictEqual(g.phase, 'ended');
  assert.strictEqual(g.winner, 'a', 'B has no card -> A wins');
}
{
  const g = mk([3], [4, 9]);
  g.sides[0].deck = [];
  g.sides[1].deck = [];
  play(g, 3, 4);
  assert.strictEqual(g.winner, 'b');
}
{
  // most signets wins when neither can play
  const g = mk([16], [4]);
  g.sides[0].deck = [];
  g.sides[1].deck = [];
  play(g, 16, 4); // B's Mediator loses, but the tie token makes it 0-0: draw
  assert.strictEqual(g.phase, 'ended');
  assert.strictEqual(g.winner, null);
  const h = mk([16], [13]);
  h.sides[0].deck = [];
  h.sides[1].deck = [];
  play(h, 16, 13);
  assert.strictEqual(h.winner, 'a', 'A has more signets');
}
{
  // 5 signets while ahead wins at the end of the round
  const g = mk([16, 15, 14, 12, 11], [5, 13, 8, 6, 7]);
  play(g, 16, 5);
  play(g, 15, 13);
  play(g, 14, 8);
  play(g, 12, 6); // B's Fortune Teller loses: A must play face up first next round
  assert.deepStrictEqual(totals(g), [4, 0]);
  assert.strictEqual(g.phase, 'choose');
  play(g, 11, 7);
  assert.strictEqual(g.phase, 'ended');
  assert.strictEqual(g.winner, 'a');
  conserved(g);
}
{
  // forfeit hands the win to the other player
  const f = mk([3], [4]);
  assert.strictEqual(f.forfeit('a'), true);
  assert.strictEqual(f.winner, 'b');
  assert.strictEqual(f.forfeit('b'), false, 'already over');
  assert.strictEqual(f.forfeit('nobody'), false);
  assert.strictEqual(f.hasPlayer('a'), true);
  assert.strictEqual(f.hasPlayer('zz'), false);
}

// ---------- rematch ----------
{
  const g = mk([3], [4]);
  assert.ok(g.handle('a', { type: 'rematch' }), 'not over yet');
  g.forfeit('a');
  ok(g, 'b', { type: 'rematch' });
  assert.strictEqual(g.phase, 'choose');
  assert.strictEqual(g.sides[0].hand.length, 5);
  conserved(g);
}

// ---------- random full games: terminate, never throw, conserve 32 cards ----------
function simulate(seed) {
  const r = rng(seed);
  const g = new cardia.Game([A, B], { rng: rng(seed * 7 + 3) });
  const pickRand = (arr) => arr[Math.floor(r() * arr.length)];
  let steps = 0;
  conserved(g, `seed ${seed} start`);
  while (g.phase !== 'ended') {
    assert.ok(++steps < 400, `seed ${seed}: game did not terminate`);
    if (g.phase === 'choose') {
      const order = r() < 0.5 ? ['a', 'b'] : ['b', 'a'];
      let moved = false;
      for (const pid of order) {
        const v = g.view(pid);
        if (!v.canPlay) continue;
        assert.strictEqual(g.handle(pid, { type: 'play', card: pickRand(v.me.hand) }), null);
        moved = true;
        break;
      }
      assert.ok(moved, `seed ${seed}: someone must be able to play`);
    } else {
      const p = g.pending;
      const pid = g.players[p.side].id;
      const v = g.view(pid);
      assert.ok(v.pending.byMe && v.pending.options.length > 0);
      assert.strictEqual(g.handle(pid, { type: 'choose', pick: pickRand(v.pending.options) }), null);
    }
    conserved(g, `seed ${seed} step ${steps}`);
    // views never leak the other player's hand or hidden pick
    for (const pid of ['a', 'b']) {
      const v = g.view(pid);
      assert.ok(!('hand' in v.opp));
      if (g.faceUpSide() !== 1 - g.idx(pid)) assert.strictEqual(v.opp.pick, null);
    }
  }
  assert.ok(g.winner === null || g.winner === 'a' || g.winner === 'b');
  assert.ok(g.round <= 40);
  return g;
}
{
  const results = { a: 0, b: 0, draw: 0 };
  const N = 3000;
  for (let seed = 1; seed <= N; seed++) {
    const g = simulate(seed);
    results[g.winner === null ? 'draw' : g.winner]++;
  }
  assert.strictEqual(results.a + results.b + results.draw, N);
  assert.ok(results.a > N * 0.3 && results.b > N * 0.3, 'both seats win about equally: ' + JSON.stringify(results));
  console.log(`cardia engine: ${N} random games OK`, results);
}

console.log('cardia engine tests: OK');
