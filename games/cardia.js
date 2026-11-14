'use strict';
// "Duel for Cardia" (Deck I, no locations) for exactly two players, plus spectators.
// Pure game logic, no networking and no DOM.
// Game interface (shared by all games): constructor(players), handle(pid, action),
// view(pid), actor(), autoAct(pid).  Extra hooks used by the server for games that opt in:
// forfeit(pid) (player left / went offline -> the other player wins) and hasPlayer(pid).
//
// State machine:  choose  ->  (ability, only when the activating player must choose)  ->  next round
//                 choose / ability  ->  ended
// Signets are never stored: analyze() recomputes them from the table every time.

const FACTIONS = ['Dynasty', 'Rebellion', 'Academy', 'Guild']; // index = card number % 4
const SIGNETS_TO_WIN = 5;
const HAND_SIZE = 5;
const COUNT = 16;

// kind: I = instant, O = ongoing.  recon: the rulebook doesn't print the text, so the wording is a best guess.
const CARDS = {
  1: { name: 'Hired Blade', kind: 'I', text: 'Discard this card and the opposing card.' },
  2: { name: 'Void Mage', kind: 'I', recon: true, text: 'Remove all modifiers and ongoing tokens from any one played card.' },
  3: { name: 'Surgeon', kind: 'I', recon: true, text: 'Add -5 influence to the opposing card.' },
  4: { name: 'Mediator', kind: 'O', text: 'This encounter is a tie.' },
  5: { name: 'Saboteur', kind: 'I', text: 'Your opponent discards the top 2 cards of their deck.' },
  6: { name: 'Fortune Teller', kind: 'I', text: 'In the next encounter your opponent plays their card face up before you choose yours.' },
  7: { name: 'Palace Guard', kind: 'I', recon: true, text: 'Add +5 influence to the next card you play.' },
  8: { name: 'Judge', kind: 'O', text: 'You win all tied encounters (including upcoming ones).' },
  9: { name: 'Ambusher', kind: 'I', text: 'Choose a faction. Your opponent discards all cards of that faction from their hand.' },
  10: { name: 'Puppeteer', kind: 'I', text: "Discard the opposing card. Your opponent replaces it with a random card from their hand; that card's influence decides this encounter." },
  11: { name: 'Clockmaker', kind: 'I', text: 'Add +3 to your card in the previous encounter and to the next card you play.' },
  12: { name: 'Treasurer', kind: 'O', recon: true, text: 'Place an additional signet on any played card.' },
  13: { name: 'Swamp Guardian', kind: 'I', text: 'Draw 1 card.' },
  14: { name: 'Magistra', kind: 'I', text: 'Copy and activate the ability of one of your played cards with at least as much influence as this card (not another Magistra).' },
  15: { name: 'Inventor', kind: 'I', text: 'Add +3 influence to any one card and -3 to any other card.' },
  16: { name: 'Djinn', kind: 'I', text: 'You immediately win the game.' },
};
const TOKEN_OF = { 4: 'mediator', 8: 'judge', 12: 'treasurer' };

const inf = (c) => c.n + c.mod;
const factionOf = (n) => n % 4;

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Which choices an ability needs, in order.
function todoFor(as) {
  return { 2: ['void'], 9: ['faction'], 12: ['target'], 14: ['copy'], 15: ['plus', 'minus'] }[as] || [];
}

class Cardia {
  // opts.rng: () => [0,1) for reproducible games.  opts.hands: [[...],[...]] starting hands (tests only).
  constructor(players, opts = {}) {
    if (!Array.isArray(players) || players.length !== 2) throw new Error('Duel for Cardia needs exactly two players');
    this.rng = opts.rng || Math.random;
    this.testHands = opts.hands || null;
    this.players = players.map((p) => ({ id: p.id, name: p.name }));
    this.reset();
  }

  // Called after the game is restored from a database snapshot (functions don't survive JSON).
  rehydrate() {
    this.rng = Math.random;
  }

  // ---------- setup ----------
  reset() {
    this.sides = this.players.map((_, i) => {
      const all = shuffle(Array.from({ length: COUNT }, (_, k) => k + 1), this.rng);
      let hand;
      let deck;
      if (this.testHands) {
        hand = this.testHands[i].slice();
        deck = all.filter((n) => !hand.includes(n));
      } else {
        hand = all.splice(0, HAND_SIZE);
        deck = all;
      }
      return { deck, hand, discard: [], faceUp: false, bonus: 0, pick: null };
    });
    this.testHands = null;
    this.table = []; // encounters: { id, cards: [card|null, card|null] }, index = player index
    this.nextUid = 1;
    this.nextEnc = 1;
    this.round = 0;
    this.phase = 'choose'; // choose | ability | ended
    this.pending = null;
    this.winner = null; // player id, or null for a draw (once phase === 'ended')
    this.reason = '';
    this.log = [];
    this.say('Both players start with 5 cards. First to 5 signets (and ahead) wins.');
    this.startRound();
  }

  say(msg) {
    this.log.push(msg);
    if (this.log.length > 60) this.log.shift();
  }

  idx(pid) {
    return this.players.findIndex((p) => p.id === pid);
  }
  hasPlayer(pid) {
    return this.idx(pid) >= 0;
  }
  nm(i) {
    return this.players[i].name;
  }
  lbl(card) {
    return `${this.nm(card.side)}'s ${card.n} ${CARDS[card.n].name}`;
  }

  // The server auto-plays for an offline actor; this game ends by forfeit instead (see server.js).
  actor() {
    return null;
  }
  autoAct() {}

  // ---------- table helpers ----------
  makeCard(side, n) {
    return { uid: this.nextUid++, side, n, mod: 0, token: null, copied: null, target: null };
  }

  allCards() {
    const out = [];
    for (const enc of this.table) for (const c of enc.cards) if (c) out.push(c);
    return out;
  }

  locate(uid) {
    for (const enc of this.table) for (const c of enc.cards) if (c && c.uid === uid) return { enc, card: c };
    return null;
  }

  discardFromTable(card) {
    const loc = this.locate(card.uid);
    if (!loc) return;
    loc.enc.cards[card.side] = null; // modifiers, token, copied ability and target go with the card
    this.sides[card.side].discard.push(card.n);
    if (!loc.enc.cards[0] && !loc.enc.cards[1]) this.table.splice(this.table.indexOf(loc.enc), 1);
  }

  draw(side) {
    const s = this.sides[side];
    if (!s.deck.length) return false;
    s.hand.push(s.deck.shift());
    return true;
  }

  // Signets, recomputed from the table. Returns per-side totals, per-card coins and per-encounter status.
  analyze() {
    const judge = [false, false];
    for (const c of this.allCards()) if (c.token === 'judge') judge[c.side] = true;
    const coins = new Map();
    const total = [0, 0];
    const encs = this.table.map((enc) => {
      const [a, b] = enc.cards;
      const gain = [0, 0];
      let tie = false;
      let winner = null;
      if (a && b) {
        tie = inf(a) === inf(b) || a.token === 'mediator' || b.token === 'mediator';
        if (!tie) {
          winner = inf(a) > inf(b) ? 0 : 1;
          gain[winner] = 1;
        } else {
          for (const s of [0, 1]) if (judge[s]) gain[s] = 1; // Judge: its owner wins every tie
        }
      }
      for (const s of [0, 1]) {
        if (enc.cards[s]) coins.set(enc.cards[s].uid, gain[s]);
        total[s] += gain[s];
      }
      return { id: enc.id, tie, winner };
    });
    for (const c of this.allCards()) {
      if (c.token !== 'treasurer' || c.target === null) continue;
      const t = this.locate(c.target); // target gone (discarded) -> the signet is gone too
      if (!t) continue;
      coins.set(t.card.uid, (coins.get(t.card.uid) || 0) + 1);
      total[t.card.side]++;
    }
    return { total, coins, encs };
  }

  signets() {
    return this.analyze().total;
  }

  // ---------- round flow ----------
  finish(winnerIdx, reason) {
    this.phase = 'ended';
    this.pending = null;
    this.winner = winnerIdx === null ? null : this.players[winnerIdx].id;
    this.reason = reason;
    this.say(reason);
  }

  finishBySignets(prefix) {
    const t = this.signets();
    if (t[0] === t[1]) this.finish(null, `${prefix}Draw — both players have ${t[0]} signets.`);
    else {
      const w = t[0] > t[1] ? 0 : 1;
      this.finish(w, `${prefix}${this.nm(w)} wins with the most signets (${t[w]} to ${t[1 - w]}).`);
    }
  }

  startRound() {
    const empty = this.sides.map((s) => s.hand.length === 0);
    if (empty[0] && empty[1]) return this.finishBySignets('Nobody can play a card. ');
    for (const i of [0, 1]) {
      if (empty[i]) return this.finish(1 - i, `${this.nm(i)} has no card to play — ${this.nm(1 - i)} wins!`);
    }
    this.round++;
    this.phase = 'choose';
    for (const s of this.sides) s.pick = null;
    const fu = this.faceUpSide();
    this.say(
      fu === null
        ? `Round ${this.round}: choose a card.`
        : `Round ${this.round}: ${this.nm(fu)} must play face up first.`
    );
  }

  // The side that has to play first, face up (exactly one Fortune Teller flag), else null (blind).
  faceUpSide() {
    const [a, b] = this.sides.map((s) => s.faceUp);
    if (a === b) return null;
    return a ? 0 : 1;
  }

  reveal() {
    const cards = this.sides.map((s, i) => {
      const c = this.makeCard(i, s.pick);
      c.mod = s.bonus; // waiting "next card" bonuses (Palace Guard, Clockmaker)
      s.bonus = 0;
      s.hand.splice(s.hand.indexOf(s.pick), 1);
      s.pick = null;
      s.faceUp = false; // Fortune Teller flags last one encounter
      return c;
    });
    this.table.push({ id: this.nextEnc++, cards });
    const [a, b] = cards;
    this.say(`Encounter ${this.table.length}: ${this.lbl(a)} (${inf(a)}) vs ${this.lbl(b)} (${inf(b)}).`);
    if (inf(a) === inf(b)) {
      this.say('A tie — no signet and no ability.');
      return this.endOfRound();
    }
    const loser = inf(a) < inf(b) ? a : b;
    this.say(`${this.nm(1 - loser.side)} wins the encounter and gets a signet.`);
    this.startAbility(loser);
  }

  endOfRound() {
    const t = this.signets();
    this.say(`Signets: ${this.nm(0)} ${t[0]} – ${t[1]} ${this.nm(1)}.`);
    if (Math.max(t[0], t[1]) >= SIGNETS_TO_WIN && t[0] !== t[1]) {
      const w = t[0] > t[1] ? 0 : 1;
      return this.finish(w, `${this.nm(w)} wins with ${t[w]} signets!`);
    }
    if (Math.min(t[0], t[1]) >= SIGNETS_TO_WIN) this.say('Both players have 5+ signets and are level — play on!');
    this.draw(0);
    this.draw(1);
    this.startRound();
  }

  // ---------- abilities ----------
  startAbility(card) {
    const info = CARDS[card.n];
    this.pending = {
      side: card.side,
      uid: card.uid,
      src: card.n,
      as: card.n, // the ability being run (differs from src when Magistra copies)
      copied: null,
      todo: todoFor(card.n),
      picks: {},
      purpose: null,
      options: [],
    };
    this.say(`${this.nm(card.side)} activates ${info.name}.`);
    this.advance();
  }

  options(p, purpose) {
    const all = this.allCards();
    switch (purpose) {
      case 'void':
      case 'target':
        return all.map((c) => ({ uid: c.uid }));
      case 'plus':
        return p.as === 15 && all.length < 2 ? [] : all.map((c) => ({ uid: c.uid }));
      case 'minus':
        return all.filter((c) => c.uid !== p.picks.plus).map((c) => ({ uid: c.uid }));
      case 'faction':
        return [0, 1, 2, 3].map((f) => ({ faction: f }));
      case 'copy': {
        const src = this.locate(p.uid).card;
        return all
          .filter((c) => c.side === p.side && c.uid !== src.uid && c.n !== 14 && inf(c) >= inf(src))
          .map((c) => ({ uid: c.uid }));
      }
      default:
        return [];
    }
  }

  // Ask for the next needed choice, or run the ability once all choices are in.
  advance() {
    const p = this.pending;
    if (p.todo.length) {
      const purpose = p.todo[0];
      const opts = this.options(p, purpose);
      if (!opts.length) {
        this.say('Nothing valid to choose — the ability does nothing.');
        this.pending = null;
        return this.endOfRound();
      }
      p.purpose = purpose;
      p.options = opts;
      this.phase = 'ability';
      return;
    }
    this.run(p);
    this.pending = null;
    if (this.phase !== 'ended') {
      this.phase = 'choose';
      this.endOfRound();
    }
  }

  run(p) {
    const me = p.side;
    const opp = 1 - me;
    const loc = this.locate(p.uid);
    if (!loc) return;
    const { enc, card } = loc;
    const pk = p.picks;
    const cardOf = (uid) => (this.locate(uid) || {}).card;
    switch (p.as) {
      case 1:
        this.say(`${CARDS[card.n].name} discards both cards of this encounter.`);
        for (const c of [...enc.cards]) if (c) this.discardFromTable(c);
        break;
      case 2: {
        const t = cardOf(pk.void);
        if (!t) break;
        Object.assign(t, { mod: 0, token: null, copied: null, target: null });
        this.say(`Modifiers and tokens removed from ${this.lbl(t)}.`);
        break;
      }
      case 3: {
        const t = enc.cards[opp];
        if (t) {
          t.mod -= 5;
          this.say(`${this.lbl(t)} gets -5 influence.`);
        }
        break;
      }
      case 4:
      case 8:
      case 12:
        card.token = TOKEN_OF[p.as];
        if (p.copied) card.copied = p.copied;
        if (p.as === 12) card.target = pk.target;
        this.say(`${this.lbl(card)} now has an active ${card.token} token.`);
        break;
      case 5: {
        const s = this.sides[opp];
        const gone = s.deck.splice(0, 2);
        s.discard.push(...gone);
        this.say(`${this.nm(opp)} discards ${gone.length} card(s) from the top of their deck${gone.length ? ': ' + gone.join(', ') : ''}.`);
        break;
      }
      case 6:
        this.sides[opp].faceUp = true;
        this.say(`Next round ${this.nm(opp)} must play face up first.`);
        break;
      case 7:
        this.sides[me].bonus += 5;
        this.say(`${this.nm(me)}'s next card gets +5.`);
        break;
      case 9: {
        const f = pk.faction;
        const s = this.sides[opp];
        const gone = s.hand.filter((n) => factionOf(n) === f);
        s.hand = s.hand.filter((n) => factionOf(n) !== f);
        s.discard.push(...gone);
        this.say(`${this.nm(opp)} discards ${gone.length} ${FACTIONS[f]} card(s) from hand${gone.length ? ': ' + gone.join(', ') : ''}.`);
        break;
      }
      case 10: {
        const old = enc.cards[opp];
        if (old) this.discardFromTable(old);
        const hand = this.sides[opp].hand;
        if (!hand.length) return this.finish(me, `${this.nm(opp)} has no card to replace it — ${this.nm(me)} wins!`);
        const n = hand.splice(Math.floor(this.rng() * hand.length), 1)[0];
        const fresh = this.makeCard(opp, n);
        enc.cards[opp] = fresh;
        this.say(`${this.nm(opp)} replaces it with a random ${n} ${CARDS[n].name} — its influence decides this encounter.`);
        break;
      }
      case 11: {
        const i = this.table.indexOf(enc);
        const prev = i > 0 ? this.table[i - 1].cards[me] : null;
        if (prev) {
          prev.mod += 3;
          this.say(`${this.lbl(prev)} gets +3 influence.`);
        }
        this.sides[me].bonus += 3;
        this.say(`${this.nm(me)}'s next card gets +3.`);
        break;
      }
      case 13:
        this.say(this.draw(me) ? `${this.nm(me)} draws a card.` : `${this.nm(me)} has no card to draw.`);
        break;
      case 15: {
        const up = cardOf(pk.plus);
        const down = cardOf(pk.minus);
        if (up) up.mod += 3;
        if (down) down.mod -= 3;
        if (up && down) this.say(`${this.lbl(up)} gets +3, ${this.lbl(down)} gets -3.`);
        break;
      }
      case 16:
        return this.finish(me, `${this.nm(me)}'s Djinn grants the win!`);
      default:
        break;
    }
  }

  // ---------- actions ----------
  handle(pid, a) {
    if (!a || typeof a !== 'object') return 'Bad action';
    const si = this.idx(pid);
    if (si < 0) return 'Spectators cannot act';

    if (a.type === 'rematch') {
      if (this.phase !== 'ended') return 'Game is not over';
      this.reset();
      return null;
    }
    if (this.phase === 'ended') return 'Game is over';

    if (a.type === 'play') {
      if (this.phase !== 'choose') return 'Not time to choose a card';
      const s = this.sides[si];
      if (s.pick !== null) return 'You already chose a card';
      if (!Number.isInteger(a.card) || !s.hand.includes(a.card)) return 'That card is not in your hand';
      const fu = this.faceUpSide();
      if (fu !== null && fu !== si && this.sides[fu].pick === null) {
        return `Wait — ${this.nm(fu)} must play face up first`;
      }
      s.pick = a.card;
      if (fu === si) this.say(`${this.nm(si)} plays face up: ${a.card} ${CARDS[a.card].name}.`);
      else this.say(`${this.nm(si)} has chosen a card.`);
      if (this.sides.every((x) => x.pick !== null)) this.reveal();
      return null;
    }

    if (a.type === 'choose') {
      const p = this.pending;
      if (this.phase !== 'ability' || !p) return 'There is nothing to choose right now';
      if (p.side !== si) return `Waiting for ${this.nm(p.side)} to choose`;
      const v = a.pick;
      if (!v || typeof v !== 'object') return 'Bad choice';
      const opt = p.options.find((o) => ('uid' in o ? v.uid === o.uid : v.faction === o.faction));
      if (!opt) return 'That is not a legal choice';
      p.picks[p.purpose] = 'uid' in opt ? opt.uid : opt.faction;
      p.todo.shift();
      if (p.purpose === 'copy') {
        const src = this.locate(opt.uid).card;
        p.as = src.n;
        p.copied = src.n;
        p.todo = todoFor(src.n);
        this.say(`Magistra copies ${CARDS[src.n].name}.`);
      }
      this.advance();
      return null;
    }
    return 'Bad action';
  }

  // A player left or went offline: the other player wins.
  forfeit(pid) {
    const i = this.idx(pid);
    if (i < 0 || this.phase === 'ended') return false;
    this.finish(1 - i, `${this.nm(i)} left the game — ${this.nm(1 - i)} wins!`);
    return true;
  }

  // ---------- view ----------
  view(pid) {
    const mi = this.idx(pid);
    const player = mi >= 0;
    const me = player ? mi : 0; // spectators watch from the first player's seat
    const opp = 1 - me;
    const an = this.analyze();
    const fu = this.faceUpSide();
    const cv = (c) => c && { uid: c.uid, n: c.n, mod: c.mod, token: c.token, copied: c.copied, coins: an.coins.get(c.uid) || 0 };
    const side = (i) => {
      const s = this.sides[i];
      const picked = s.pick !== null;
      return {
        id: this.players[i].id,
        name: this.players[i].name,
        handCount: s.hand.length - (picked ? 1 : 0),
        deckCount: s.deck.length,
        discard: s.discard.slice(),
        signets: an.total[i],
        picked,
        faceUp: s.faceUp,
      };
    };
    const mine = side(me);
    const theirs = side(opp);
    const ms = this.sides[me];
    const os = this.sides[opp];
    // A pick is only visible to its owner, or to everybody once it is played face up (Fortune Teller).
    const pickOf = (i, own) => {
      const s = this.sides[i];
      if (s.pick === null) return null;
      return own || (fu === i) ? s.pick : null;
    };
    const handNow = player ? ms.hand.filter((n) => n !== ms.pick) : [];
    const waiting = fu !== null && fu !== me && this.sides[fu].pick === null ? this.nm(fu) : null;
    const p = this.pending;
    return {
      type: 'cardia',
      role: player ? 'player' : 'spectator',
      phase: this.phase,
      round: this.round,
      cards: Object.entries(CARDS).map(([n, c]) => ({ n: Number(n), name: c.name, kind: c.kind, text: c.text, recon: !!c.recon })),
      factions: FACTIONS,
      me: { ...mine, hand: handNow, pick: pickOf(me, player) },
      opp: { ...theirs, pick: pickOf(opp, false) },
      table: this.table.map((enc, k) => ({
        id: enc.id,
        n: k + 1,
        me: cv(enc.cards[me]),
        opp: cv(enc.cards[opp]),
        tie: an.encs[k].tie,
      })),
      mustFaceUp: fu === null ? null : fu === me ? 'me' : 'opp',
      waitFor: player ? waiting : null,
      canPlay: player && this.phase === 'choose' && ms.pick === null && !waiting,
      pending: p && {
        by: this.players[p.side].id,
        byMe: player && p.side === mi,
        srcUid: p.uid,
        src: p.src,
        as: p.as,
        purpose: p.purpose,
        options: p.options,
        picks: p.picks,
      },
      winner: this.winner,
      reason: this.reason,
      leaveWarning: player && this.phase !== 'ended' ? 'Leaving now forfeits the game — your opponent wins.' : null,
      log: this.log.slice(-30),
    };
  }
}

module.exports = {
  id: 'cardia',
  name: 'Duel for Cardia',
  desc: 'Two players, Deck I. Pick a card at the same time, win encounters for signets, and use the abilities of the cards you lose with. First to 5 signets wins. Spectators welcome.',
  min: 2,
  max: 2,
  spectators: true,
  Game: Cardia,
  _internals: { CARDS, FACTIONS, inf, factionOf, SIGNETS_TO_WIN },
};
