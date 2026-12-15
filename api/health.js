'use strict';
// Vercel Function: deployment health and store reachability check (never leaks secrets).
const { serviceFromEnv, healthHandler } = require('../lib/http');

let svc;
const handler = healthHandler(() => {
  svc = svc || serviceFromEnv();
  return svc;
});

module.exports = (req, res) => handler(req, res);
