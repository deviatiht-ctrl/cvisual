'use strict';

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://oykuhhogcdbmoybskexd.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '';
const WA_SESSIONS_BUCKET = process.env.WA_SESSIONS_BUCKET || 'cvisual-wa-sessions';

if (!SUPABASE_SERVICE_KEY) {
  console.warn('[Supabase] WARNING: SUPABASE_SERVICE_ROLE_KEY is not set. Database and storage calls will fail.');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY || 'missing-key', {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});

module.exports = {
  supabase,
  SUPABASE_URL,
  WA_SESSIONS_BUCKET,
};
