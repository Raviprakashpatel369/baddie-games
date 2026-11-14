'use strict';
// Vercel serverless function: runtime config for the browser (public values only).
const { configHandler } = require('../lib/http');

module.exports = configHandler();
