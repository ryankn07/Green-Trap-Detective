'use strict';
const { createServerlessHandler } = require('../server/serverless-game.cjs');
const { SupabaseRoomStore } = require('../server/supabase-room-store.cjs');

let cachedConfig = null;
let cachedStore = null;

function getScopedStore() {
  const enabled = process.env.GAME_TRIAL_ENABLED === '1';
  const url = process.env.GAME_SUPABASE_URL || '';
  const key = process.env.GAME_SUPABASE_SERVICE_KEY || '';
  if (!enabled) {
    cachedConfig = null;
    cachedStore = null;
    return null;
  }
  if (!cachedStore || cachedConfig?.url !== url || cachedConfig?.key !== key) {
    try {
      cachedStore = new SupabaseRoomStore({ url, key });
      cachedConfig = { url, key };
    } catch {
      /* Missing configuration fails closed; no in-memory fallback. */
      cachedStore = null;
      cachedConfig = null;
      return null;
    }
  }
  return cachedStore.withBudget(24000);
}

const handler = createServerlessHandler({ getStore: getScopedStore });

module.exports = async function game(req, res) {
  return handler(req, res);
};
