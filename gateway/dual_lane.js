'use strict';

const { supabase } = require('./supabase_client');
const {
  FAST_LANE_KINDS,
  IMMEDIATE_KINDS,
  prepareOutgoingMessage,
  simulateHumanTyping,
  formatJid,
} = require('./shield');

class DualLaneEngine {
  constructor(clusterManager, { onWebhook } = {}) {
    this.cluster = clusterManager;
    this.onWebhook = onWebhook;
    this.lineNextAvailableAt = new Map(); // account_index -> timestamp ms
    this.isRunning = false;
    this.pollTimer = null;
  }

  isQuietHours() {
    const tz = process.env.QUIET_HOURS_TZ || 'America/Port-au-Prince';
    const nowStr = new Date().toLocaleTimeString('en-GB', {
      timeZone: tz,
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
    const [hh, mm] = nowStr.split(':').map(Number);
    const mins = hh * 60 + mm;
    // 20:30 (1230) to 08:00 (480)
    return mins >= 20 * 60 + 30 || mins < 8 * 60;
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.pollTimer = setInterval(() => this.processNextBatch(), 4000);
    console.log('[DualLane] Engine started.');
  }

  stop() {
    this.isRunning = false;
    clearInterval(this.pollTimer);
  }

  async sendDirectNow({ tenantId, to, message, kind = 'manual_direct', accountIndex = null, pdfBase64 = null, pdfFileName = null, metadata = {} }) {
    const selection = await this.cluster.selectAccountForTenant(tenantId, accountIndex);
    if (!selection) {
      throw new Error('No READY WhatsApp line available for this tenant');
    }

    const { instance } = selection;
    const jid = formatJid(to);
    const preparedText = prepareOutgoingMessage(message, kind, metadata);

    if (!IMMEDIATE_KINDS.has(kind)) {
      await simulateHumanTyping(instance.sock, jid);
    }

    let sentMsg;
    if (pdfBase64) {
      const buffer = Buffer.from(pdfBase64, 'base64');
      sentMsg = await instance.sock.sendMessage(jid, {
        document: buffer,
        mimetype: 'application/pdf',
        fileName: pdfFileName || 'document.pdf',
        caption: preparedText,
      });
    } else {
      sentMsg = await instance.sock.sendMessage(jid, { text: preparedText });
    }

    // Update counters
    const isFast = FAST_LANE_KINDS.has(kind);
    await supabase
      .from('cvisual_whatsapp_accounts')
      .update({
        last_sent_at: new Date().toISOString(),
        sent_transactional_today: isFast ? (selection.row.sent_transactional_today || 0) + 1 : selection.row.sent_transactional_today,
        sent_reminders_today: !isFast ? (selection.row.sent_reminders_today || 0) + 1 : selection.row.sent_reminders_today,
      })
      .eq('account_index', instance.accountIndex);

    return {
      messageId: sentMsg?.key?.id || null,
      accountIndex: instance.accountIndex,
      sentByPhone: instance.phoneNumber,
    };
  }

  async processNextBatch() {
    if (!this.isRunning) return;

    const { data: pending, error } = await supabase
      .from('cvisual_messages_outbox')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(10);

    if (error || !pending || !pending.length) return;

    const quiet = this.isQuietHours();

    for (const msg of pending) {
      const isFast = FAST_LANE_KINDS.has(msg.kind);
      const isImmediate = IMMEDIATE_KINDS.has(msg.kind);

      // Slow lane pauses during Quiet Hours (20:30 - 08:00 America/Port-au-Prince)
      if (!isFast && quiet) continue;

      let selection;
      try {
        selection = await this.cluster.selectAccountForTenant(msg.tenant_id, msg.assigned_account_index);
      } catch (err) {
        await supabase
          .from('cvisual_messages_outbox')
          .update({ status: 'failed', error_message: err.message })
          .eq('id', msg.id);
        continue;
      }

      if (!selection) continue;

      const { row, instance } = selection;
      const now = Date.now();
      const nextAllowed = this.lineNextAvailableAt.get(instance.accountIndex) || 0;
      if (!isImmediate && now < nextAllowed) continue;

      // Daily limit check for slow lane
      const dailyLimit = row.daily_reminder_limit || Number(process.env.DEFAULT_DAILY_REMINDER_LIMIT || 45);
      if (!isFast && (row.sent_reminders_today || 0) >= dailyLimit) {
        continue;
      }

      // Lock message as processing
      await supabase
        .from('cvisual_messages_outbox')
        .update({ status: 'processing', assigned_account_index: instance.accountIndex })
        .eq('id', msg.id);

      try {
        const res = await this.sendDirectNow({
          tenantId: msg.tenant_id,
          to: msg.to_phone,
          message: msg.message,
          kind: msg.kind,
          accountIndex: instance.accountIndex,
          pdfBase64: msg.pdf_base64,
          pdfFileName: msg.pdf_file_name,
          metadata: msg.metadata || {},
        });

        await supabase
          .from('cvisual_messages_outbox')
          .update({
            status: 'sent',
            sent_by_phone: res.sentByPhone,
            sent_at: new Date().toISOString(),
          })
          .eq('id', msg.id);

        // Schedule next slot for this line
        if (!isImmediate) {
          if (isFast) {
            // Fast lane: 2.5 to 3.5 minutes
            const waitMs = (150 + Math.floor(Math.random() * 60)) * 1000;
            this.lineNextAvailableAt.set(instance.accountIndex, Date.now() + waitMs);
          } else {
            // Slow lane: 10 to 16 minutes + 10 min cooldown every 5 consecutive messages
            const consec = (row.consecutive_reminders_count || 0) + 1;
            let waitMs = (600 + Math.floor(Math.random() * 360)) * 1000;
            if (consec % 5 === 0) waitMs += 600 * 1000;
            this.lineNextAvailableAt.set(instance.accountIndex, Date.now() + waitMs);
            await supabase
              .from('cvisual_whatsapp_accounts')
              .update({ consecutive_reminders_count: consec })
              .eq('account_index', instance.accountIndex);
          }
        }

        if (typeof this.onWebhook === 'function') {
          this.onWebhook(msg.tenant_id, 'message.sent', { id: msg.id, to: msg.to_phone, kind: msg.kind });
        }
      } catch (err) {
        const retries = (msg.retry_count || 0) + 1;
        await supabase
          .from('cvisual_messages_outbox')
          .update({
            status: retries >= 3 ? 'failed' : 'pending',
            retry_count: retries,
            error_message: err.message,
          })
          .eq('id', msg.id);

        if (retries >= 3 && typeof this.onWebhook === 'function') {
          this.onWebhook(msg.tenant_id, 'message.failed', { id: msg.id, error: err.message });
        }
      }
    }
  }
}

module.exports = { DualLaneEngine };
