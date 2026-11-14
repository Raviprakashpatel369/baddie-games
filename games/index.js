'use strict';
// Game registry. To add a game: create games/<id>.js exporting
// { id, name, desc, min, max, Game } and add it here, then add a client
// renderer in public/games/<id>.js that registers window.Games[<id>].
// Optional Game hooks: nextDeadline() / tick(now) for timer-driven phases.
// Optional def flag `spectators: true` (with Game hooks hasPlayer(pid) and forfeit(pid)): players beyond `max`
// become spectators, people can join mid-game as spectators, and a player who leaves or stays offline forfeits.
const list = [require('./flip7'), require('./kittens'), require('./guesswho'), require('./cardia')];

const registry = Object.fromEntries(list.map((g) => [g.id, g]));
const catalog = list.map(({ id, name, desc, min, max, spectators }) => ({ id, name, desc, min, max, spectators: !!spectators }));

module.exports = { registry, catalog };
