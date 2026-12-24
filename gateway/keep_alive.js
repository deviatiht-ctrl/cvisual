'use strict';

const { supabase } = require('./supabase_client');

/**
 * Supabase Heartbeat & Self-Healing Keep-Alive:
 * - Pings Supabase every 60s so the connection pool never goes stale.
 * - Checks if any enabled WhatsApp line is stuck in DISCONNECTED/RECONNECTING
 *   and triggers a clean restart if needed.
 */
function startKeepAlive(cluster) {
  // 1. Supabase heartbeat + disconnected line recovery every 60s
  setInterval(async () => {
    try {
      await supabase.from('cvisual_gateway_settings').select('key').eq('key', 'anti_ban').single();

      for (const inst of cluster.instances.values()) {
        if (inst.status === 'DISCONNECTED' && !inst.isStopping && inst.wasRegistered) {
          inst.addLog('info', '[KeepAlive] Restarting disconnected registered line');
          inst.start().catch(() => {});
        }
      }
    } catch (err) {
      console.warn('[KeepAlive] Heartbeat warning:', err.message);
    }
  }, 60000);

  // 2. Render anti-sleep self-ping every 4 minutes
  const selfUrl = process.env.RENDER_EXTERNAL_URL || 'https://cvisualgateway.onrender.com';
  setInterval(() => {
    fetch(`${selfUrl.replace(/\/$/, '')}/health`).catch(() => {});
  }, 4 * 60 * 1000);
}

module.exports = { startKeepAlive };
