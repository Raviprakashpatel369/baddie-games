'use strict';
// Vercel Function: every game action goes through here. State lives in Supabase.
const { serviceFromEnv, rpcHandler } = require('../lib/http');

let handler;
module.exports = (req, res) => {
  try {
    handler = handler || rpcHandler(serviceFromEnv());
  } catch (e) {
    console.error('rpc init error:', e.message);
    res.statusCode = 503;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(
      JSON.stringify({ msgs: [{ t: 'error', msg: 'Server is not configured yet (missing SUPABASE_SERVICE_KEY).' }] })
    );
  }
  return handler(req, res);
};
