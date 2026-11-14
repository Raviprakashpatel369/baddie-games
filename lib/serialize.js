'use strict';
// Save / restore a game instance as plain JSON so rooms can live in a database.
// Games are plain data (plus a few Set/Map fields). Functions are dropped; a game that needs one back
// (e.g. an rng) implements an optional rehydrate() hook.

function replacer(_key, value) {
  if (value instanceof Set) return { __set: [...value] };
  if (value instanceof Map) return { __map: [...value] };
  return value;
}

function reviver(_key, value) {
  if (value && typeof value === 'object') {
    if (Array.isArray(value.__set)) return new Set(value.__set);
    if (Array.isArray(value.__map)) return new Map(value.__map);
  }
  return value;
}

// Returns a JSON-safe value (not a string) describing the game's current state.
function dump(game) {
  return JSON.parse(JSON.stringify(game, replacer));
}

// Rebuild a game instance of class `def.Game` from dump() output, without running its constructor.
function load(def, data) {
  const game = Object.create(def.Game.prototype);
  Object.assign(game, JSON.parse(JSON.stringify(data), reviver));
  if (typeof game.rehydrate === 'function') game.rehydrate();
  return game;
}

module.exports = { dump, load };
