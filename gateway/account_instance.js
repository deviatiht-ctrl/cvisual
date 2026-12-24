'use strict';

const fs = require('fs');
const pino = require('pino');
const QRCode = require('qrcode');
const { NodeCache } = require('@cacheable/node-cache');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const { supabase } = require('./supabase_client');
const {
  getSessionDir,
  backupSessionToCloud,
  restoreSessionFromCloud,
  clearSession,
} = require('./session_store');

const silentLogger = pino({ level: 'silent' });
const FALLBACK_WA_VERSION = [2, 3000, 1058320968];

async function resolveWaVersion() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await Promise.race([
      fetchLatestWaWebVersion({}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);
    clearTimeout(timer);
    if (res?.version && Array.isArray(res.version)) return res.version;
  } catch (_) {}

  try {
    const res = await fetchLatestBaileysVersion();
    if (res?.version && Array.isArray(res.version)) return res.version;
  } catch (_) {}

  return FALLBACK_WA_VERSION;
}

class AccountInstance {
  constructor(accountRow, { onMessageUpsert } = {}) {
    this.accountIndex = accountRow.account_index;
    this.label = accountRow.label || `Ligne #${accountRow.account_index}`;
    this.tenantId = accountRow.tenant_id || null;
    this.status = accountRow.service_status || 'DISCONNECTED';
    this.phoneNumber = accountRow.phone_number || null;
    this.qrDataUrl = accountRow.qr_code_data_url || null;
    this.restrictedUntil = accountRow.restricted_until || null;
    this.sock = null;
    this.wasRegistered = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.backupTimer = null;
    this.isStopping = false;
    this.logs = [];
    this.msgRetryCounterCache = new NodeCache();
    this.onMessageUpsert = onMessageUpsert;
  }

  addLog(level, message) {
    const entry = { ts: new Date().toISOString(), level, message };
    this.logs.push(entry);
    if (this.logs.length > 200) this.logs.shift();
    console.log(`[WA #${this.accountIndex}] [${level}] ${message}`);
  }

  async syncDb(patch) {
    try {
      await supabase
        .from('cvisual_whatsapp_accounts')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('account_index', this.accountIndex);
    } catch (err) {
      this.addLog('error', `DB sync failed: ${err.message}`);
    }
  }

  async start() {
    if (this.isStopping) return;
    clearTimeout(this.reconnectTimer);

    if (this.restrictedUntil && new Date(this.restrictedUntil) > new Date()) {
      this.status = 'RESTRICTED';
      await this.syncDb({ service_status: 'RESTRICTED' });
      this.addLog('warn', `Line restricted until ${this.restrictedUntil}`);
      return;
    }

    this.status = 'CONNECTING';
    await this.syncDb({ service_status: 'CONNECTING' });

    const sessionDir = getSessionDir(this.accountIndex);
    if (!fs.existsSync(sessionDir) || fs.readdirSync(sessionDir).length === 0) {
      const restored = await restoreSessionFromCloud(this.accountIndex);
      if (restored) {
        this.addLog('info', 'Restored session from Supabase Storage');
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    this.wasRegistered = Boolean(state?.creds?.registered);
    const version = await resolveWaVersion();

    const sock = makeWASocket({
      version,
      logger: silentLogger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger),
      },
      msgRetryCounterCache: this.msgRetryCounterCache,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 15000,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    this.sock = sock;

    // Periodic cloud backup every 60s
    clearInterval(this.backupTimer);
    this.backupTimer = setInterval(() => {
      if (this.status === 'READY') {
        backupSessionToCloud(this.accountIndex).catch(() => {});
      }
    }, 60000);

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      await backupSessionToCloud(this.accountIndex);
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          this.status = 'QR_PENDING';
          await this.syncDb({
            service_status: 'QR_PENDING',
            qr_code_data_url: this.qrDataUrl,
          });
          this.addLog('info', 'QR code generated, awaiting scan');
        } catch (err) {
          this.addLog('error', `QR generation error: ${err.message}`);
        }
      }

      if (connection === 'open') {
        this.reconnectAttempt = 0;
        this.wasRegistered = true;
        this.qrDataUrl = null;
        this.status = 'READY';
        const rawJid = sock.user?.id || '';
        this.phoneNumber = rawJid.split(':')[0].split('@')[0] || this.phoneNumber;
        await this.syncDb({
          service_status: 'READY',
          qr_code_data_url: null,
          phone_number: this.phoneNumber,
          restricted_until: null,
        });
        await backupSessionToCloud(this.accountIndex);
        this.addLog('info', `Connected & READY as ${this.phoneNumber}`);
      }

      if (connection === 'close') {
        const err = lastDisconnect?.error;
        const statusCode = err?.output?.statusCode || err?.data?.statusCode || 0;
        const reasonText = err?.message || '';
        this.addLog('warn', `Connection closed (code=${statusCode}, reason=${reasonText})`);

        if (this.isStopping) {
          this.status = 'DISCONNECTED';
          await this.syncDb({ service_status: 'DISCONNECTED' });
          return;
        }

        // 515: restartRequired -> save creds & re-init immediately
        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          await saveCreds();
          this.addLog('info', '515 restartRequired -> re-initializing immediately');
          setImmediate(() => this.start());
          return;
        }

        // 401: loggedOut -> clean local + cloud backup & show new QR
        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          this.wasRegistered = false;
          this.phoneNumber = null;
          this.qrDataUrl = null;
          await clearSession(this.accountIndex);
          this.status = 'DISCONNECTED';
          await this.syncDb({
            service_status: 'DISCONNECTED',
            phone_number: null,
            qr_code_data_url: null,
          });
          this.addLog('warn', '401 loggedOut -> session cleared, restarting for fresh QR');
          setTimeout(() => this.start(), 1500);
          return;
        }

        // 403 / reachoutTimeLock -> restrict 24h
        if (statusCode === 403 || reasonText.toLowerCase().includes('reachouttimelock')) {
          const until = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
          this.restrictedUntil = until;
          this.status = 'RESTRICTED';
          await this.syncDb({
            service_status: 'RESTRICTED',
            restricted_until: until,
          });
          this.addLog('error', `403/reachoutTimeLock -> restricted until ${until}`);
          return;
        }

        // 440: connectionReplaced -> DISCONNECTED without infinite loop
        if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
          this.status = 'DISCONNECTED';
          await this.syncDb({ service_status: 'DISCONNECTED' });
          this.addLog('warn', '440 connectionReplaced -> stopped to avoid loop');
          return;
        }

        // Other network drops on registered line -> infinite auto-reconnect with progressive backoff (max 25s)
        if (this.wasRegistered) {
          this.reconnectAttempt += 1;
          const delayMs = Math.min(25000, 1500 * Math.pow(1.5, Math.min(this.reconnectAttempt, 8)));
          this.status = 'RECONNECTING';
          await this.syncDb({ service_status: 'RECONNECTING' });
          this.addLog('info', `Auto-reconnecting in ${Math.round(delayMs)}ms (attempt #${this.reconnectAttempt})`);
          this.reconnectTimer = setTimeout(() => this.start(), delayMs);
        } else if (statusCode === 408) {
          // QR expired -> automatically generate a fresh QR code
          this.status = 'CONNECTING';
          await this.syncDb({ service_status: 'CONNECTING', qr_code_data_url: null });
          this.addLog('info', 'QR expired (408) -> auto-refreshing fresh QR code...');
          this.reconnectTimer = setTimeout(() => this.start(), 2000);
        } else {
          this.status = 'DISCONNECTED';
          await this.syncDb({ service_status: 'DISCONNECTED' });
        }
      }
    });

    sock.ev.on('messages.upsert', async (m) => {
      if (typeof this.onMessageUpsert === 'function') {
        try {
          await this.onMessageUpsert(this, m);
        } catch (err) {
          this.addLog('error', `autoReply error: ${err.message}`);
        }
      }
    });

    // Handle incoming WhatsApp calls
    sock.ev.on('call', async (calls) => {
      for (const call of calls || []) {
        if (call.status === 'offer' && call.from) {
          this.addLog('info', `Incoming call from ${call.from}`);
          try {
            await sock.sendMessage(call.from, {
              text: 'Bonjour ! Je ne peux pas prendre d’appel vocal pour le moment, mais je suis là par message ou note vocale. Comment puis-je vous aider ?',
            });
          } catch (_) {}
        }
      }
    });
  }

  async stop() {
    this.isStopping = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.backupTimer);
    await backupSessionToCloud(this.accountIndex).catch(() => {});
    try {
      this.sock?.end(undefined);
    } catch (_) {}
    this.status = 'DISCONNECTED';
  }

  async reset() {
    await this.stop();
    this.isStopping = false;
    this.wasRegistered = false;
    this.phoneNumber = null;
    this.qrDataUrl = null;
    await clearSession(this.accountIndex);
    await this.syncDb({
      service_status: 'DISCONNECTED',
      phone_number: null,
      qr_code_data_url: null,
      restricted_until: null,
    });
    await this.start();
  }
}

module.exports = { AccountInstance };
