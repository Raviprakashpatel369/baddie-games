'use strict';
window.Games = window.Games || {};
(function () {
  // Local-only UI state (never sent until the player commits).
  let selHand = null; // card number tapped in hand, not yet played
  let info = null; // { n, uid } card shown in the info panel
  let dismissed = false; // end-of-game dialog closed to look at the table
  let rulesOpen = false;
  let last = null;
  let lastRound = -1;
  let lastCols = -1;
  let tableScroll = 0;

  const TOKEN_WORD = { mediator: 'Mediator', judge: 'Judge', treasurer: 'Treasurer' };
  const num = (n) => String(Number(n));

  // ---------- small view helpers ----------
  const cardDef = (g, n) => g.cards.find((c) => c.n === n);
  const facName = (g, n) => g.factions[n % 4];
  const infl = (c) => c.n + c.mod;

  function findCard(g, uid) {
    for (const enc of g.table) {
      if (enc.me && enc.me.uid === uid) return { c: enc.me, enc, mine: true };
      if (enc.opp && enc.opp.uid === uid) return { c: enc.opp, enc, mine: false };
    }
    return null;
  }

  function modText(c) {
    if (!c.mod) return '';
    return c.mod > 0 ? `${c.n}+${c.mod}` : `${c.n}-${Math.abs(c.mod)}`;
  }

  function coins(count) {
    return count > 0 ? `<span class="dc-coins" aria-hidden="true">${'<i></i>'.repeat(count)}</span>` : '';
  }

  // One card. `c` is { n, mod?, token?, coins?, uid? }.
  function cardBtn(g, c, o = {}) {
    const def = cardDef(g, c.n);
    const mod = c.mod || 0;
    const cur = c.n + mod;
    const bits = [`${def.name}`, `influence ${cur}`];
    if (mod) bits.push(`${c.n} ${mod > 0 ? 'plus' : 'minus'} ${Math.abs(mod)}`);
    bits.push(facName(g, c.n), def.kind === 'O' ? 'ongoing' : 'instant');
    if (c.token) bits.push(`active ${c.token} token`);
    if (c.coins) bits.push(`${c.coins} signet${c.coins > 1 ? 's' : ''}`);
    const label = `${o.owner ? o.owner + ' ' : ''}${bits.join(', ')}`;
    const cls = ['dc-card', 'f' + (c.n % 4)];
    if (o.sel) cls.push('sel');
    if (o.info) cls.push('info');
    if (c.token) cls.push('token');
    if (mod > 0) cls.push('up');
    if (mod < 0) cls.push('down');
    const attrs = `data-dc="card" data-n="${num(c.n)}" data-uid="${c.uid === undefined ? '' : num(c.uid)}" data-key="${o.key}"`;
    return `<button type="button" class="${cls.join(' ')}" ${attrs} aria-label="${esc(label)}" ${
      o.pressed === undefined ? '' : `aria-pressed="${o.pressed}"`
    }>
      <span class="dc-inf">${cur}</span>
      <span class="dc-mod">${modText(c)}</span>
      <span class="dc-nm">${esc(def.name)}</span>
      <span class="dc-fac">${esc(facName(g, c.n).charAt(0))}${def.kind === 'O' ? ' · O' : ''}</span>
      ${c.token ? `<span class="dc-token" aria-hidden="true" title="Active ${esc(TOKEN_WORD[c.token] || '')}">∞</span>` : ''}
      ${coins(c.coins || 0)}
    </button>`;
  }

  const backCard = (label) =>
    `<div class="dc-card back" role="img" aria-label="${esc(label)}"><span class="dc-inf">?</span></div>`;
  const slot = (label) => `<div class="dc-slot" role="img" aria-label="${esc(label)}"></div>`;

  function strip(g, s, who, own) {
    const pips = Array.from({ length: Math.max(5, s.signets) }, (_, i) => `<i class="${i < s.signets ? 'on' : ''}"></i>`).join('');
    const disc = s.discard.length ? `Discard pile: ${s.discard.join(', ')}` : 'Discard pile is empty';
    return `<section class="dc-strip ${own ? 'me' : 'opp'}" aria-label="${esc(who)}">
      <div class="dc-who"><b>${esc(s.name)}</b>${own ? ' <span class="pill you">you</span>' : ''}
        ${s.faceUp ? '<span class="pill hot">plays face up</span>' : ''}
        ${s.picked ? '<span class="pill ok">chosen</span>' : ''}</div>
      <ul class="dc-stats">
        <li>Hand <b>${s.handCount}</b></li>
        <li>Deck <b>${s.deckCount}</b></li>
        <li title="${esc(disc)}">Discard <b>${s.discard.length}</b></li>
        <li class="sig" aria-label="${s.signets} of 5 signets">Signets <b>${s.signets}</b>/5 <span class="dc-pips" aria-hidden="true">${pips}</span></li>
      </ul>
    </section>`;
  }

  // ---------- table ----------
  function table(g, view) {
    const youOwner = view.spectator ? g.me.name + "'s" : 'Your';
    const oppOwner = view.spectator ? g.opp.name + "'s" : g.opp.name + "'s";
    const cols = g.table.map((enc) => {
      const top = enc.opp
        ? cardBtn(g, enc.opp, { owner: oppOwner, key: 't' + enc.opp.uid, info: info && info.uid === enc.opp.uid })
        : slot('empty');
      const bot = enc.me
        ? cardBtn(g, enc.me, { owner: youOwner, key: 't' + enc.me.uid, info: info && info.uid === enc.me.uid })
        : slot('empty');
      return `<div class="dc-col" role="group" aria-label="Encounter ${enc.n}${enc.tie ? ', tied' : ''}">
        <div class="dc-colhd">#${enc.n}${enc.tie ? ' <span class="tie">tie</span>' : ''}</div>${top}${bot}</div>`;
    });
    // "next" column: cards already chosen this round (hidden unless played face up)
    let nTop;
    if (g.opp.pick !== null) nTop = cardBtn(g, { n: g.opp.pick }, { owner: oppOwner + ' face-up', key: 'nopp', info: info && !info.uid && info.n === g.opp.pick });
    else if (g.opp.picked) nTop = backCard(`${g.opp.name} has chosen a card (hidden)`);
    else nTop = slot(`${g.opp.name} has not chosen yet`);
    let nBot;
    if (g.me.pick !== null) nBot = cardBtn(g, { n: g.me.pick }, { owner: youOwner + ' chosen', key: 'nme', info: info && !info.uid && info.n === g.me.pick });
    else if (g.me.picked) nBot = backCard(`${g.me.name} has chosen a card (hidden)`);
    else nBot = slot(view.spectator ? `${g.me.name} has not chosen yet` : 'You have not chosen yet');
    cols.push(`<div class="dc-col next" role="group" aria-label="Next encounter">
      <div class="dc-colhd">Next</div>${nTop}${nBot}</div>`);
    return `<div class="dc-table" tabindex="0" role="region" aria-label="Encounters, scrolls sideways">${cols.join('')}</div>`;
  }

  // ---------- info + choices ----------
  function infoPanel(g) {
    if (!info) return '<div class="dc-info muted" aria-live="polite">Tap any card to read its ability.</div>';
    const def = cardDef(g, info.n);
    const found = info.uid ? findCard(g, info.uid) : null;
    const c = found && found.c;
    const state = c
      ? `<p class="dc-state">Influence now <b>${infl(c)}</b>${c.mod ? ` (${modText(c)})` : ''}${
          c.token ? ` · active <b>${esc(TOKEN_WORD[c.token])}</b> token${c.copied ? ` (copied by Magistra from ${esc(cardDef(g, c.copied).name)})` : ''}` : ''
        }</p>`
      : '';
    return `<div class="dc-info" aria-live="polite">
      <h4><span class="dc-chip f${info.n % 4}">${info.n}</span> ${esc(def.name)}
        <small>${esc(facName(g, info.n))} · ${def.kind === 'O' ? 'Ongoing' : 'Instant'}</small></h4>
      <p>${esc(def.text)}</p>
      ${def.recon ? '<p class="dc-warn" role="note">⚠ Ability text reconstructed — check it against your card.</p>' : ''}
      ${state}
    </div>`;
  }

  function optionLabel(g, o, view) {
    if (o.faction !== undefined) {
      const nums = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].filter((n) => n % 4 === o.faction);
      return `${g.factions[o.faction]} (${nums.join(', ')})`;
    }
    const f = findCard(g, o.uid);
    if (!f) return 'Card';
    const owner = f.mine ? (view.spectator ? g.me.name + "'s" : 'Your') : g.opp.name + "'s";
    const now = f.c.mod ? ` (now ${infl(f.c)})` : '';
    return `${owner} ${f.c.n} ${cardDef(g, f.c.n).name}${now}, encounter ${f.enc.n}`;
  }

  function prompt(g, p) {
    const as = cardDef(g, p.as).name;
    const via = p.as !== p.src ? ` (copied by ${cardDef(g, p.src).name})` : '';
    const head = `<b>${esc(as)}</b>${via}: `;
    switch (p.purpose) {
      case 'copy':
        return `<b>${esc(as)}</b>: copy the ability of which of your played cards?`;
      case 'void':
        return head + 'remove all modifiers and tokens from which card?';
      case 'target':
        return head + 'put the extra signet on which card?';
      case 'plus':
        return head + 'give +3 influence to which card?';
      case 'minus':
        return head + 'give -3 influence to which other card?';
      case 'faction':
        return head + `which faction must ${esc(g.opp.name)} discard from hand?`;
      default:
        return head + 'choose';
    }
  }

  function choicePanel(g, view) {
    const p = g.pending;
    if (!p) return '';
    const by = p.by === g.me.id ? g.me : g.opp;
    if (!p.byMe) {
      const def = cardDef(g, p.as);
      return `<div class="dc-choice wait" role="status"><p>Waiting for <b>${esc(by.name)}</b> to choose — ${esc(def.name)}: ${esc(def.text)}</p></div>`;
    }
    const btns = p.options
      .map((o, i) => {
        const val = o.faction !== undefined ? `data-faction="${num(o.faction)}"` : `data-uid="${num(o.uid)}"`;
        return `<button type="button" class="btn dc-opt" data-dc="choose" ${val} data-key="opt${i}">${esc(optionLabel(g, o, view))}</button>`;
      })
      .join('');
    return `<div class="dc-choice mine" role="group" aria-label="Your choice"><p>${prompt(g, p)}</p><div class="dc-opts">${btns}</div></div>`;
  }

  function status(g, view) {
    if (g.phase === 'ended') return 'Game over.';
    if (g.phase === 'ability') {
      const by = g.pending.by === g.me.id ? g.me : g.opp;
      return g.pending.byMe ? 'Make your choice below.' : `${by.name} is choosing…`;
    }
    const head = `Round ${g.round}`;
    if (view.spectator) {
      if (g.mustFaceUp) return `${head}: ${g.mustFaceUp === 'me' ? g.me.name : g.opp.name} plays face up first.`;
      return `${head}: both players choose in secret.`;
    }
    if (g.mustFaceUp === 'me') return `${head}: Fortune Teller — you play face up first. ${g.me.picked ? 'Waiting for your opponent…' : 'Choose a card.'}`;
    if (g.mustFaceUp === 'opp') {
      return g.opp.picked
        ? `${head}: ${g.opp.name} played face up — now choose your card.`
        : `${head}: Fortune Teller — ${g.opp.name} must play face up first.`;
    }
    return g.me.picked ? `${head}: waiting for ${g.opp.name}…` : `${head}: choose a card, then press Play.`;
  }

  function overlay(g, view) {
    if (g.phase !== 'ended' || dismissed) return '';
    const draw = g.winner === null;
    const won = !view.spectator && g.winner === g.me.id;
    const winnerName = g.winner === g.me.id ? g.me.name : g.opp.name;
    const title = draw ? 'Draw' : view.spectator ? `${esc(winnerName)} wins!` : won ? '🏆 You win!' : `😬 ${esc(winnerName)} wins!`;
    return `<div class="overlay dc-over" role="dialog" aria-modal="true" aria-label="Game over"><div class="card">
      <h2>${title}</h2>
      <p>${esc(g.reason)}</p>
      ${view.spectator ? '' : '<button class="btn primary" data-dc="rematch" data-key="rematch">Play again</button>'}
      <button class="btn" data-dc="dismiss" style="width:100%;margin-top:8px" data-key="dismiss">Look at the table</button>
      ${view.isHost ? '<button class="btn" data-dc="lobby" style="width:100%;margin-top:8px">Back to lobby</button>' : ''}
    </div></div>`;
  }

  function playLabel(g) {
    if (g.phase !== 'choose') return g.phase === 'ended' ? 'Game over' : 'Waiting…';
    if (g.me.picked) return 'Waiting for opponent…';
    if (g.waitFor) return `Wait for ${g.waitFor} to play face up`;
    if (selHand === null) return 'Choose a card to play';
    return `Play ${selHand} ${cardDef(g, selHand).name}`;
  }

  // ---------- render ----------
  function render(el, g, ctx) {
    last = { el, g, ctx };
    const view = { spectator: g.role === 'spectator', isHost: ctx.isHost };
    if (g.round !== lastRound) {
      lastRound = g.round;
      selHand = null;
    }
    if (g.phase !== 'ended') dismissed = false;
    if (selHand !== null && (!g.canPlay || !g.me.hand.includes(selHand))) selHand = null;

    const doc = typeof document !== 'undefined' ? document : null;
    const active = doc && doc.activeElement && el.contains && el.contains(doc.activeElement) ? doc.activeElement : null;
    const focusKey = active && active.dataset ? active.dataset.key : null;
    const oldTable = el.querySelector && el.querySelector('.dc-table');
    if (oldTable) tableScroll = oldTable.scrollLeft;

    const hand = view.spectator
      ? '<p class="muted dc-spec">You are watching. Hands stay hidden; picks are revealed when both players have chosen.</p>'
      : `<div class="dc-hand" role="group" aria-label="Your hand">${
          g.me.hand.length
            ? g.me.hand
                .slice()
                .sort((a, b) => a - b)
                .map((n) =>
                  cardBtn(g, { n }, {
                    key: 'h' + n,
                    sel: selHand === n,
                    info: info && !info.uid && info.n === n && selHand !== n,
                    pressed: selHand === n,
                  })
                )
                .join('')
            : '<p class="muted">Your hand is empty.</p>'
        }</div>`;

    el.innerHTML = `
      <div class="dc">
        ${strip(g, g.opp, g.opp.name + ' (opponent)', false)}
        ${table(g, view)}
        ${strip(g, g.me, view.spectator ? g.me.name : 'You', !view.spectator)}
        <div class="dc-status" role="status" aria-live="polite">${esc(status(g, view))}</div>
        <div class="dc-log" role="log" aria-label="Recent events">${g.log
          .slice(-4)
          .map((l) => `<div>${esc(l)}</div>`)
          .join('')}</div>
        ${choicePanel(g, view)}
        ${infoPanel(g)}
        ${hand}
        ${
          view.spectator
            ? ''
            : `<div class="dc-playbar"><button type="button" class="btn primary big" data-dc="play" data-key="play" ${
                g.canPlay && selHand !== null ? '' : 'disabled'
              }>${esc(playLabel(g))}</button></div>`
        }
        <details class="rules"${rulesOpen ? ' open' : ''}><summary>How to play</summary>
          <p>Both players secretly pick a card. The higher influence wins the encounter and earns a signet; the <b>loser</b> activates their card's ability. Ties give nothing.</p>
          <p>First to <b>5 signets</b> (and ahead) wins. Modifiers can flip old encounters, so signets are recounted every time. Nobody can play a card? The other player wins.</p>
          <p>Factions: Rebellion (1, 5, 9, 13), Academy (2, 6, 10, 14), Guild (3, 7, 11, 15), Dynasty (4, 8, 12, 16).</p>
        </details>
        ${overlay(g, view)}
      </div>`;

    // Keep the table where the player left it, and follow new encounters.
    const t = el.querySelector && el.querySelector('.dc-table');
    if (t) {
      t.scrollLeft = g.table.length !== lastCols ? t.scrollWidth : tableScroll;
      tableScroll = t.scrollLeft;
    }
    lastCols = g.table.length;
    // Re-render must not steal keyboard focus.
    if (focusKey && el.querySelector) {
      const f = [...el.querySelectorAll('[data-key]')].find((b) => b.dataset.key === focusKey && !b.disabled);
      if (f) f.focus();
    }

    el.onclick = onClick;
  }

  function onClick(e) {
    if (e.target.closest && e.target.closest('summary')) rulesOpen = !rulesOpen;
    const b = e.target.closest && e.target.closest('[data-dc]');
    if (!b || b.disabled || !last) return;
    const { el, g, ctx } = last;
    const k = b.dataset.dc;
    const redo = () => render(el, g, ctx);
    if (k === 'card') {
      const n = Number(b.dataset.n);
      const uid = b.dataset.uid === '' ? null : Number(b.dataset.uid);
      info = { n, uid };
      if (uid === null && g.canPlay && g.me.hand.includes(n) && b.dataset.key === 'h' + n) selHand = selHand === n ? null : n;
      redo();
    } else if (k === 'play') {
      if (selHand === null || !g.canPlay) return;
      const n = selHand;
      lock(el);
      ctx.send({ type: 'play', card: n });
    } else if (k === 'choose') {
      lock(el);
      const pick = b.dataset.faction !== undefined ? { faction: Number(b.dataset.faction) } : { uid: Number(b.dataset.uid) };
      ctx.send({ type: 'choose', pick });
    } else if (k === 'rematch') {
      lock(el);
      ctx.send({ type: 'rematch' });
    } else if (k === 'dismiss') {
      dismissed = true;
      redo();
    } else if (k === 'lobby') ctx.backToLobby();
  }

  // Block double-taps: the next state from the server re-renders and re-enables the buttons.
  function lock(el) {
    if (!el.querySelectorAll) return;
    for (const b of el.querySelectorAll('[data-dc]')) b.disabled = true;
  }

  window.Games.cardia = { render };
})();
