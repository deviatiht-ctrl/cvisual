'use strict';

const express = require('express');
const crypto = require('crypto');
const { supabase } = require('../supabase_client');
const { formatJid } = require('../shield');
const { tenantHasAi } = require('../auto_reply_engine');
const {
  PLAN_CATALOG,
  createMerchantPayment,
  verifyMerchantPayment,
  verifyWebhookSignature,
  activateTenantPlan,
} = require('../plopplop');

function createV1Router({ cluster, dualLane, autoReplyEngine }) {
  const router = express.Router();

  async function getTenantUsage(tenantId) {
    const now = new Date();
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

    const { data: rows } = await supabase
      .from('cvisual_messages_outbox')
      .select('created_at')
      .eq('tenant_id', tenantId)
      .gte('created_at', startOfMonth)
      .in('status', ['sent', 'pending', 'processing']);

    let sentToday = 0;
    const sentThisMonth = (rows || []).length;
    for (const r of rows || []) {
      if (r.created_at >= startOfDay) sentToday++;
    }
    return { sentToday, sentThisMonth };
  }

  async function enforceQuota(tenant, count = 1) {
    const { sentToday, sentThisMonth } = await getTenantUsage(tenant.id);
    if (tenant.daily_quota > 0 && sentToday + count > tenant.daily_quota) {
      return `Quota journalier dépassé (${sentToday}/${tenant.daily_quota} messages aujourd'hui)`;
    }
    if (tenant.monthly_quota > 0 && sentThisMonth + count > tenant.monthly_quota) {
      return `Quota mensuel dépassé (${sentThisMonth}/${tenant.monthly_quota} messages ce mois-ci)`;
    }
    return null;
  }

  // Auth middleware for tenant endpoints (Authorization: Bearer cv_live_... or X-API-Key)
  async function requireTenant(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const apiKey = bearer || req.headers['x-api-key'] || '';

    if (!apiKey) {
      return res.status(401).json({ error: 'Missing API key (Authorization: Bearer cv_live_... or X-API-Key)' });
    }

    const { data: tenant, error } = await supabase
      .from('cvisual_tenants')
      .select('*')
      .eq('api_key', apiKey)
      .single();

    if (error || !tenant) {
      return res.status(401).json({ error: 'Invalid API key' });
    }
    if (!tenant.is_active) {
      return res.status(403).json({ error: 'Tenant account is disabled' });
    }
    if (tenant.expires_at && new Date(tenant.expires_at) < new Date()) {
      return res.status(403).json({ error: 'Tenant plan has expired' });
    }

    req.tenant = tenant;
    next();
  }

  function requireAiPlan(req, res, next) {
    if (!tenantHasAi(req.tenant)) {
      return res.status(403).json({
        error: `Votre plan (${req.tenant.plan_tier}) n'inclut pas l'Agent IA. Passez au plan Pro IA ou Enterprise.`,
      });
    }
    next();
  }

  // Public Docs & Discovery
  router.get('/docs', (req, res) => {
    res.json({
      name: 'CVisual WhatsApp Gateway & AI API',
      version: '2.0.0',
      auth: 'Authorization: Bearer cv_live_... or X-API-Key',
      endpoints: [
        'GET /api/v1/me',
        'GET /api/v1/status',
        'POST /api/v1/messages/send',
        'POST /api/v1/messages/send-bulk',
        'POST /api/v1/messages/send-voice',
        'GET /api/v1/messages',
        'GET /api/v1/messages/:id/status',
        'POST /api/v1/messages/:id/cancel',
        'POST /api/v1/messages/:id/retry',
        'POST /api/v1/numbers/check',
        'GET /api/v1/lines/dedicated',
        'POST /api/v1/lines/dedicated',
        'GET /api/v1/lines/auto-reply',
        'PUT /api/v1/lines/auto-reply',
        'GET /api/v1/knowledge-base',
        'POST /api/v1/knowledge-base',
        'DELETE /api/v1/knowledge-base/:id',
        'POST /api/v1/ai/train-chat',
        'POST /api/v1/ai/train-url',
        'POST /api/v1/ai/train-image',
        'POST /api/v1/ai/test',
        'GET /api/v1/accounts/:index/qr',
        'POST /api/v1/accounts/:index/start',
        'POST /api/v1/accounts/:index/reset',
        'GET /api/v1/accounts/:index/logs',
        'GET /api/v1/webhooks',
        'POST /api/v1/webhooks/register',
        'DELETE /api/v1/webhooks/:id',
        'POST /api/v1/webhooks/:id/test',
        'GET /api/v1/plans',
        'POST /api/v1/payments/create',
        'POST /api/v1/payments/verify',
      ],
    });
  });

  router.get('/plans', (req, res) => {
    res.json({ plans: PLAN_CATALOG });
  });

  // Public registration / plan request
  router.post('/plan-requests', async (req, res) => {
    const { company_name, email, phone, requested_plan, notes } = req.body || {};
    if (!company_name || !email || !requested_plan) {
      return res.status(400).json({ error: 'company_name, email, and requested_plan are required' });
    }
    const { data, error } = await supabase
      .from('cvisual_plan_requests')
      .insert({
        company_name,
        email,
        phone: phone || null,
        requested_plan,
        notes: notes || null,
        status: 'pending',
      })
      .select('*')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ request: data });
  });

  // Plop Plop Webhook (public, verified by HMAC-SHA256)
  router.post('/payments/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig = req.headers['x-webhook-signature'] || '';
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body || {});
    if (sig && !verifyWebhookSignature(raw, sig)) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
    let payload;
    try {
      payload = typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : JSON.parse(raw);
    } catch {
      return res.status(400).json({ error: 'Invalid JSON' });
    }

    if (payload?.event === 'transaction.status_changed' && payload?.transaction?.new_status === 'ok') {
      const ref = payload.transaction.reference_id;
      const { data: txRow } = await supabase
        .from('cvisual_payment_transactions')
        .update({ status: 'ok', raw_response: payload, updated_at: new Date().toISOString() })
        .eq('reference_id', ref)
        .select('*')
        .single();

      if (txRow) await activateTenantPlan(txRow);
    }
    res.status(200).json({ received: true });
  });

  // Authenticated Tenant Routes
  router.get('/me', requireTenant, async (req, res) => {
    const [{ data: lines }, usage] = await Promise.all([
      supabase
        .from('cvisual_whatsapp_accounts')
        .select('account_index, label, phone_number, service_status, daily_reminder_limit, sent_reminders_today, sent_transactional_today')
        .eq('tenant_id', req.tenant.id),
      getTenantUsage(req.tenant.id),
    ]);

    const aiEnabled = tenantHasAi(req.tenant);
    res.json({
      tenant: {
        id: req.tenant.id,
        name: req.tenant.name,
        email: req.tenant.email,
        plan_tier: req.tenant.plan_tier,
        daily_quota: req.tenant.daily_quota,
        monthly_quota: req.tenant.monthly_quota,
        expires_at: req.tenant.expires_at,
      },
      usage: {
        sent_today: usage.sentToday,
        sent_this_month: usage.sentThisMonth,
        daily_remaining: Math.max(0, (req.tenant.daily_quota || 0) - usage.sentToday),
        monthly_remaining: Math.max(0, (req.tenant.monthly_quota || 0) - usage.sentThisMonth),
      },
      features: {
        private_line: ['pro', 'enterprise'].includes(req.tenant.plan_tier),
        ai_enabled: aiEnabled,
        voice_enabled: aiEnabled,
      },
      dedicated_lines: lines || [],
    });
  });

  router.get('/status', requireTenant, async (req, res) => {
    const { data: dedicated } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('account_index, label, phone_number, service_status, tenant_id')
      .eq('tenant_id', req.tenant.id)
      .eq('is_enabled', true);

    let accounts = dedicated || [];
    if (!accounts.length) {
      const { data: shared } = await supabase
        .from('cvisual_whatsapp_accounts')
        .select('account_index, label, phone_number, service_status, tenant_id')
        .is('tenant_id', null)
        .eq('is_enabled', true);
      accounts = shared || [];
    }

    const enriched = accounts.map((a) => {
      const inst = cluster.getInstance(a.account_index);
      return {
        account_index: a.account_index,
        label: a.label,
        phone_number: inst?.phoneNumber || a.phone_number,
        service_status: inst?.status || a.service_status,
        scope: a.tenant_id ? 'dedicated' : 'shared',
      };
    });

    const readyCount = enriched.filter((a) => a.service_status === 'READY').length;
    res.json({
      status: readyCount > 0 ? 'online' : 'offline',
      ready_lines: readyCount,
      lines: enriched,
    });
  });

  // Send single message
  router.post('/messages/send', requireTenant, async (req, res) => {
    const { to, message, mode = 'async', kind = 'manual', account_index = null, pdf_base64 = null, pdf_file_name = null, metadata = {} } = req.body || {};
    if (!to || !message) {
      return res.status(400).json({ error: 'to and message are required' });
    }

    const quotaErr = await enforceQuota(req.tenant, 1);
    if (quotaErr) return res.status(429).json({ error: quotaErr });

    if (mode === 'sync') {
      try {
        const result = await dualLane.sendDirectNow({
          tenantId: req.tenant.id,
          to,
          message,
          kind,
          accountIndex: account_index,
          pdfBase64: pdf_base64,
          pdfFileName: pdf_file_name,
          metadata,
        });
        await supabase.from('cvisual_messages_outbox').insert({
          tenant_id: req.tenant.id,
          to_phone: String(to).replace(/\D/g, ''),
          message,
          kind,
          assigned_account_index: result.accountIndex,
          sent_by_phone: result.sentByPhone,
          status: 'sent',
          sent_at: new Date().toISOString(),
          metadata,
        });
        return res.json({ status: 'sent', ...result });
      } catch (err) {
        return res.status(503).json({ error: err.message });
      }
    }

    const { data: inserted, error } = await supabase
      .from('cvisual_messages_outbox')
      .insert({
        tenant_id: req.tenant.id,
        to_phone: String(to).replace(/\D/g, ''),
        message,
        kind,
        assigned_account_index: account_index,
        pdf_base64,
        pdf_file_name,
        metadata,
        status: 'pending',
      })
      .select('id, status, created_at')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(202).json({ message: inserted });
  });

  // Send voice note via API
  router.post('/messages/send-voice', requireTenant, async (req, res) => {
    const { to, text, language = 'fr', account_index = null } = req.body || {};
    if (!to || !text) return res.status(400).json({ error: 'to and text are required' });

    const quotaErr = await enforceQuota(req.tenant, 1);
    if (quotaErr) return res.status(429).json({ error: quotaErr });

    try {
      const selection = await cluster.selectAccountForTenant(req.tenant.id, account_index ? Number(account_index) : null);
      if (!selection) return res.status(503).json({ error: 'No READY WhatsApp line available' });

      const tl = ['fr', 'en', 'es', 'ht'].includes(language) ? language : 'fr';
      const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${tl}&q=${encodeURIComponent(String(text).slice(0, 200))}`;
      const audioRes = await fetch(ttsUrl);
      if (!audioRes.ok) throw new Error('TTS audio generation failed');
      const audioBuf = Buffer.from(await audioRes.arrayBuffer());
      const jid = formatJid(to);
      const sent = await selection.instance.sock.sendMessage(jid, {
        audio: audioBuf,
        mimetype: 'audio/mpeg',
        ptt: false,
      });

      await supabase.from('cvisual_messages_outbox').insert({
        tenant_id: req.tenant.id,
        to_phone: String(to).replace(/\D/g, ''),
        message: `[VOICE] ${String(text).slice(0, 200)}`,
        kind: 'voice',
        assigned_account_index: selection.instance.accountIndex,
        sent_by_phone: selection.instance.phoneNumber,
        status: 'sent',
        sent_at: new Date().toISOString(),
      });

      res.json({
        status: 'sent',
        voice: true,
        messageId: sent?.key?.id || null,
        accountIndex: selection.instance.accountIndex,
        sentByPhone: selection.instance.phoneNumber,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Send bulk (up to 100)
  router.post('/messages/send-bulk', requireTenant, async (req, res) => {
    const { messages } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 100) {
      return res.status(400).json({ error: 'messages must be an array of 1 to 100 items' });
    }

    const quotaErr = await enforceQuota(req.tenant, messages.length);
    if (quotaErr) return res.status(429).json({ error: quotaErr });

    const rows = messages.map((m) => ({
      tenant_id: req.tenant.id,
      to_phone: String(m.to || '').replace(/\D/g, ''),
      message: m.message || '',
      kind: m.kind || 'campaign',
      assigned_account_index: m.account_index || null,
      metadata: m.metadata || {},
      status: 'pending',
    }));

    const { data, error } = await supabase.from('cvisual_messages_outbox').insert(rows).select('id, to_phone, status');
    if (error) return res.status(500).json({ error: error.message });
    res.status(202).json({ queued: data.length, messages: data });
  });

  router.get('/messages', requireTenant, async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_messages_outbox')
      .select('id, to_phone, kind, status, assigned_account_index, sent_by_phone, error_message, created_at, sent_at')
      .eq('tenant_id', req.tenant.id)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) return res.status(500).json({ error: error.message });
    res.json({ messages: data });
  });

  router.get('/messages/:id/status', requireTenant, async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_messages_outbox')
      .select('*')
      .eq('id', req.params.id)
      .eq('tenant_id', req.tenant.id)
      .single();
    if (error || !data) return res.status(404).json({ error: 'Message not found' });
    res.json({ message: data });
  });

  router.post('/messages/:id/cancel', requireTenant, async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_messages_outbox')
      .update({ status: 'cancelled' })
      .eq('id', req.params.id)
      .eq('tenant_id', req.tenant.id)
      .eq('status', 'pending')
      .select('id, status')
      .single();
    if (error || !data) return res.status(404).json({ error: 'Pending message not found' });
    res.json({ message: data });
  });

  router.post('/messages/:id/retry', requireTenant, async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_messages_outbox')
      .update({ status: 'pending', retry_count: 0, error_message: null })
      .eq('id', req.params.id)
      .eq('tenant_id', req.tenant.id)
      .in('status', ['failed', 'cancelled'])
      .select('id, status')
      .single();
    if (error || !data) return res.status(404).json({ error: 'Failed/cancelled message not found' });
    res.json({ message: data });
  });

  router.post('/numbers/check', requireTenant, async (req, res) => {
    const { phone } = req.body || {};
    if (!phone) return res.status(400).json({ error: 'phone is required' });
    const selection = await cluster.selectAccountForTenant(req.tenant.id);
    if (!selection) return res.status(503).json({ error: 'No READY WhatsApp line' });
    try {
      const jid = formatJid(phone);
      const [result] = await selection.instance.sock.onWhatsApp(jid);
      res.json({ exists: Boolean(result?.exists), jid: result?.jid || jid });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Dedicated lines for Pro/Enterprise
  router.get('/lines/dedicated', requireTenant, async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('*')
      .eq('tenant_id', req.tenant.id)
      .order('account_index', { ascending: true });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ lines: data });
  });

  router.post('/lines/dedicated', requireTenant, async (req, res) => {
    if (!['pro', 'enterprise'].includes(req.tenant.plan_tier)) {
      return res.status(403).json({ error: 'Pro or Enterprise plan required for dedicated lines' });
    }
    const maxLines = PLAN_CATALOG[req.tenant.plan_tier]?.dedicated_lines || 1;
    const { data: owned } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('id')
      .eq('tenant_id', req.tenant.id);
    if ((owned || []).length >= maxLines) {
      return res.status(403).json({ error: `Limite de lignes privées atteinte (${maxLines}) pour le plan ${req.tenant.plan_tier}` });
    }

    const { label } = req.body || {};
    const { data: existing } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('account_index')
      .order('account_index', { ascending: false })
      .limit(1);

    const nextIndex = existing && existing.length ? existing[0].account_index + 1 : 1;
    const { data: created, error } = await supabase
      .from('cvisual_whatsapp_accounts')
      .insert({
        account_index: nextIndex,
        label: label || `${req.tenant.name} #${nextIndex}`,
        tenant_id: req.tenant.id,
        service_status: 'DISCONNECTED',
        is_enabled: true,
      })
      .select('*')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    await cluster.ensureInstance(created, true);
    res.status(201).json({ line: created });
  });

  // Auto-reply config (AI Plan)
  router.get('/lines/auto-reply', requireTenant, requireAiPlan, (req, res) => {
    res.json({ auto_reply: req.tenant.auto_reply_config || {} });
  });

  router.put('/lines/auto-reply', requireTenant, requireAiPlan, async (req, res) => {
    const merged = {
      ...(req.tenant.auto_reply_config || {}),
      ...(req.body || {}),
    };
    // Prevent tenant from self-granting ai_allowed if explicitly disabled by admin
    merged.ai_allowed = req.tenant.auto_reply_config?.ai_allowed ?? true;

    const { data, error } = await supabase
      .from('cvisual_tenants')
      .update({ auto_reply_config: merged, updated_at: new Date().toISOString() })
      .eq('id', req.tenant.id)
      .select('auto_reply_config')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ auto_reply: data.auto_reply_config });
  });

  // Knowledge base for AI (AI Plan)
  router.get('/knowledge-base', requireTenant, requireAiPlan, async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_knowledge_base')
      .select('*')
      .eq('tenant_id', req.tenant.id)
      .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ items: data });
  });

  router.post('/knowledge-base', requireTenant, requireAiPlan, async (req, res) => {
    const { category = 'product', title, content, price = null } = req.body || {};
    if (!title || !content) return res.status(400).json({ error: 'title and content are required' });
    const { data, error } = await supabase
      .from('cvisual_knowledge_base')
      .insert({ tenant_id: req.tenant.id, category, title, content, price })
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ item: data });
  });

  router.delete('/knowledge-base/:id', requireTenant, requireAiPlan, async (req, res) => {
    await supabase.from('cvisual_knowledge_base').delete().eq('id', req.params.id).eq('tenant_id', req.tenant.id);
    res.json({ deleted: true });
  });

  // Client-facing AI Training Endpoints (usable directly from the business's own website!)
  router.post('/ai/train-chat', requireTenant, requireAiPlan, async (req, res) => {
    const { instruction } = req.body || {};
    if (!instruction) return res.status(400).json({ error: 'instruction is required' });
    try {
      const result = await autoReplyEngine.trainFromChat(req.tenant.id, instruction);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/ai/train-url', requireTenant, requireAiPlan, async (req, res) => {
    const { url, note = '' } = req.body || {};
    if (!url) return res.status(400).json({ error: 'url is required' });
    try {
      const result = await autoReplyEngine.trainFromUrl(req.tenant.id, url, note);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/ai/train-image', requireTenant, requireAiPlan, async (req, res) => {
    const { image_base64, mime_type = 'image/jpeg', note = '' } = req.body || {};
    if (!image_base64) return res.status(400).json({ error: 'image_base64 is required' });
    try {
      const result = await autoReplyEngine.trainFromImage(req.tenant.id, {
        imageBase64: image_base64,
        mimeType: mime_type,
        note,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/ai/test', requireTenant, requireAiPlan, async (req, res) => {
    const { message, image_base64 = null, mime_type = 'image/jpeg' } = req.body || {};
    if (!message && !image_base64) return res.status(400).json({ error: 'message or image_base64 is required' });
    try {
      const imagePart = image_base64
        ? { mimeType: mime_type, base64: String(image_base64).replace(/^data:[^;]+;base64,/, '') }
        : null;
      const reply = await autoReplyEngine.testReply(
        req.tenant.id,
        message || 'Identifie ce produit et donne son prix.',
        imagePart
      );
      res.json({ ok: true, reply });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Account control (protected by ownership)
  async function requireOwnedAccount(req, res, next) {
    const idx = Number(req.params.index);
    const { data: acc } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('*')
      .eq('account_index', idx)
      .single();
    if (!acc || acc.tenant_id !== req.tenant.id) {
      return res.status(403).json({ error: 'You do not own this WhatsApp line' });
    }
    req.accountRow = acc;
    next();
  }

  router.get('/accounts/:index/qr', requireTenant, requireOwnedAccount, (req, res) => {
    const inst = cluster.getInstance(req.accountRow.account_index);
    res.json({
      account_index: req.accountRow.account_index,
      service_status: inst?.status || req.accountRow.service_status,
      qr_code_data_url: inst?.qrDataUrl || req.accountRow.qr_code_data_url,
      phone_number: inst?.phoneNumber || req.accountRow.phone_number,
    });
  });

  router.post('/accounts/:index/start', requireTenant, requireOwnedAccount, async (req, res) => {
    const inst = await cluster.ensureInstance(req.accountRow, true);
    res.json({ started: true, status: inst.status });
  });

  router.post('/accounts/:index/reset', requireTenant, requireOwnedAccount, async (req, res) => {
    const inst = await cluster.ensureInstance(req.accountRow, false);
    await inst.reset();
    res.json({ reset: true, status: inst.status });
  });

  router.get('/accounts/:index/logs', requireTenant, requireOwnedAccount, (req, res) => {
    const inst = cluster.getInstance(req.accountRow.account_index);
    res.json({ logs: inst?.logs || [] });
  });

  // Webhooks
  router.get('/webhooks', requireTenant, async (req, res) => {
    const { data } = await supabase.from('cvisual_webhooks').select('*').eq('tenant_id', req.tenant.id);
    res.json({ webhooks: data || [] });
  });

  router.post('/webhooks/register', requireTenant, async (req, res) => {
    const { url, events = ['message.sent', 'message.failed'] } = req.body || {};
    if (!url) return res.status(400).json({ error: 'url is required' });
    const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    const { data, error } = await supabase
      .from('cvisual_webhooks')
      .insert({ tenant_id: req.tenant.id, url, events, secret })
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ webhook: data });
  });

  router.delete('/webhooks/:id', requireTenant, async (req, res) => {
    await supabase.from('cvisual_webhooks').delete().eq('id', req.params.id).eq('tenant_id', req.tenant.id);
    res.json({ deleted: true });
  });

  router.post('/webhooks/:id/test', requireTenant, async (req, res) => {
    const { data: wh } = await supabase
      .from('cvisual_webhooks')
      .select('*')
      .eq('id', req.params.id)
      .eq('tenant_id', req.tenant.id)
      .single();
    if (!wh) return res.status(404).json({ error: 'Webhook not found' });
    try {
      const r = await fetch(wh.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'webhook.test', timestamp: new Date().toISOString(), tenant_id: req.tenant.id }),
      });
      res.json({ delivered: r.ok, status: r.status });
    } catch (err) {
      res.status(502).json({ delivered: false, error: err.message });
    }
  });

  // Plop Plop Payments for Tenant Plan Upgrade
  router.post('/payments/create', requireTenant, async (req, res) => {
    const { plan_tier, payment_method = 'moncash', phone_number = null } = req.body || {};
    try {
      const result = await createMerchantPayment({
        tenantId: req.tenant.id,
        planTier: plan_tier,
        paymentMethod: payment_method,
        phoneNumber: phone_number,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/verify', requireTenant, async (req, res) => {
    const { reference_id, transaction_id } = req.body || {};
    try {
      const result = await verifyMerchantPayment({ referenceId: reference_id, transactionId: transaction_id });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createV1Router };
