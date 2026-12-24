'use strict';

const express = require('express');
const crypto = require('crypto');
const { supabase } = require('../supabase_client');

function createAdminRouter({ cluster, dualLane, autoReplyEngine }) {
  const router = express.Router();

  function requireAdmin(req, res, next) {
    const secret = process.env.ADMIN_SECRET || 'cvisual_super_admin_secret_change_me';
    const provided = req.headers['x-admin-secret'] || (req.headers.authorization || '').replace('Bearer ', '');
    if (!provided || provided !== secret) {
      return res.status(401).json({ error: 'Unauthorized: invalid X-Admin-Secret' });
    }
    next();
  }

  router.use(requireAdmin);

  // Overview
  router.get('/overview', async (req, res) => {
    const [{ data: lines }, { data: tenants }, { data: outbox }, { data: requests }] = await Promise.all([
      supabase.from('cvisual_whatsapp_accounts').select('*').order('account_index', { ascending: true }),
      supabase.from('cvisual_tenants').select('*').order('created_at', { ascending: false }),
      supabase.from('cvisual_messages_outbox').select('id, to_phone, kind, status, assigned_account_index, sent_by_phone, error_message, created_at, sent_at').order('created_at', { ascending: false }).limit(50),
      supabase.from('cvisual_plan_requests').select('*').order('created_at', { ascending: false }).limit(30),
    ]);

    const enrichedLines = (lines || []).map((l) => {
      const inst = cluster.getInstance(l.account_index);
      return {
        ...l,
        service_status: inst?.status || l.service_status,
        qr_code_data_url: inst?.qrDataUrl || l.qr_code_data_url,
        phone_number: inst?.phoneNumber || l.phone_number,
      };
    });

    res.json({
      lines: enrichedLines,
      tenants: tenants || [],
      outbox: outbox || [],
      plan_requests: requests || [],
    });
  });

  // Lines CRUD & Actions
  router.post('/lines', async (req, res) => {
    const { account_index, label, tenant_id = null, daily_reminder_limit = 45 } = req.body || {};
    const { data: existing } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('account_index')
      .order('account_index', { ascending: false })
      .limit(1);

    const idx = account_index || (existing?.length ? existing[0].account_index + 1 : 1);
    const { data, error } = await supabase
      .from('cvisual_whatsapp_accounts')
      .insert({
        account_index: idx,
        label: label || `Ligne #${idx}`,
        tenant_id: tenant_id || null,
        daily_reminder_limit,
        service_status: 'DISCONNECTED',
        is_enabled: true,
      })
      .select('*')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    await cluster.ensureInstance(data, true);
    res.status(201).json({ line: data });
  });

  router.patch('/lines/:index', async (req, res) => {
    const idx = Number(req.params.index);
    const { label, tenant_id, daily_reminder_limit, is_enabled } = req.body || {};
    const patch = {};
    if (label !== undefined) patch.label = label;
    if (tenant_id !== undefined) patch.tenant_id = tenant_id || null;
    if (daily_reminder_limit !== undefined) patch.daily_reminder_limit = daily_reminder_limit;
    if (is_enabled !== undefined) patch.is_enabled = is_enabled;

    const { data, error } = await supabase
      .from('cvisual_whatsapp_accounts')
      .update(patch)
      .eq('account_index', idx)
      .select('*')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    await cluster.ensureInstance(data, false);
    res.json({ line: data });
  });

  router.post('/lines/:index/start', async (req, res) => {
    const { data } = await supabase.from('cvisual_whatsapp_accounts').select('*').eq('account_index', Number(req.params.index)).single();
    if (!data) return res.status(404).json({ error: 'Line not found' });
    const inst = await cluster.ensureInstance(data, true);
    res.json({ started: true, status: inst.status });
  });

  router.post('/lines/:index/reset', async (req, res) => {
    const { data } = await supabase.from('cvisual_whatsapp_accounts').select('*').eq('account_index', Number(req.params.index)).single();
    if (!data) return res.status(404).json({ error: 'Line not found' });
    const inst = await cluster.ensureInstance(data, false);
    await inst.reset();
    res.json({ reset: true, status: inst.status });
  });

  // Tenants & API Keys (SecurGYM, DALIGHT, etc.)
  router.post('/tenants', async (req, res) => {
    const { name, email, plan_tier = 'starter', daily_quota = 50, monthly_quota = 1500, expires_at = null } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name is required' });
    const apiKey = `cv_live_${crypto.randomBytes(20).toString('hex')}`;

    const { data, error } = await supabase
      .from('cvisual_tenants')
      .insert({ name, email, api_key: apiKey, plan_tier, daily_quota, monthly_quota, expires_at, is_active: true })
      .select('*')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ tenant: data });
  });

  router.patch('/tenants/:id', async (req, res) => {
    const patch = { ...req.body, updated_at: new Date().toISOString() };
    const { data, error } = await supabase
      .from('cvisual_tenants')
      .update(patch)
      .eq('id', req.params.id)
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ tenant: data });
  });

  // Knowledge base management for any tenant
  router.get('/tenants/:id/knowledge-base', async (req, res) => {
    const { data } = await supabase.from('cvisual_knowledge_base').select('*').eq('tenant_id', req.params.id);
    res.json({ items: data || [] });
  });

  router.post('/tenants/:id/knowledge-base', async (req, res) => {
    const { category = 'product', title, content, price = null } = req.body || {};
    const { data, error } = await supabase
      .from('cvisual_knowledge_base')
      .insert({ tenant_id: req.params.id, category, title, content, price })
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ item: data });
  });

  // Global Anti-Ban settings
  router.get('/settings/anti-ban', async (req, res) => {
    const { data } = await supabase.from('cvisual_gateway_settings').select('value').eq('key', 'anti_ban').single();
    res.json({ settings: data?.value || {} });
  });

  router.put('/settings/anti-ban', async (req, res) => {
    const { data, error } = await supabase
      .from('cvisual_gateway_settings')
      .upsert({ key: 'anti_ban', value: req.body || {}, updated_at: new Date().toISOString() })
      .select('value')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ settings: data.value });
  });

  // Test Send WhatsApp Message
  router.post('/test-send', async (req, res) => {
    const { tenant_id = null, to, message, account_index = null } = req.body || {};
    if (!to || !message) return res.status(400).json({ error: 'to and message are required' });
    try {
      const result = await dualLane.sendDirectNow({
        tenantId: tenant_id || null,
        to,
        message,
        kind: 'test',
        accountIndex: account_index ? Number(account_index) : null,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Test AI Auto-Reply (Gemini + Knowledge Base)
  router.post('/test-ai', async (req, res) => {
    const { tenant_id, message } = req.body || {};
    if (!tenant_id || !message) return res.status(400).json({ error: 'tenant_id and message are required' });
    try {
      const cfg = await autoReplyEngine.getTenantConfig(tenant_id, 0);
      if (!cfg) return res.status(404).json({ error: 'Tenant not found' });
      const kbContext = cfg.knowledgeBase.length
        ? '\n\nBase de connaissances:\n' +
          cfg.knowledgeBase.map((i) => `- [${i.category}] ${i.title}${i.price ? ` (${i.price})` : ''}: ${i.content}`).join('\n')
        : '';
      const sysPrompt = (cfg.system_prompt || `Tu es l'assistant officiel de ${cfg.business_name || cfg.tenantName}.`) + kbContext;
      const reply = await autoReplyEngine.callGemini(cfg.gemini_api_key, sysPrompt, message);
      res.json({ ok: true, reply: reply || '(Aucune réponse Gemini — vérifiez GEMINI_API_KEY)' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Retry failed/stuck outbox messages with duplicate detection
  router.post('/outbox/retry-failed', async (req, res) => {
    const { tenant_id = null } = req.body || {};
    let q = supabase.from('cvisual_messages_outbox').select('*').in('status', ['failed', 'processing']).limit(200);
    if (tenant_id) q = q.eq('tenant_id', tenant_id);
    const { data: candidates, error } = await q;
    if (error) return res.status(500).json({ error: error.message });

    let retried = 0;
    let duplicatesSkipped = 0;

    for (const msg of candidates || []) {
      const { data: alreadySent } = await supabase
        .from('cvisual_messages_outbox')
        .select('id')
        .eq('to_phone', msg.to_phone)
        .eq('message', msg.message)
        .eq('status', 'sent')
        .limit(1);

      if (alreadySent && alreadySent.length > 0) {
        await supabase.from('cvisual_messages_outbox').update({ status: 'cancelled', error_message: 'Doublon détecté' }).eq('id', msg.id);
        duplicatesSkipped++;
      } else {
        await supabase.from('cvisual_messages_outbox').update({ status: 'pending', retry_count: 0, error_message: null }).eq('id', msg.id);
        retried++;
      }
    }

    res.json({ ok: true, retried, duplicates_skipped: duplicatesSkipped });
  });

  return router;
}

module.exports = { createAdminRouter };
