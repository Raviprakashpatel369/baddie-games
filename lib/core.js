'use strict';
// Stateless room service for serverless hosting (Vercel + Supabase).
//
// Architecture:
//   * Room snapshots (`data`) and presence heartbeats (`baddie_room_heartbeats`) are decoupled in the store.
//     A normal `sync` heartbeat updates only the player's `last_seen_ms` in one atomic RPC without rewriting
//     the room JSONB or bumping `version`, eliminating compare-and-swap (CAS) conflicts between background
//     polls and concurrent player moves.
//   * Only real state transitions (joins, game actions, host controls, or lazy timer/presence transitions in
//     `normalize()`) perform a compare-and-swap `store.save()` and broadcast via Supabase Realtime.
//   * When a `sync` request includes `rev` matching the current room version and nothing changed, the server
//     replies with a compact `{ t: 'ack', rev }` instead of resending the full state payload.
//   * Timed phases (e.g. Bomb Pussies Nope window) expose `deadlineInMs` so clients schedule an exact wakeup
//     sync instead of waiting for the next poll interval.
const crypto = require('crypto');
const { registry, catalog } = require('../games');
const { dump, load } = require('./serialize');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PLAYERS = 12;
const MAX_CONFLICT_RETRIES = 12;

const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 16);

function createService({ store, publish = async () => {}, onBackground = () => {}, onEvent = () => {}, now = Date.now, opts = {} }) {
  const cfg = {
    presenceMs: 15000, // no ping for this long => shown as "away"
    autoPlayMs: 20000, // offline actor gets auto-played after this long without a ping
    graceMs: 30000, // offline this long in a game => forfeit / host handover
    lobbyRejoinMs: 5 * 60000, // offline this long in the lobby => seat is freed
    emptyTtlMs: 30 * 60000, // nobody seen for this long => room is dropped
    ...opts,
  };

  // ---------- room <-> stored data ----------
  const hydrate = (data) => ({
    ...data,
    g: data.game ? load(registry[data.gameKey], data.game) : null,
  });
  const persist = (R) => {
    const { g, rev, ...rest } = R;
    return { ...rest, game: g ? dump(g) : null };
  };
  const roomMeta = (R, t) => ({
    phase: R.phase,
    gameKey: R.gameKey,
    hostId: R.hostId,
    playerCount: R.players.length,
    nextDeadlineMs: R.phase === 'playing' && R.g && R.g.nextDeadline ? R.g.nextDeadline() : null,
    nowMs: t,
    ttlMs: cfg.emptyTtlMs,
  });

  const byId = (R, id) => R.players.find((p) => p.id === id);
  const bySecret = (R, secret) => (secret ? R.players.find((p) => p.secret === secret) : undefined);

  function deadlineInfo(R, t) {
    const dl = R.phase === 'playing' && R.g && R.g.nextDeadline ? R.g.nextDeadline() : null;
    return dl ? { deadlineInMs: Math.max(0, dl - t) } : {};
  }

  function stateFor(R, p, t) {
    return {
      t: 'state',
      rev: R.rev, // increases with every save; clients drop state older than what they already show
      ...deadlineInfo(R, t),
      you: p.id,
      games: catalog,
      room: {
        code: R.code,
        hostId: R.hostId,
        phase: R.phase,
        gameKey: R.gameKey,
        players: R.players.map((q) => ({ id: q.id, name: q.name, connected: q.conn })),
      },
      game: R.g ? R.g.view(p.id) : null,
    };
  }

  const welcome = (R, p) => ({ t: 'welcome', code: R.code, id: p.id, secret: p.secret, name: p.name, chan: p.chan });
  const err = (msg, fatal) => ({ t: 'error', msg, ...(fatal ? { fatal: true } : {}) });

  function uniqueName(R, name) {
    const taken = new Set(R.players.map((q) => q.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let i = 2; ; i++) {
      const cand = `${name.slice(0, 13)} ${i}`;
      if (!taken.has(cand.toLowerCase())) return cand;
    }
  }

  function addPlayer(R, name, t) {
    const p = {
      id: crypto.randomBytes(4).toString('hex'),
      secret: crypto.randomBytes(16).toString('hex'),
      chan: crypto.randomBytes(12).toString('hex'), // private realtime channel for this player's view
      name: uniqueName(R, name),
      lastSeen: t,
      conn: true,
    };
    R.players.push(p);
    return p;
  }

  function removePlayer(R, id) {
    R.players = R.players.filter((p) => p.id !== id);
    if (R.hostId === id) {
      const next = R.players.find((p) => p.conn) || R.players[0];
      R.hostId = next ? next.id : null;
    }
  }

  function reassignHostIfAway(R, hostId) {
    const host = byId(R, hostId);
    if (R.hostId !== hostId || !host || host.conn) return false;
    const next = R.players.find((p) => p.conn);
    if (!next) return false;
    R.hostId = next.id;
    return true;
  }

  // Merge decoupled heartbeat timestamps into the hydrated room before evaluating presence/timers.
  function applyHeartbeats(R, heartbeats) {
    if (!heartbeats) return;
    for (const q of R.players) {
      if (!(q.lastSeen > 0)) continue; // explicitly departed players (lastSeen === 0) stay departed until rejoin
      const hb = Number(heartbeats[q.id]) || 0;
      if (hb > q.lastSeen) {
        q.lastSeen = hb;
        if (hb > (R.lastActiveAt || 0)) R.lastActiveAt = hb;
      }
    }
  }

  // ---------- lazy timers: run at the start of every request ----------
  // Returns true if anything changed (so the new state should be saved & pushed to everyone).
  function normalize(R, t) {
    let changed = false;

    for (const p of R.players) {
      const c = p.lastSeen > 0 && t - p.lastSeen < cfg.presenceMs;
      if (c !== p.conn) {
        p.conn = c;
        changed = true;
      }
    }

    if (R.phase === 'playing' && R.g) {
      const g = R.g;
      if (g.nextDeadline) {
        const dl = g.nextDeadline();
        if (dl && t >= dl && g.tick(t)) changed = true;
      }
      // Auto-play for an actor who has gone away (bounded so a room of ghosts can't loop forever).
      for (let i = 0; i < 40; i++) {
        const aid = g.actor();
        const ap = aid && byId(R, aid);
        if (!ap || t - ap.lastSeen < cfg.autoPlayMs) break;
        g.autoAct(aid);
        changed = true;
      }
    }

    for (const p of [...R.players]) {
      if (p.conn) continue;
      const off = t - p.lastSeen;
      if (R.phase === 'lobby') {
        if (off >= cfg.lobbyRejoinMs) {
          removePlayer(R, p.id);
          changed = true;
        }
      } else if (off >= cfg.graceMs) {
        const g = R.g;
        if (g && g.forfeit) {
          // Offline for the whole grace period: the other player wins; spectators just drop out.
          if (g.forfeit(p.id)) changed = true;
          if (!g.hasPlayer(p.id)) {
            removePlayer(R, p.id);
            changed = true;
            continue;
          }
        }
      }
    }

    // Hand host to someone who is still here if the host has been away a while.
    const host = byId(R, R.hostId);
    if (host && !host.conn && t - host.lastSeen >= cfg.graceMs) {
      if (reassignHostIfAway(R, host.id)) changed = true;
    }
    return changed;
  }

  // Nobody has been around for a long time, or a 0-player room has gone untouched past emptyTtlMs.
  const isAbandoned = (R, t) =>
    R.players.length > 0
      ? R.players.every((p) => t - p.lastSeen > cfg.emptyTtlMs)
      : t - (R.lastActiveAt || R.createdAt || 0) > cfg.emptyTtlMs;

  // ---------- load -> change -> save (only if dirty, with retry on version conflict) ----------
  // fn(R, p, t) mutates R and returns { msgs, dirty, explicitLeave, event }.
  async function mutate(code, secret, fn, mutOpts = {}) {
    if (!/^[A-Z]{4}$/.test(code)) return { notFound: true };
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      const t = now();
      const row = await store.get(code, {
        secret: mutOpts.allowRejoin ? null : secret,
        nowMs: t,
        ttlMs: cfg.emptyTtlMs,
      });
      if (!row) return { notFound: true };

      const R = hydrate(row.data);
      applyHeartbeats(R, row.heartbeats);
      const p = bySecret(R, secret);

      // Don't let a stale in-flight sync/action revive a player who already clicked Leave (lastSeen === 0).
      if (p && (mutOpts.allowRejoin || p.lastSeen > 0)) {
        p.lastSeen = t;
        R.lastActiveAt = Math.max(R.lastActiveAt || 0, t);
      }

      // Check abandonment BEFORE normalize() so temporarily idle lobby seats don't wipe the room before emptyTtlMs.
      if (isAbandoned(R, t)) {
        await store.delete(code);
        return { notFound: true };
      }

      let dirty = normalize(R, t);
      R.rev = row.version + 1;
      const activePlayer = p && (mutOpts.allowRejoin || p.lastSeen > 0) ? byId(R, p.id) : undefined;
      const res = fn(R, activePlayer, t) || {};
      dirty = dirty || !!res.dirty;

      if (res.explicitLeave && (R.players.length === 0 || R.players.every((q) => q.lastSeen === 0))) {
        // Everyone in the room has explicitly left.
        await store.delete(code);
        return { msgs: res.msgs || [] };
      }

      if (!dirty) {
        // Fast path: nothing in room/game state changed (heartbeat was already persisted by store.get).
        R.rev = row.version;
        const me = activePlayer && byId(R, activePlayer.id);
        if (res.msgs) return { msgs: res.msgs, R };
        if (mutOpts.knownRev != null && Number(mutOpts.knownRev) === R.rev && me) {
          return { msgs: [{ t: 'ack', rev: R.rev, ...deadlineInfo(R, t) }], R };
        }
        return { msgs: me ? [stateFor(R, me, t)] : [], R };
      }

      const saved = await store.save(code, persist(R), row.version, roomMeta(R, t));
      if (!saved) {
        await new Promise((r) => setTimeout(r, 15 + Math.random() * 60));
        continue;
      }

      if (res.event) {
        try { onEvent(res.event); } catch {}
      }

      // Push each player's own view (never the whole room): hidden hands stay private.
      const out = R.players
        .filter((q) => q.lastSeen > 0 && (!activePlayer || q.id !== activePlayer.id))
        .map((q) => ({ chan: q.chan, msg: stateFor(R, q, t) }));
      if (out.length) await publish(out).catch(() => {});

      // Notify a kicked player on their private channel so their UI resets immediately instead of waiting for next poll.
      if (res.kickedChan) {
        await publish([{ chan: res.kickedChan, msg: err('You were removed from that room.', true) }]).catch(() => {});
      }

      const me = activePlayer && byId(R, activePlayer.id);
      const msgs = res.msgs || (me ? [stateFor(R, me, t)] : []);
      return { msgs, R };
    }
    return { msgs: [err('Server is busy — try again.')] };
  }

  function makeCode() {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    return c;
  }

  function startMatch(R, t, eventType) {
    const def = registry[R.gameKey];
    // Keep players who only paused briefly (< graceMs); only drop genuinely offline seats on game start.
    R.players = R.players.filter((q) => q.conn || (q.lastSeen > 0 && t - q.lastSeen < cfg.graceMs));
    if (!byId(R, R.hostId)) {
      const next = R.players.find((q) => q.conn) || R.players[0];
      R.hostId = next ? next.id : null;
    }
    if (R.players.length < def.min) return { msgs: [err(`${def.name} needs at least ${def.min} players.`)], dirty: true };
    if (R.players.length > def.max && !def.spectators) {
      return { msgs: [err(`${def.name} supports at most ${def.max} players.`)], dirty: true };
    }
    // Games that allow spectators seat the first `max` players (join order); everyone else watches.
    R.g = new def.Game(R.players.slice(0, def.max).map((q) => ({ id: q.id, name: q.name })));
    R.phase = 'playing';
    return { dirty: true, event: { type: eventType, game: R.gameKey, players: R.players.length } };
  }

  // ---------- handlers ----------
  const notInRoom = () => ({ msgs: [err('You are not in this room.', true)] });

  async function create(m) {
    const name = cleanName(m.name);
    if (!name) return [err('Enter a name first.')];
    for (let i = 0; i < 20; i++) {
      const t = now();
      const R = {
        code: makeCode(),
        hostId: null,
        phase: 'lobby',
        gameKey: catalog[0].id,
        game: null,
        g: null,
        players: [],
        createdAt: t,
        lastActiveAt: t,
        rev: 1,
      };
      const p = addPlayer(R, name, t);
      R.hostId = p.id;
      if (await store.create(R.code, persist(R), roomMeta(R, t))) {
        if (store.pruneExpired) {
          try { onBackground(store.pruneExpired(t).catch(() => {})); } catch {}
        }
        try { onEvent({ type: 'room_created', game: R.gameKey }); } catch {}
        return [welcome(R, p), stateFor(R, p, t)];
      }
    }
    return [err('Could not create a room — try again.')];
  }

  async function join(m) {
    const code = String(m.code || '').toUpperCase().trim();
    const res = await mutate(
      code,
      m.secret,
      (R, p, t) => {
        if (p) {
          p.conn = true;
          return { msgs: [welcome(R, p), stateFor(R, p, t)], dirty: true };
        }
        if (m.secret && !m.name) return { msgs: [err('You were removed from that room.', true)] };
        const name = cleanName(m.name);
        if (!name) return { msgs: [err('Enter a name first.')] };
        const spectate = R.phase !== 'lobby' && R.g && registry[R.gameKey].spectators;
        if (R.phase !== 'lobby' && !spectate) return { msgs: [err('That game is already in progress.')] };
        if (R.players.length >= MAX_PLAYERS) return { msgs: [err('Room is full.')] };
        const np = addPlayer(R, name, t);
        if (!R.hostId) R.hostId = np.id;
        R.lastActiveAt = t;
        return { msgs: [welcome(R, np), stateFor(R, np, t)], dirty: true };
      },
      { allowRejoin: true }
    );
    if (res.notFound) return [err('Room not found.', !!m.secret)];
    return res.msgs;
  }

  // Run a handler that needs an existing player in an existing room.
  async function asPlayer(m, fn, mutOpts) {
    const res = await mutate(
      String(m.code || '').toUpperCase().trim(),
      m.secret,
      (R, p, t) => {
        if (!p) return notInRoom();
        return fn(R, p, t);
      },
      mutOpts
    );
    if (res.notFound) return [err('Room not found.', true)];
    return res.msgs;
  }

  const handlers = {
    sync: (m) => asPlayer(m, () => ({}), { knownRev: m.rev }),

    select: (m) =>
      asPlayer(m, (R, p) => {
        if (p.id !== R.hostId || R.phase !== 'lobby' || !registry[m.game] || R.gameKey === m.game) return {};
        R.gameKey = m.game;
        return { dirty: true };
      }),

    start: (m) =>
      asPlayer(m, (R, p, t) => {
        if (p.id !== R.hostId || R.phase !== 'lobby') return {};
        return startMatch(R, t, 'game_started');
      }),

    rematch: (m) =>
      asPlayer(m, (R, p, t) => {
        if (p.id !== R.hostId || R.phase !== 'playing' || !R.g) return {};
        if (R.g.phase !== 'gameOver' && R.g.phase !== 'ended') return {};
        return startMatch(R, t, 'game_rematched');
      }),

    act: (m) =>
      asPlayer(m, (R, p) => {
        if (R.phase !== 'playing' || !R.g) return {};
        const e = R.g.handle(p.id, m.action);
        if (e) return { msgs: [err(e)] };
        return { dirty: true };
      }),

    kick: (m) =>
      asPlayer(m, (R, p) => {
        if (p.id !== R.hostId || R.phase !== 'lobby') return {};
        const target = m.target && byId(R, String(m.target));
        if (!target || target.id === p.id) return {};
        removePlayer(R, target.id);
        return { dirty: true, kickedChan: target.chan };
      }),

    host: (m) =>
      asPlayer(m, (R, p) => {
        if (p.id !== R.hostId) return {};
        const target = m.target && byId(R, String(m.target));
        if (!target || target.id === R.hostId || !(target.lastSeen > 0)) return {};
        R.hostId = target.id;
        return { dirty: true };
      }),

    lobby: (m) =>
      asPlayer(m, (R, p, t) => {
        if (p.id !== R.hostId || R.phase !== 'playing') return {};
        R.g = null;
        R.phase = 'lobby';
        R.players = R.players.filter((q) => q.lastSeen > 0 && t - q.lastSeen < cfg.lobbyRejoinMs);
        return { dirty: true };
      }),

    leave: (m) =>
      asPlayer(m, (R, p) => {
        if (R.phase === 'lobby') {
          removePlayer(R, p.id);
          return { msgs: [{ t: 'left' }], dirty: true, explicitLeave: true };
        }
        p.conn = false;
        p.lastSeen = 0;
        const g = R.g;
        if (g && g.forfeit) {
          g.forfeit(p.id); // leaving a game in progress forfeits it (no-op for spectators)
          if (!g.hasPlayer(p.id)) {
            removePlayer(R, p.id);
            return { msgs: [{ t: 'left' }], dirty: true, explicitLeave: true };
          }
        }
        reassignHostIfAway(R, p.id);
        return { msgs: [{ t: 'left' }], dirty: true, explicitLeave: true };
      }),
  };

  // Entry point: one client message in, a list of messages for that client out.
  async function handle(m) {
    if (!m || typeof m.t !== 'string') return [err('Bad request.')];
    try {
      if (m.t === 'create') return await create(m);
      if (m.t === 'join') return await join(m);
      if (Object.hasOwn(handlers, m.t)) return await handlers[m.t](m);
      return [err('Unknown request.')];
    } catch (e) {
      console.error(e);
      return [err('Server error.')];
    }
  }

  return { handle, cfg, store };
}

module.exports = { createService };
