'use strict';

if (typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(); } catch (_) {}
}

const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

const { ClusterManager } = require('./gateway/cluster_manager');
const { DualLaneEngine } = require('./gateway/dual_lane');
const { AutoReplyEngine } = require('./gateway/auto_reply_engine');
const { createV1Router } = require('./gateway/routes/v1');
const { createAdminRouter } = require('./gateway/routes/admin');
const { supabase } = require('./gateway/supabase_client');
const { startKeepAlive } = require('./gateway/keep_alive');

const PORT = Number(process.env.PORT || 3000);
const app = express();

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '25mb' }));

// Initialize Gateway Core
const autoReplyEngine = new AutoReplyEngine();
const cluster = new ClusterManager({ autoReplyEngine });

async function dispatchTenantWebhook(tenantId, event, payload) {
  if (!tenantId) return;
  try {
    const { data: hooks } = await supabase
      .from('cvisual_webhooks')
      .select('url, events, secret')
      .eq('tenant_id', tenantId)
      .eq('is_active', true);

    for (const hook of hooks || []) {
      if (Array.isArray(hook.events) && !hook.events.includes(event)) continue;
      fetch(hook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, timestamp: new Date().toISOString(), data: payload }),
      }).catch(() => {});
    }
  } catch (_) {}
}

const dualLane = new DualLaneEngine(cluster, { onWebhook: dispatchTenantWebhook });

// Health & Discovery
app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'cvisual-whatsapp-gateway', uptime: process.uptime() });
});

app.get('/llms.txt', (req, res) => {
  res.type('text/plain').send(
    `# CVISUAL WhatsApp Gateway SaaS\nAPI Base: /api/v1\nAuth: Authorization: Bearer cv_live_...\nDocs: /api/v1/docs\n`
  );
});

app.get('/openapi.json', (req, res) => {
  res.json({
    openapi: '3.0.3',
    info: { title: 'CVISUAL WhatsApp Gateway API', version: '1.0.0' },
    servers: [{ url: '/api/v1' }],
  });
});

// API Routes
app.use('/api/v1', createV1Router({ cluster, dualLane, autoReplyEngine }));
app.use('/api/admin', createAdminRouter({ cluster, dualLane, autoReplyEngine }));

// Clean URL routes for Admin & Client Portal
app.get('/admin/whatsapp', (req, res) => {
  res.sendFile(path.join(__dirname, 'pages', 'admin', 'whatsapp.html'));
});

app.get('/dashboard/whatsapp', (req, res) => {
  res.sendFile(path.join(__dirname, 'pages', 'dashboard', 'whatsapp.html'));
});

// Static CVISUAL Website
app.use(express.static(__dirname));

const server = app.listen(PORT, async () => {
  console.log(`[CVISUAL] Server listening on port ${PORT}`);
  await cluster.init();
  dualLane.start();
  startKeepAlive(cluster);
});

async function shutdown(signal) {
  console.log(`[CVISUAL] Received ${signal}, backing up sessions & shutting down...`);
  dualLane.stop();
  await cluster.shutdownAll();
  server.close(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
