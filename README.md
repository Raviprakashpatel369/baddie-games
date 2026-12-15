# Baddie Games

Room-based multiplayer party games built for mobile and desktop browsers, supporting both **serverless hosting on Vercel + Supabase** and **standalone WebSocket hosting**.

## Games

- **Flip Seven** (2–8 players) — Push-your-luck card game; race to 200 without repeating a number.
- **Bomb Pussies** (2–5 players) — Exploding-kitten survival with real-time Nope reaction windows, Attacks, Favors, and cat combos.
- **Guess Who?** (2 players) — Pick a secret character, ask yes/no questions, flip down suspects, and make the winning guess.
- **Duel for Cardia** (2 players + spectators) — Simultaneous card encounters where winners earn signets and losers trigger card abilities.

## Local Development

```bash
# Serverless HTTP mode (matches Vercel /api routes; uses in-memory store if Supabase env vars are unset)
npm run dev:http

# Standalone WebSocket server mode
npm start

# Run unit, UI, and end-to-end test suites
npm test
```

## Production Setup (Vercel + Supabase)

1. **Database schema**: Apply [`supabase/schema.sql`](./supabase/schema.sql) in your Supabase project (creates isolated `public.baddie_rooms` and `public.baddie_room_heartbeats` tables with RLS enabled, `service_role`-only access, and single-round-trip atomic RPCs).
2. **Vercel environment variables**:
   - `SUPABASE_URL` — your Supabase project URL
   - `SUPABASE_ANON_KEY` (or `SUPABASE_PUBLISHABLE_KEY`) — your `sb_publishable_...` key (used by browsers to subscribe to private-channel Realtime Broadcast pushes)
   - `SUPABASE_SERVICE_KEY` (or `SUPABASE_SECRET_KEY`) — your `sb_secret_...` key (server-only; never sent to browsers)
3. **Health check**: Visit `/api/health` on your deployment to verify Supabase connectivity and active Vercel region (`sin1`).
