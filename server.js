'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { registry, catalog } = require('./games');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const rel = url === '/' ? '/index.html' : url;
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- rooms ----------
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PLAYERS = 12;
const AUTO_PLAY_MS = Number(process.env.AUTO_PLAY_MS) || 20000;
const LOBBY_GRACE_MS = Number(process.env.GRACE_MS) || 30000;
// Lobby players who drop (phone locked, app switched, brief network loss) get a much longer window
// to come back before being removed — otherwise an idle lobby empties itself and the room vanishes.
const LOBBY_REJOIN_MS = Number(process.env.LOBBY_REJOIN_MS || process.env.GRACE_MS) || 5 * 60000;
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS) || 25000;
// A room with nobody connected is kept this long before being swept.
const EMPTY_ROOM_TTL_MS = 30 * 60000;

const log = (...a) => console.log(new Date().toISOString(), ...a);

// Rooms live only in memory, so a crash or restart wipes every room at once. Make that visible in
// the logs, and keep an unexpected error in one timer/handler from taking the whole server down.
process.on('uncaughtException', (e) => console.error(new Date().toISOString(), 'UNCAUGHT EXCEPTION (process kept alive):', e));
process.on('unhandledRejection', (e) => console.error(new Date().toISOString(), 'UNHANDLED REJECTION:', e));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`${sig} received — host is stopping this process; ${rooms.size} room(s) in memory will be lost`);
    process.exit(0);
  });
}

function makeCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function cleanName(n) {
  return String(n || '').replace(/\s+/g, ' ').trim().slice(0, 16);
}

function stateFor(room, p) {
  return {
    t: 'state',
    you: p.id,
    games: catalog,
    room: {
      code: room.code,
      hostId: room.hostId,
      phase: room.phase,
      gameKey: room.gameKey,
      players: [...room.players.values()].map((q) => ({ id: q.id, name: q.name, connected: q.connected })),
    },
    game: room.game ? room.game.view(p.id) : null,
  };
}

function broadcast(room) {
  for (const p of room.players.values()) send(p.ws, stateFor(room, p));
  scheduleAuto(room);
  scheduleTick(room);
}

// Games with timed phases (e.g. the Nope window) expose nextDeadline() and tick(now).
function scheduleTick(room) {
  clearTimeout(room.tickTimer);
  room.tickTimer = null;
  const dl = room.game && room.game.nextDeadline && room.game.nextDeadline();
  if (!dl) return;
  room.tickTimer = setTimeout(() => {
    room.tickTimer = null;
    if (rooms.get(room.code) !== room || !room.game) return;
    if (room.game.tick(Date.now())) broadcast(room);
    else scheduleTick(room);
  }, Math.max(0, dl - Date.now()) + 15);
}

// If the player whose move it is has disconnected, auto-play for them after a grace period.
function scheduleAuto(room) {
  const actorId = room.game && room.game.actor();
  const actor = actorId && room.players.get(actorId);
  if (!actor || actor.connected) {
    clearTimeout(room.autoTimer);
    room.autoTimer = null;
    return;
  }
  if (room.autoTimer) return;
  room.autoTimer = setTimeout(() => {
    room.autoTimer = null;
    const cur = room.game && room.game.actor();
    const p = cur && room.players.get(cur);
    if (p && !p.connected) {
      room.game.autoAct(cur);
      broadcast(room);
    }
  }, AUTO_PLAY_MS);
}

function removePlayer(room, id) {
  room.players.delete(id);
  if (room.hostId === id) {
    const next = [...room.players.values()].find((p) => p.connected) || [...room.players.values()][0];
    room.hostId = next ? next.id : null;
  }
  if (room.players.size === 0) {
    clearTimeout(room.autoTimer);
    clearTimeout(room.tickTimer);
    rooms.delete(room.code);
    log(`room ${room.code} deleted: last player removed`);
  } else {
    broadcast(room);
  }
}

function uniqueName(room, name) {
  const taken = new Set([...room.players.values()].map((q) => q.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) {
    const cand = `${name.slice(0, 13)} ${i}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
}

// If the host stays disconnected, hand host to a connected player so the room never gets stuck.
function reassignHostIfAway(room, hostId) {
  const host = room.players.get(hostId);
  if (room.hostId !== hostId || !host || host.connected) return;
  const next = [...room.players.values()].find((p) => p.connected);
  if (next) {
    room.hostId = next.id;
    broadcast(room);
  }
}

function addPlayer(room, name, ws) {
  name = uniqueName(room, name);
  const p = {
    id: crypto.randomBytes(4).toString('hex'),
    secret: crypto.randomBytes(16).toString('hex'),
    name,
    ws,
    connected: true,
  };
  room.players.set(p.id, p);
  return p;
}

function welcome(ws, room, p) {
  ws.ctx = { room, player: p };
  send(ws, { t: 'welcome', code: room.code, id: p.id, secret: p.secret, name: p.name });
}

function startMatch(ws, room) {
  const def = registry[room.gameKey];
  for (const [id, p] of room.players) if (!p.connected) room.players.delete(id);
  const players = [...room.players.values()];
  if (players.length < def.min) {
    return send(ws, { t: 'error', msg: `${def.name} needs at least ${def.min} players.` });
  }
  if (players.length > def.max && !def.spectators) {
    return send(ws, { t: 'error', msg: `${def.name} supports at most ${def.max} players.` });
  }
  // Games that allow spectators seat the first `max` players (join order); everyone else watches.
  room.game = new def.Game(players.slice(0, def.max).map((p) => ({ id: p.id, name: p.name })));
  room.phase = 'playing';
  broadcast(room);
}

const handlers = {
  create(ws, m) {
    const name = cleanName(m.name);
    if (!name) return send(ws, { t: 'error', msg: 'Enter a name first.' });
    const room = {
      code: makeCode(),
      hostId: null,
      players: new Map(),
      phase: 'lobby',
      gameKey: catalog[0].id,
      game: null,
      autoTimer: null,
    };
    rooms.set(room.code, room);
    log(`room ${room.code} created (${rooms.size} active)`);
    const p = addPlayer(room, name, ws);
    room.hostId = p.id;
    welcome(ws, room, p);
    broadcast(room);
  },

  join(ws, m) {
    const room = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!room) return send(ws, { t: 'error', msg: 'Room not found.', fatal: !!m.secret });
    let p = m.secret && [...room.players.values()].find((q) => q.secret === m.secret);
    if (p) {
      if (p.ws && p.ws !== ws) p.ws.close();
      p.ws = ws;
      p.connected = true;
      p.explicitLeft = false;
    } else {
      if (m.secret && !m.name) return send(ws, { t: 'error', msg: 'You were removed from that room.', fatal: true });
      const name = cleanName(m.name);
      if (!name) return send(ws, { t: 'error', msg: 'Enter a name first.' });
      const spectate = room.phase !== 'lobby' && room.game && registry[room.gameKey].spectators;
      if (room.phase !== 'lobby' && !spectate) return send(ws, { t: 'error', msg: 'That game is already in progress.' });
      if (room.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'Room is full.' });
      p = addPlayer(room, name, ws);
    }
    welcome(ws, room, p);
    broadcast(room);
  },

  select(ws, m) {
    const { room, player } = ws.ctx;
    if (player.id !== room.hostId || room.phase !== 'lobby') return;
    if (!registry[m.game]) return;
    room.gameKey = m.game;
    broadcast(room);
  },

  start(ws) {
    const { room, player } = ws.ctx;
    if (player.id !== room.hostId || room.phase !== 'lobby') return;
    startMatch(ws, room);
  },

  rematch(ws) {
    const { room, player } = ws.ctx;
    if (player.id !== room.hostId || room.phase !== 'playing' || !room.game) return;
    if (room.game.phase !== 'gameOver' && room.game.phase !== 'ended') return;
    startMatch(ws, room);
  },

  kick(ws, m) {
    const { room, player } = ws.ctx;
    if (player.id !== room.hostId || room.phase !== 'lobby') return;
    const target = m.target && room.players.get(String(m.target));
    if (!target || target.id === player.id) return;
    if (target.ws) {
      target.ws.ctx = null;
      send(target.ws, { t: 'error', msg: 'You were removed from that room.', fatal: true });
    }
    removePlayer(room, target.id);
  },

  host(ws, m) {
    const { room, player } = ws.ctx;
    if (player.id !== room.hostId) return;
    const target = m.target && room.players.get(String(m.target));
    if (!target || target.id === room.hostId) return;
    room.hostId = target.id;
    broadcast(room);
  },

  act(ws, m) {
    const { room, player } = ws.ctx;
    if (room.phase !== 'playing' || !room.game) return;
    const err = room.game.handle(player.id, m.action);
    if (err) return send(ws, { t: 'error', msg: err });
    broadcast(room);
  },

  lobby(ws) {
    const { room, player } = ws.ctx;
    if (player.id !== room.hostId || room.phase !== 'playing') return;
    room.game = null;
    room.phase = 'lobby';
    for (const [id, p] of room.players) if (!p.connected) room.players.delete(id);
    broadcast(room);
  },

  leave(ws) {
    const { room, player } = ws.ctx;
    ws.ctx = null;
    player.connected = false;
    player.ws = null;
    player.explicitLeft = true;
    if (room.phase === 'lobby') removePlayer(room, player.id);
    else {
      const g = room.game;
      if (g && g.forfeit) {
        g.forfeit(player.id); // leaving a game in progress forfeits it (no-op for spectators)
        if (!g.hasPlayer(player.id)) return removePlayer(room, player.id);
      }
      if ([...room.players.values()].every((p) => p.explicitLeft)) {
        clearTimeout(room.autoTimer);
        clearTimeout(room.tickTimer);
        rooms.delete(room.code);
        log(`room ${room.code} deleted: all players left`);
        return;
      }
      if (room.hostId === player.id) reassignHostIfAway(room, player.id);
      broadcast(room);
    }
  },
};

const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.ctx = null;
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('message', (raw) => {
    ws.isAlive = true;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m.t !== 'string' || !Object.hasOwn(handlers, m.t)) return;
    if (!ws.ctx && m.t !== 'create' && m.t !== 'join') return;
    try {
      handlers[m.t](ws, m);
    } catch (e) {
      console.error(e);
      send(ws, { t: 'error', msg: 'Server error.' });
    }
  });
  ws.on('close', (code) => {
    const ctx = ws.ctx;
    if (!ctx || ctx.player.ws !== ws) return;
    const { room, player } = ctx;
    log(`room ${room.code}: ${player.name} disconnected (close code ${code}, ${room.phase})`);
    player.connected = false;
    player.ws = null;
    broadcast(room);
    setTimeout(() => {
      if (player.connected || room.players.get(player.id) !== player) return;
      if (room.phase === 'lobby') {
        // Keep their seat a while longer, but hand host to someone who is still here.
        reassignHostIfAway(room, player.id);
        setTimeout(() => {
          if (!player.connected && room.phase === 'lobby' && room.players.get(player.id) === player) {
            removePlayer(room, player.id);
          }
        }, Math.max(0, LOBBY_REJOIN_MS - LOBBY_GRACE_MS));
        return;
      }
      const g = room.game;
      if (g && g.forfeit) {
        // Offline for the whole grace period: the other player wins; spectators just drop out.
        const was = g.forfeit(player.id);
        if (!g.hasPlayer(player.id)) return removePlayer(room, player.id);
        if (was) broadcast(room);
      }
      reassignHostIfAway(room, player.id);
    }, LOBBY_GRACE_MS);
  });
});

// Heartbeat: ping every client so proxies/hosts don't drop idle sockets, and reap dead ones.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
}, HEARTBEAT_MS).unref();

// Drop abandoned rooms (nobody connected for EMPTY_ROOM_TTL_MS).
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if ([...room.players.values()].some((p) => p.connected)) {
      room.emptySince = null;
    } else {
      room.emptySince = room.emptySince || now;
      if (now - room.emptySince > EMPTY_ROOM_TTL_MS) {
        clearTimeout(room.autoTimer);
        clearTimeout(room.tickTimer);
        rooms.delete(code);
        log(`room ${code} deleted: empty for over ${EMPTY_ROOM_TTL_MS / 60000} min`);
      }
    }
  }
}, 60000).unref();

server.listen(PORT, () => log(`Baddie Games running on http://localhost:${PORT} (pid ${process.pid})`));
