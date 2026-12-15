'use strict';
// Platform shell: connection, home, lobby. Game UIs register in window.Games.
window.Games = window.Games || {};

const $app = document.getElementById('app');
const $tag = document.getElementById('roomtag');
const $toast = document.getElementById('toast');

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.esc = esc;

let ws;
let state = null;
let session = load();
let toastTimer;

function load() {
  try {
    return JSON.parse(localStorage.getItem('bg-session')) || {};
  } catch {
    return {};
  }
}
function save() {
  try {
    localStorage.setItem('bg-session', JSON.stringify(session));
  } catch {}
}

function toast(msg, kind) {
  $toast.textContent = msg;
  $toast.classList.toggle('ok', kind === 'ok');
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2800);
}

// Two interchangeable transports deliver the same messages (welcome / state / ack / error):
//   'http' : hosted on Vercel + Supabase. Actions are POSTed to /api/rpc; a lightweight rev-aware poll
//            doubles as the presence heartbeat without re-rendering when unchanged; Supabase Realtime
//            (if configured) pushes changes instantly.
//   'ws'   : the local WebSocket server (server.js).
let mode = null;
let httpCfg = null;
let pollTimer = null;
let deadlineTimer = null;
let rtClient = null;
let rtChannel = null;
let rtTopic = null;
let rtLive = false;
let failStreak = 0;
let sessionEpoch = 0;
let syncInFlight = false;
let lastSyncAt = 0;
let lastCode = '';

function send(obj) {
  if (mode === 'http') return rpc(obj);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function scheduleDeadline(ms) {
  clearTimeout(deadlineTimer);
  deadlineTimer = null;
  if (mode !== 'http' || ms == null || !session.code || !session.secret) return;
  // Wake the serverless timer hook right as the timed phase (e.g. Nope window) expires.
  const delay = Math.max(40, Math.min(30000, Number(ms) + 55));
  deadlineTimer = setTimeout(() => {
    deadlineTimer = null;
    if (session.code && session.secret) rpc({ t: 'sync', rev: state ? state.rev : null });
  }, delay);
}

function handleMsg(m) {
  if (m.t === 'welcome') {
    session = { code: m.code, secret: m.secret, id: m.id, name: m.name, chan: m.chan };
    save();
    if (m.chan) subscribe(m.chan);
  } else if (m.t === 'ack') {
    // Heartbeat succeeded and our displayed revision is already current: don't tear down the DOM.
    scheduleDeadline(m.deadlineInMs);
  } else if (m.t === 'state') {
    // Poll responses and pushes can arrive out of order: never go back to an older revision.
    if (state && m.rev != null && state.rev != null && state.room.code === m.room.code && m.rev < state.rev) return;
    const unchanged = state && m.rev != null && state.rev === m.rev && state.room.code === m.room.code;
    state = m;
    scheduleDeadline(m.deadlineInMs);
    if (!unchanged) render();
  } else if (m.t === 'left') {
    clearTimeout(deadlineTimer);
    unsubscribe();
  } else if (m.t === 'error') {
    toast(m.msg);
    if (m.fatal) {
      lastCode = m.msg === 'Room not found.' ? '' : session.code || '';
      sessionEpoch++;
      clearTimeout(deadlineTimer);
      unsubscribe();
      session = { name: session.name };
      save();
      state = null;
    }
    if (state || m.fatal) render(); // also re-enables any buttons the UI disabled while waiting
  }
}

// ---- http transport ----
async function rpc(obj) {
  const body = { ...obj };
  if (obj.t !== 'create' && obj.t !== 'join') {
    if (!session.code || !session.secret) return;
    body.code = session.code;
    body.secret = session.secret;
  }
  const isSync = obj.t === 'sync';
  const epoch = sessionEpoch;
  if (isSync) {
    if (syncInFlight) return;
    syncInFlight = true;
    lastSyncAt = Date.now();
  }
  try {
    const r = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    const recovered = failStreak >= 2;
    failStreak = 0;
    if (epoch !== sessionEpoch) return; // ignore stale responses from a previous room/session
    if (recovered) updateRoomTag();
    for (const m of data.msgs || []) handleMsg(m);
  } catch {
    if (epoch === sessionEpoch && ++failStreak >= 2) {
      updateRoomTag();
      toast('Connection problem — retrying…');
    }
  } finally {
    if (isSync) syncInFlight = false;
  }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

function subscribe(chan) {
  if (mode !== 'http' || !httpCfg.supabaseUrl || !window.supabase || rtTopic === chan) return;
  unsubscribe();
  rtClient =
    rtClient ||
    window.supabase.createClient(httpCfg.supabaseUrl, httpCfg.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  rtTopic = chan;
  rtChannel = rtClient
    .channel('bg-' + chan)
    .on('broadcast', { event: 'state' }, ({ payload }) => handleMsg(payload))
    .subscribe((status) => {
      const live = status === 'SUBSCRIBED';
      if (live !== rtLive) {
        rtLive = live;
        updateRoomTag();
      }
    });
}
function unsubscribe() {
  if (rtChannel && rtClient) rtClient.removeChannel(rtChannel);
  rtChannel = null;
  rtTopic = null;
  rtLive = false;
}

function inviteCode() {
  const q = new URLSearchParams(location.search).get('room');
  return q ? q.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) : '';
}

function shouldAutoRejoin() {
  if (!session.code || !session.secret) return false;
  const inv = inviteCode();
  return !inv || inv === session.code;
}

function startHttp(cfg) {
  mode = 'http';
  httpCfg = cfg;
  if (shouldAutoRejoin()) rpc({ t: 'join', code: session.code, secret: session.secret });
  else render();
  // The poll keeps this player marked "here" and catches anything a push missed.
  const basePoll = cfg.pollMs || 4000;
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    if (!syncInFlight && session.code && session.secret) {
      // When Realtime push is live, stretch background heartbeat slightly while staying well inside presenceMs (15s).
      const interval = rtLive ? Math.max(basePoll, 5000) : basePoll;
      if (Date.now() - lastSyncAt >= interval - 250) {
        rpc({ t: 'sync', rev: state ? state.rev : null });
      }
    }
  }, Math.min(basePoll, 2500));
  if (cfg.supabaseUrl) {
    loadScript('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js')
      .then(() => session.chan && subscribe(session.chan))
      .catch(() => {}); // push is optional: polling still works
  }
}

// ---- websocket transport (local server.js) ----
function connect() {
  mode = 'ws';
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  ws.onopen = () => {
    failStreak = 0;
    updateRoomTag();
    if (shouldAutoRejoin()) send({ t: 'join', code: session.code, secret: session.secret });
    else render();
  };
  ws.onmessage = (e) => handleMsg(JSON.parse(e.data));
  ws.onclose = () => {
    failStreak = 2;
    updateRoomTag();
    toast('Disconnected — reconnecting…');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 1500);
  };
}

// Mobile browsers freeze timers and kill sockets when the tab is hidden; recover as soon as we're back.
let reconnectTimer;
function reviveConnection() {
  if (document.visibilityState === 'hidden') return;
  if (mode === 'http') {
    if (!syncInFlight && session.code && session.secret && Date.now() - lastSyncAt > 800) {
      rpc({ t: 'sync', rev: state ? state.rev : null });
    }
    return;
  }
  // Transport not chosen yet (boot() still probing /api/config): never open a WebSocket from here.
  if (mode !== 'ws') return;
  if (!ws || ws.readyState === 2 || ws.readyState === 3) {
    clearTimeout(reconnectTimer);
    connect();
  }
}
document.addEventListener('visibilitychange', reviveConnection);
window.addEventListener('online', reviveConnection);
window.addEventListener('pageshow', reviveConnection);
window.addEventListener('focus', reviveConnection);

// Hosted (Vercel) deployments answer /api/config; the local WebSocket server doesn't.
// Only a 404 means "this is the local WebSocket server". Any other failure (network blip, 5xx, protected
// deployment) must NOT fall back to WebSockets — hosted Vercel has no socket server — so retry with backoff.
async function boot(attempt = 0) {
  let r;
  try {
    r = await fetch('/api/config', { cache: 'no-store' });
  } catch {
    r = null;
  }
  if (r && r.status === 404) return connect();
  if (r && r.ok) {
    try {
      const cfg = await r.json();
      if (cfg && cfg.mode === 'http') return startHttp(cfg);
    } catch {}
  }
  if (attempt === 1) toast('Connecting to server…');
  if (attempt >= 8) {
    renderHome();
    return toast('Cannot reach the server — refresh to retry.');
  }
  setTimeout(() => boot(attempt + 1), Math.min(500 * 2 ** attempt, 5000));
}

function updateRoomTag() {
  if (!state) {
    $tag.innerHTML = '';
    return;
  }
  const warn = failStreak >= 2;
  const live = mode === 'ws' ? ws && ws.readyState === 1 : rtLive;
  const dotCls = warn ? 'conn warn' : live ? 'conn live' : 'conn';
  const dotTitle = warn ? 'Reconnecting…' : live ? 'Live connection' : 'Connected (synced)';
  $tag.innerHTML = `<span class="${dotCls}" title="${dotTitle}" aria-label="${dotTitle}"></span>Room <b>${esc(
    state.room.code
  )}</b> <button class="link" data-act="leave">Leave</button>`;
}

function render() {
  updateRoomTag();
  if (!state) return renderHome();
  if (state.room.phase === 'lobby') return renderLobby();
  const ui = window.Games[state.game.type];
  const you = state.you;
  ui.render($app, state.game, {
    you,
    isHost: state.room.hostId === you,
    send: (action) => send({ t: 'act', action }),
    rematch: () => send({ t: 'rematch' }),
    backToLobby: () => send({ t: 'lobby' }),
  });
}

function renderHome() {
  const prevName = document.getElementById('name');
  const prevCode = document.getElementById('code');
  const name = esc(prevName ? prevName.value : session.name || '');
  const codeVal = esc(prevCode ? prevCode.value : inviteCode() || lastCode);
  $app.innerHTML = `
    <section class="card home">
      <label>Your name
        <input id="name" maxlength="16" autocomplete="nickname" placeholder="e.g. Baddie" value="${name}">
      </label>
      <button class="btn primary" data-act="create">Create room</button>
      <div class="or">or join with a code</div>
      <div class="row">
        <input id="code" maxlength="4" placeholder="ABCD" autocapitalize="characters" autocomplete="off" spellcheck="false" value="${codeVal}">
        <button class="btn" data-act="join">Join</button>
      </div>
    </section>`;
}

function renderLobby() {
  const { room, games, you } = state;
  const host = room.hostId === you;
  const def = games.find((g) => g.id === room.gameKey) || games[0];
  const link = `${location.origin}/?room=${room.code}`;
  const canShare = typeof navigator.share === 'function';
  $app.innerHTML = `
    <section class="card">
      <div class="roomcode">
        <span>Room code</span><b>${esc(room.code)}</b>
        <div class="invite-actions">
          <button class="btn small" data-act="copy" data-link="${esc(link)}">Copy invite link</button>
          ${canShare ? `<button class="btn small" data-act="share" data-link="${esc(link)}" data-code="${esc(room.code)}">Share</button>` : ''}
        </div>
      </div>
      <h3>Players (${room.players.length}/12)</h3>
      <ul class="players">
        ${room.players
          .map(
            (p) => `<li class="${p.connected ? '' : 'off'}">
              <div class="pinfo">
                <span>${esc(p.name)}</span>
                ${p.id === room.hostId ? '<span class="pill">host</span>' : ''}
                ${p.id === you ? '<span class="pill you">you</span>' : ''}
                ${p.connected ? '' : '<span class="pill">away</span>'}
              </div>
              ${
                host && p.id !== you
                  ? `<div class="pacts">
                      <button class="btn tiny" data-act="host" data-id="${esc(p.id)}" title="Make ${esc(p.name)} the host">Make host</button>
                      <button class="btn tiny danger" data-act="kick" data-id="${esc(p.id)}" data-name="${esc(p.name)}" title="Remove ${esc(p.name)}">Kick</button>
                    </div>`
                  : ''
              }
            </li>`
          )
          .join('')}
      </ul>
    </section>
    <section class="card">
      <h3>Game</h3>
      <div class="games">
        ${games
          .map(
            (g) => `<button class="gamebtn ${g.id === room.gameKey ? 'sel' : ''}" data-act="select" data-game="${g.id}" ${host ? '' : 'disabled'}>
              <b>${esc(g.name)}</b><small>${g.min === g.max ? g.min : `${g.min}–${g.max}`} players${g.spectators ? ' + spectators' : ''}</small><span>${esc(g.desc)}</span></button>`
          )
          .join('')}
      </div>
      ${
        host
          ? `<button class="btn primary" data-act="start">Start ${esc(def.name)}</button>`
          : `<p class="muted">Waiting for the host to start…</p>`
      }
    </section>`;
}

function submitCreate() {
  const nameEl = document.getElementById('name');
  const name = nameEl ? nameEl.value.trim() : '';
  sessionEpoch++;
  lastCode = '';
  session.name = name;
  save();
  send({ t: 'create', name });
}

function submitJoin() {
  const nameEl = document.getElementById('name');
  const codeEl = document.getElementById('code');
  const name = nameEl ? nameEl.value.trim() : '';
  const code = codeEl ? codeEl.value.trim() : '';
  sessionEpoch++;
  lastCode = '';
  session.name = name;
  save();
  send({ t: 'join', code, name });
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || state) return;
  if (e.target && e.target.id === 'code') {
    e.preventDefault();
    submitJoin();
  } else if (e.target && e.target.id === 'name') {
    e.preventDefault();
    const codeEl = document.getElementById('code');
    if (codeEl && codeEl.value.trim()) submitJoin();
    else submitCreate();
  }
});

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'create') submitCreate();
  else if (act === 'join') submitJoin();
  else if (act === 'select') send({ t: 'select', game: el.dataset.game });
  else if (act === 'start') send({ t: 'start' });
  else if (act === 'host') send({ t: 'host', target: el.dataset.id });
  else if (act === 'kick') send({ t: 'kick', target: el.dataset.id });
  else if (act === 'leave') {
    // A game may warn that leaving forfeits (state.game.leaveWarning).
    const warn = state && state.room.phase === 'playing' && state.game && state.game.leaveWarning;
    if (warn && !confirm(warn)) return;
    send({ t: 'leave' }); // (the http transport reads the session synchronously, before it is cleared below)
    sessionEpoch++;
    lastCode = '';
    clearTimeout(deadlineTimer);
    unsubscribe();
    session = { name: session.name };
    save();
    state = null;
    render();
  } else if (act === 'copy') {
    navigator.clipboard?.writeText(el.dataset.link).then(
      () => toast('Invite link copied!', 'ok'),
      () => toast(el.dataset.link, 'ok')
    );
  } else if (act === 'share') {
    navigator
      .share?.({ title: 'Baddie Games', text: `Join my Baddie Games room (${el.dataset.code})!`, url: el.dataset.link })
      .catch(() => {});
  }
});

boot();
