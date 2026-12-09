'use strict';
// Platform shell: connection, home, lobby. Game UIs register in window.Games.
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

function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2800);
}

// Two interchangeable transports deliver the same messages (welcome / state / error):
//   'http' : hosted on Vercel + Supabase. Actions are POSTed to /api/rpc; a short poll doubles as the presence
//            heartbeat; Supabase Realtime (if configured) pushes changes instantly.
//   'ws'   : the local WebSocket server (server.js).
let mode = null;
let httpCfg = null;
let pollTimer = null;
let rtClient = null;
let rtChannel = null;
let rtTopic = null;
let failStreak = 0;
let sessionEpoch = 0;
let syncInFlight = false;
let lastSyncAt = 0;
let lastCode = '';

function send(obj) {
  if (mode === 'http') return rpc(obj);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function handleMsg(m) {
  if (m.t === 'welcome') {
    session = { code: m.code, secret: m.secret, id: m.id, name: m.name, chan: m.chan };
    save();
    if (m.chan) subscribe(m.chan);
  } else if (m.t === 'state') {
    // Poll responses and pushes can arrive out of order: never go back to an older revision.
    if (state && m.rev != null && state.rev != null && state.room.code === m.room.code && m.rev < state.rev) return;
    state = m;
    render();
  } else if (m.t === 'left') {
    unsubscribe();
  } else if (m.t === 'error') {
    toast(m.msg);
    if (m.fatal) {
      lastCode = m.msg === 'Room not found.' ? '' : (session.code || '');
      sessionEpoch++;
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
    syncInFlight = true;
    lastSyncAt = Date.now();
  }
  try {
    const r = await fetch('/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json();
    failStreak = 0;
    if (epoch !== sessionEpoch) return; // ignore stale responses from a previous room/session
    for (const m of data.msgs || []) handleMsg(m);
  } catch {
    if (epoch === sessionEpoch && ++failStreak >= 2) toast('Connection problem — retrying…');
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
  rtClient = rtClient || window.supabase.createClient(httpCfg.supabaseUrl, httpCfg.supabaseAnonKey);
  rtTopic = chan;
  rtChannel = rtClient
    .channel('bg-' + chan)
    .on('broadcast', { event: 'state' }, ({ payload }) => handleMsg(payload))
    .subscribe();
}
function unsubscribe() {
  if (rtChannel && rtClient) rtClient.removeChannel(rtChannel);
  rtChannel = null;
  rtTopic = null;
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
  pollTimer = setInterval(() => {
    if (!syncInFlight && session.code && session.secret) rpc({ t: 'sync' });
  }, cfg.pollMs || 4000);
  if (cfg.supabaseUrl) {
    loadScript('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js')
      .then(() => session.chan && subscribe(session.chan))
      .catch(() => {}); // push is optional: polling still works
  }
}

// ---- websocket transport (local server.js) ----
function connect() {
  mode = 'ws';
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  ws.onopen = () => {
    if (shouldAutoRejoin()) send({ t: 'join', code: session.code, secret: session.secret });
    else render();
  };
  ws.onmessage = (e) => handleMsg(JSON.parse(e.data));
  ws.onclose = () => {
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
    if (!syncInFlight && session.code && session.secret && Date.now() - lastSyncAt > 800) rpc({ t: 'sync' });
    return;
  }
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
async function boot() {
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (r.ok) {
      const cfg = await r.json();
      if (cfg && cfg.mode === 'http') return startHttp(cfg);
    }
  } catch {}
  connect();
}

function render() {
  $tag.innerHTML = state ? `Room <b>${esc(state.room.code)}</b> <button class="link" data-act="leave">Leave</button>` : '';
  if (!state) return renderHome();
  if (state.room.phase === 'lobby') return renderLobby();
  const ui = window.Games[state.game.type];
  const you = state.you;
  ui.render($app, state.game, {
    you,
    isHost: state.room.hostId === you,
    send: (action) => send({ t: 'act', action }),
    backToLobby: () => send({ t: 'lobby' }),
  });
}

function renderHome() {
  const name = esc(session.name || '');
  $app.innerHTML = `
    <section class="card home">
      <label>Your name
        <input id="name" maxlength="16" placeholder="e.g. Baddie" value="${name}">
      </label>
      <button class="btn primary" data-act="create">Create room</button>
      <div class="or">or join with a code</div>
      <div class="row">
        <input id="code" maxlength="4" placeholder="ABCD" autocapitalize="characters">
        <button class="btn" data-act="join">Join</button>
      </div>
    </section>`;
  const q = inviteCode() || lastCode;
  if (q) document.getElementById('code').value = q;
}

function renderLobby() {
  const { room, games, you } = state;
  const host = room.hostId === you;
  const def = games.find((g) => g.id === room.gameKey);
  const link = `${location.origin}/?room=${room.code}`;
  $app.innerHTML = `
    <section class="card">
      <div class="roomcode">
        <span>Room code</span><b>${esc(room.code)}</b>
        <button class="btn small" data-act="copy" data-link="${esc(link)}">Copy invite link</button>
      </div>
      <h3>Players (${room.players.length})</h3>
      <ul class="players">
        ${room.players
          .map(
            (p) => `<li class="${p.connected ? '' : 'off'}">${esc(p.name)}
              ${p.id === room.hostId ? '<span class="pill">host</span>' : ''}
              ${p.id === you ? '<span class="pill you">you</span>' : ''}
              ${p.connected ? '' : '<span class="pill">away</span>'}</li>`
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

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'create') {
    const name = document.getElementById('name').value.trim();
    sessionEpoch++;
    lastCode = '';
    session.name = name;
    save();
    send({ t: 'create', name });
  } else if (act === 'join') {
    const name = document.getElementById('name').value.trim();
    sessionEpoch++;
    lastCode = '';
    session.name = name;
    save();
    send({ t: 'join', code: document.getElementById('code').value, name });
  } else if (act === 'select') send({ t: 'select', game: el.dataset.game });
  else if (act === 'start') send({ t: 'start' });
  else if (act === 'leave') {
    // A game may warn that leaving forfeits (state.game.leaveWarning).
    const warn = state && state.room.phase === 'playing' && state.game && state.game.leaveWarning;
    if (warn && !confirm(warn)) return;
    send({ t: 'leave' }); // (the http transport reads the session synchronously, before it is cleared below)
    sessionEpoch++;
    lastCode = '';
    unsubscribe();
    session = { name: session.name };
    save();
    state = null;
    render();
  } else if (act === 'copy') {
    navigator.clipboard?.writeText(el.dataset.link).then(() => toast('Invite link copied!'), () => toast(el.dataset.link));
  }
});

boot();
