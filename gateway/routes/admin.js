'use strict';

const express = require('express');
const crypto = require('crypto');
const { supabase } = require('../supabase_client');
const { tenantHasAi } = require('../auto_reply_engine');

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

  // Overview with enriched usage, tenant names & plan capabilities
  router.get('/overview', async (req, res) => {
    const now = new Date();
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

    const [
      { data: lines },
      { data: tenants },
      { data: outbox },
      { data: requests },
      { data: monthMsgs },
      { data: kbRows },
    ] = await Promise.all([
      supabase.from('cvisual_whatsapp_accounts').select('*').order('account_index', { ascending: true }),
      supabase.from('cvisual_tenants').select('*').order('created_at', { ascending: false }),
      supabase
        .from('cvisual_messages_outbox')
        .select('id, tenant_id, to_phone, kind, status, assigned_account_index, sent_by_phone, error_message, created_at, sent_at')
        .order('created_at', { ascending: false })
        .limit(60),
      supabase.from('cvisual_plan_requests').select('*').order('created_at', { ascending: false }).limit(30),
      supabase
        .from('cvisual_messages_outbox')
        .select('tenant_id, status, created_at')
        .gte('created_at', startOfMonth)
        .in('status', ['sent', 'pending', 'processing']),
      supabase.from('cvisual_knowledge_base').select('tenant_id').eq('is_active', true),
    ]);

    const tenantMap = new Map((tenants || []).map((t) => [t.id, t]));
    const usageToday = new Map();
    const usageMonth = new Map();
    for (const m of monthMsgs || []) {
      if (!m.tenant_id) continue;
      usageMonth.set(m.tenant_id, (usageMonth.get(m.tenant_id) || 0) + 1);
      if (m.created_at >= startOfDay) {
        usageToday.set(m.tenant_id, (usageToday.get(m.tenant_id) || 0) + 1);
      }
    }

    const kbCount = new Map();
    for (const k of kbRows || []) {
      kbCount.set(k.tenant_id, (kbCount.get(k.tenant_id) || 0) + 1);
    }

    const linesByTenant = new Map();
    const enrichedLines = (lines || []).map((l) => {
      const inst = cluster.getInstance(l.account_index);
      const t = l.tenant_id ? tenantMap.get(l.tenant_id) : null;
      if (l.tenant_id) {
        linesByTenant.set(l.tenant_id, (linesByTenant.get(l.tenant_id) || 0) + 1);
      }
      return {
        ...l,
        service_status: inst?.status || l.service_status,
        qr_code_data_url: inst?.qrDataUrl || l.qr_code_data_url,
        phone_number: inst?.phoneNumber || l.phone_number,
        tenant_name: t ? t.name : null,
        tenant_plan: t ? t.plan_tier : null,
      };
    });

    const enrichedTenants = (tenants || []).map((t) => ({
      ...t,
      sent_today: usageToday.get(t.id) || 0,
      sent_this_month: usageMonth.get(t.id) || 0,
      kb_count: kbCount.get(t.id) || 0,
      dedicated_lines_count: linesByTenant.get(t.id) || 0,
      ai_allowed: tenantHasAi(t),
    }));

    const enrichedOutbox = (outbox || []).map((m) => ({
      ...m,
      tenant_name: m.tenant_id ? tenantMap.get(m.tenant_id)?.name || null : null,
    }));

    res.json({
      lines: enrichedLines,
      tenants: enrichedTenants,
      outbox: enrichedOutbox,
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
    const patch = { updated_at: new Date().toISOString() };
    if (label !== undefined) patch.label = label;
    if (tenant_id !== undefined) patch.tenant_id = tenant_id || null;
    if (daily_reminder_limit !== undefined) patch.daily_reminder_limit = Number(daily_reminder_limit);
    if (is_enabled !== undefined) patch.is_enabled = Boolean(is_enabled);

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

  router.delete('/lines/:index', async (req, res) => {
    const idx = Number(req.params.index);
    await cluster.removeInstance(idx);
    const { error } = await supabase.from('cvisual_whatsapp_accounts').delete().eq('account_index', idx);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ deleted: true, account_index: idx });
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

  // Tenants & API Keys
  router.post('/tenants', async (req, res) => {
    const {
      name,
      email,
      plan_tier = 'starter',
      daily_quota = 50,
      monthly_quota = 1500,
      expires_at = null,
      ai_allowed = null,
    } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name is required' });
    const apiKey = `cv_live_${crypto.randomBytes(20).toString('hex')}`;
    const allowAi = ai_allowed !== null ? Boolean(ai_allowed) : plan_tier === 'pro' || plan_tier === 'enterprise';
    const auto_reply_config = {
      business_name: name,
      ai_allowed: allowAi,
      enabled: false,
      use_ai: allowAi,
      voice_reply: false,
      tone: 'chaleureux',
      language: 'français / créole haïtien',
    };

    const { data, error } = await supabase
      .from('cvisual_tenants')
      .insert({
        name,
        email,
        api_key: apiKey,
        plan_tier,
        daily_quota,
        monthly_quota,
        expires_at,
        auto_reply_config,
        is_active: true,
      })
      .select('*')
      .single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ tenant: data });
  });

  router.patch('/tenants/:id', async (req, res) => {
    const body = { ...(req.body || {}) };
    const mergeAutoReply = body.merge_auto_reply !== false;
    delete body.merge_auto_reply;

    if (body.auto_reply_config && mergeAutoReply) {
      const { data: existing } = await supabase
        .from('cvisual_tenants')
        .select('auto_reply_config')
        .eq('id', req.params.id)
        .single();
      body.auto_reply_config = {
        ...(existing?.auto_reply_config || {}),
        ...body.auto_reply_config,
      };
    }

    const patch = { ...body, updated_at: new Date().toISOString() };
    const { data, error } = await supabase
      .from('cvisual_tenants')
      .update(patch)
      .eq('id', req.params.id)
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ tenant: data });
  });

  router.post('/tenants/:id/rotate-key', async (req, res) => {
    const newKey = `cv_live_${crypto.randomBytes(20).toString('hex')}`;
    const { data, error } = await supabase
      .from('cvisual_tenants')
      .update({ api_key: newKey, updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ tenant: data, api_key: newKey });
  });

  router.delete('/tenants/:id', async (req, res) => {
    const { error } = await supabase.from('cvisual_tenants').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ deleted: true });
  });

  // Knowledge base management for any tenant
  router.get('/tenants/:id/knowledge-base', async (req, res) => {
    const { data } = await supabase
      .from('cvisual_knowledge_base')
      .select('*')
      .eq('tenant_id', req.params.id)
      .order('created_at', { ascending: false });
    res.json({ items: data || [] });
  });

  router.post('/tenants/:id/knowledge-base', async (req, res) => {
    const { category = 'product', title, content, price = null } = req.body || {};
    if (!title || !content) return res.status(400).json({ error: 'title and content are required' });
    const { data, error } = await supabase
      .from('cvisual_knowledge_base')
      .insert({ tenant_id: req.params.id, category, title, content, price })
      .select('*')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ item: data });
  });

  router.delete('/tenants/:id/knowledge-base/:itemId', async (req, res) => {
    const { error } = await supabase
      .from('cvisual_knowledge_base')
      .delete()
      .eq('id', req.params.itemId)
      .eq('tenant_id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ deleted: true });
  });

  // Upload Knowledge Base file (TXT, MD, CSV, JSON) for a tenant
  router.post('/tenants/:id/knowledge-base/upload', async (req, res) => {
    const { filename = 'document.txt', content = '' } = req.body || {};
    if (!content) return res.status(400).json({ error: 'File content is required' });

    const items = [];
    if (filename.toLowerCase().endsWith('.json')) {
      try {
        const parsed = JSON.parse(content);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const obj of arr) {
          items.push({
            tenant_id: req.params.id,
            category: obj.category || 'product',
            title: obj.title || obj.name || filename,
            price: obj.price ? String(obj.price) : null,
            content: obj.content || obj.description || JSON.stringify(obj),
          });
        }
      } catch (e) {
        return res.status(400).json({ error: 'Invalid JSON file' });
      }
    } else {
      const chunks = content.split(/\n\s*\n/).map((c) => c.trim()).filter(Boolean);
      for (let i = 0; i < chunks.length; i++) {
        items.push({
          tenant_id: req.params.id,
          category: 'document',
          title: `${filename} (Part ${i + 1})`,
          price: null,
          content: chunks[i].slice(0, 4000),
        });
      }
    }

    if (!items.length) return res.status(400).json({ error: 'No valid entries found in file' });
    const { data, error } = await supabase.from('cvisual_knowledge_base').insert(items).select('*');
    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json({ ok: true, added: data.length, items: data });
  });

  // Chat-based AI Training
  router.post('/tenants/:id/ai-train-chat', async (req, res) => {
    const { instruction } = req.body || {};
    if (!instruction) return res.status(400).json({ error: 'instruction is required' });
    try {
      const result = await autoReplyEngine.trainFromChat(req.params.id, instruction);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // URL / Link AI Training
  router.post('/tenants/:id/ai-train-url', async (req, res) => {
    const { url, note = '' } = req.body || {};
    if (!url) return res.status(400).json({ error: 'url is required' });
    try {
      const result = await autoReplyEngine.trainFromUrl(req.params.id, url, note);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Image / Photo (Menu, Price List, Product) AI Vision Training
  router.post('/tenants/:id/ai-train-image', async (req, res) => {
    const { image_base64, mime_type = 'image/jpeg', note = '' } = req.body || {};
    if (!image_base64) return res.status(400).json({ error: 'image_base64 is required' });
    try {
      const result = await autoReplyEngine.trainFromImage(req.params.id, {
        imageBase64: image_base64,
        mimeType: mime_type,
        note,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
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

  // Test Send WhatsApp Message (text or voice note)
  router.post('/test-send', async (req, res) => {
    const { tenant_id = null, to, message, account_index = null, voice = false } = req.body || {};
    if (!to || !message) return res.status(400).json({ error: 'to and message are required' });
    try {
      if (voice) {
        const selection = await cluster.selectAccountForTenant(tenant_id || null, account_index ? Number(account_index) : null);
        if (!selection) throw new Error('No READY WhatsApp line available for this tenant');
        const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=fr&q=${encodeURIComponent(message.slice(0, 200))}`;
        const audioRes = await fetch(ttsUrl);
        if (!audioRes.ok) throw new Error('TTS generation failed');
        const audioBuf = Buffer.from(await audioRes.arrayBuffer());
        const jid = `${String(to).replace(/\D/g, '')}@s.whatsapp.net`;
        const sent = await selection.instance.sock.sendMessage(jid, { audio: audioBuf, mimetype: 'audio/mpeg', ptt: false });
        return res.json({ ok: true, voice: true, messageId: sent?.key?.id, accountIndex: selection.instance.accountIndex, sentByPhone: selection.instance.phoneNumber });
      }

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

  // Test AI Auto-Reply (Gemini + Knowledge Base + optional product image)
  router.post('/test-ai', async (req, res) => {
    const { tenant_id, message, image_base64 = null, mime_type = 'image/jpeg' } = req.body || {};
    if (!tenant_id || (!message && !image_base64)) {
      return res.status(400).json({ error: 'tenant_id and message (or image) are required' });
    }
    try {
      const imagePart = image_base64
        ? { mimeType: mime_type, base64: String(image_base64).replace(/^data:[^;]+;base64,/, '') }
        : null;
      const reply = await autoReplyEngine.testReply(
        tenant_id,
        message || 'Identifie ce produit et donne son prix selon notre base de connaissances.',
        imagePart
      );
      res.json({ ok: true, reply });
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
