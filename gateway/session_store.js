'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { supabase, WA_SESSIONS_BUCKET } = require('./supabase_client');

const SESSIONS_ROOT = path.join(process.cwd(), '.wa_sessions');

function getSessionDir(accountIndex) {
  return path.join(SESSIONS_ROOT, `baileys-account-${accountIndex}`);
}

function getStorageKey(accountIndex) {
  return `baileys-account-${accountIndex}.tar.gz`;
}

/**
 * Compress all files in baileys-account-<index> into a gzipped JSON bundle in memory
 * (no OS tar dependency) and upload to Supabase Storage cvisual-wa-sessions.
 */
async function backupSessionToCloud(accountIndex) {
  const dir = getSessionDir(accountIndex);
  if (!fs.existsSync(dir)) return false;

  const files = fs.readdirSync(dir);
  if (!files.length) return false;

  const bundle = {};
  for (const file of files) {
    if (file.endsWith('.tmp')) continue;
    const fullPath = path.join(dir, file);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        bundle[file] = fs.readFileSync(fullPath).toString('base64');
      }
    } catch (_) {
      continue;
    }
  }

  if (Object.keys(bundle).length === 0) return false;

  const jsonBuffer = Buffer.from(JSON.stringify(bundle), 'utf8');
  const gzBuffer = zlib.gzipSync(jsonBuffer);

  const { error } = await supabase.storage
    .from(WA_SESSIONS_BUCKET)
    .upload(getStorageKey(accountIndex), gzBuffer, {
      contentType: 'application/gzip',
      upsert: true,
    });

  if (error) {
    console.error(`[SessionStore] Cloud backup failed for #${accountIndex}:`, error.message);
    return false;
  }
  return true;
}

/**
 * Download and restore baileys-account-<index> from Supabase Storage before makeWASocket.
 */
async function restoreSessionFromCloud(accountIndex) {
  const dir = getSessionDir(accountIndex);
  const { data, error } = await supabase.storage
    .from(WA_SESSIONS_BUCKET)
    .download(getStorageKey(accountIndex));

  if (error || !data) {
    return false;
  }

  try {
    const arrayBuffer = await data.arrayBuffer();
    const gzBuffer = Buffer.from(arrayBuffer);
    const jsonBuffer = zlib.gunzipSync(gzBuffer);
    const bundle = JSON.parse(jsonBuffer.toString('utf8'));

    fs.mkdirSync(dir, { recursive: true });
    for (const [filename, b64] of Object.entries(bundle)) {
      const safeName = path.basename(filename);
      fs.writeFileSync(path.join(dir, safeName), Buffer.from(b64, 'base64'));
    }
    return Object.keys(bundle).length > 0;
  } catch (err) {
    console.error(`[SessionStore] Failed to restore session #${accountIndex}:`, err.message);
    return false;
  }
}

/**
 * Delete local session directory and cloud backup (e.g. on 401 loggedOut or manual reset).
 */
async function clearSession(accountIndex) {
  const dir = getSessionDir(accountIndex);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await supabase.storage.from(WA_SESSIONS_BUCKET).remove([getStorageKey(accountIndex)]).catch(() => {});
}

module.exports = {
  SESSIONS_ROOT,
  getSessionDir,
  backupSessionToCloud,
  restoreSessionFromCloud,
  clearSession,
};
