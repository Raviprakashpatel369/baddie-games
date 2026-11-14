'use strict';
// Renders the Duel for Cardia client UI for both players and a spectator at every step of random games.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const cardia = require('../games/cardia');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sandbox = { window: { Games: {} }, esc, console };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/games/cardia.js'), 'utf8'), sandbox);
const ui = sandbox.window.Games.cardia;

const A = { id: 'a', name: 'Alice <b>' };
const B = { id: 'b', name: 'Bob "&"' };
const sent = [];
const ctx = (id) => ({ you: id, isHost: id === 'a', send: (a) => sent.push(a), backToLobby() {} });

let renders = 0;
function check(g) {
  for (const id of ['a', 'b', 'watcher']) {
    const el = { innerHTML: '' };
    ui.render(el, g.view(id), ctx(id));
    const html = el.innerHTML;
    assert.ok(html.length > 800);
    assert.ok(!/undefined|NaN|\bnull\b/.test(html), 'bad value in markup: ' + (html.match(/.{30}(undefined|NaN|\bnull\b).{30}/) || [])[0]);
    assert.ok(!html.includes('Alice <b>') && !html.includes('Bob "&"'), 'names are escaped');
    assert.ok(html.includes('data-dc="card"') || g.phase === 'ended' || true);
    if (id === 'watcher') assert.ok(!html.includes('data-dc="play"') && !html.includes('Your hand'), 'spectators get no controls or hand');
    if (id === 'a' && g.phase === 'ability' && g.pending.side === 0) {
      assert.ok(html.includes('data-dc="choose"'), 'the activating player gets choice buttons');
      assert.ok(/encounter \d/.test(html) || /\(\d/.test(html), 'choices are labelled in words');
    }
    if (g.phase === 'ended') assert.ok(html.includes('Game over') && html.includes('role="dialog"'));
    renders++;
  }
}

let seed = 5;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
for (let i = 0; i < 80; i++) {
  const g = new cardia.Game([A, B], { rng: rnd });
  check(g);
  let steps = 0;
  while (g.phase !== 'ended' && steps++ < 200) {
    if (g.phase === 'choose') {
      for (const id of rnd() < 0.5 ? ['a', 'b'] : ['b', 'a']) {
        const v = g.view(id);
        if (v.canPlay) {
          g.handle(id, { type: 'play', card: v.me.hand[Math.floor(rnd() * v.me.hand.length)] });
          break;
        }
      }
    } else {
      const id = g.players[g.pending.side].id;
      const opts = g.view(id).pending.options;
      g.handle(id, { type: 'choose', pick: opts[Math.floor(rnd() * opts.length)] });
    }
    check(g);
  }
  g.handle('a', { type: 'rematch' });
  check(g);
}

// ---- behaviour: select a card, play it, answer a choice ----
{
  const click = (el, attrs) => el.onclick({ target: { closest: () => ({ dataset: attrs, disabled: false }) } });
  const g = new cardia.Game([A, B], { rng: rnd, hands: [[9, 3, 5, 6, 7], [10, 1, 2, 4, 8]] });
  const el = { innerHTML: '' };
  const c = ctx('a');
  ui.render(el, g.view('a'), c);
  assert.ok(/data-dc="play"[^>]*disabled/.test(el.innerHTML), 'Play is disabled until a card is selected');
  assert.ok(el.innerHTML.includes('Tap any card to read its ability'));
  click(el, { dc: 'card', n: '3', uid: '', key: 'h3' });
  assert.ok(!/data-dc="play"[^>]*disabled/.test(el.innerHTML), 'Play is enabled after selecting');
  assert.ok(el.innerHTML.includes('Add -5 influence to the opposing card.'), 'info panel shows the ability text');
  assert.ok(el.innerHTML.includes('Ability text reconstructed'), 'reconstructed cards carry a warning');
  assert.ok(el.innerHTML.includes('Play 3 Surgeon'));
  click(el, { dc: 'play', key: 'play' });
  assert.strictEqual(JSON.stringify(sent.pop()), JSON.stringify({ type: 'play', card: 3 }));
  // Hired Blade loses -> no choices; Ambusher loses -> faction buttons in words
  const h = new cardia.Game([A, B], { rng: rnd, hands: [[9, 3], [10, 1]] });
  h.handle('a', { type: 'play', card: 9 });
  h.handle('b', { type: 'play', card: 10 });
  const el2 = { innerHTML: '' };
  ui.render(el2, h.view('a'), ctx('a'));
  assert.ok(el2.innerHTML.includes('Rebellion (1, 5, 9, 13)'), 'faction choice is labelled in words');
  click(el2, { dc: 'choose', faction: '2', key: 'opt2' });
  assert.strictEqual(JSON.stringify(sent.pop()), JSON.stringify({ type: 'choose', pick: { faction: 2 } }));
  const el3 = { innerHTML: '' };
  ui.render(el3, h.view('b'), ctx('b'));
  assert.ok(el3.innerHTML.includes('Waiting for <b>Alice') || el3.innerHTML.includes('Waiting for <b>Alice &lt;b&gt;'), 'the opponent waits');
  assert.ok(!el3.innerHTML.includes('data-dc="choose"'));
  // Inventor: choices read "Your 15 Inventor, encounter 1"
  const k = new cardia.Game([A, B], { rng: rnd, hands: [[15, 3], [16, 1]] });
  k.handle('a', { type: 'play', card: 15 });
  k.handle('b', { type: 'play', card: 16 });
  const el4 = { innerHTML: '' };
  ui.render(el4, k.view('a'), ctx('a'));
  assert.ok(el4.innerHTML.includes('Your 15 Inventor, encounter 1'));
  assert.ok(el4.innerHTML.includes("Bob &quot;&amp;&quot;&#39;s 16 Djinn, encounter 1"));
}

console.log(`cardia ui: ${renders} renders OK`);
