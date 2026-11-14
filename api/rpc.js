'use strict';
// Vercel serverless function: every game action goes through here. State lives in Supabase.
const { serviceFromEnv, rpcHandler } = require('../lib/http');

let handler;
module.exports = (req, res) => {
  try {
    handler = handler || rpcHandler(serviceFromEnv());
  } catch (e) {
    console.error(e.message);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ msgs: [{ t: 'error', msg: 'Server is not configured yet (missing Supabase settings).' }] }));
  }
  return handler(req, res);
};
