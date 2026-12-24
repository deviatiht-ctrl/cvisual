'use strict';

const crypto = require('crypto');
const { supabase } = require('./supabase_client');

const PLOPPLOP_BASE_URL = (process.env.PLOPPLOP_BASE_URL || 'https://plopplop.solutionip.app').replace(/\/$/, '');
const PLOPPLOP_CLIENT_ID = process.env.PLOPPLOP_CLIENT_ID || 'pp_9218a550e2595087467b7c517e6f';
const PLOPPLOP_CLIENT_SECRET =
  process.env.PLOPPLOP_CLIENT_SECRET || '4a115ece86bf744736febe16feaaba9f1ba46151eeec9af69e0fbb8a3da152e7';

const PLAN_CATALOG = {
  starter: {
    name: 'Starter',
    price_htg: 1500,
    daily_quota: 50,
    monthly_quota: 1500,
    dedicated_lines: 0,
    ai_enabled: false,
    description: 'Ligne partagée CVISUAL, 50 msg/jour, idéal pour démarrer.',
  },
  pro: {
    name: 'Pro',
    price_htg: 4500,
    daily_quota: 500,
    monthly_quota: 15000,
    dedicated_lines: 1,
    ai_enabled: true,
    description: '1 Ligne privée dédiée + Agent IA Auto-Reply + Base de connaissances.',
  },
  enterprise: {
    name: 'Enterprise',
    price_htg: 12000,
    daily_quota: 5000,
    monthly_quota: 150000,
    dedicated_lines: 5,
    ai_enabled: true,
    description: 'Multi-lignes privées, Agent IA avancé, Webhooks & Support prioritaire.',
  },
};

async function createMerchantPayment({ tenantId, planTier, paymentMethod = 'moncash', phoneNumber = null }) {
  const plan = PLAN_CATALOG[planTier];
  if (!plan) throw new Error(`Invalid plan_tier: ${planTier}`);

  const referenceId = `CV-${planTier.toUpperCase()}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const payload = {
    client_id: PLOPPLOP_CLIENT_ID,
    refference_id: referenceId,
    montant: plan.price_htg,
    payment_method: paymentMethod,
  };

  if ((paymentMethod === 'moncash_ussd' || paymentMethod === 'natcash_ussd') && phoneNumber) {
    payload.phone_number = String(phoneNumber).replace(/\D/g, '');
  }

  const res = await fetch(`${PLOPPLOP_BASE_URL}/api/paiement-marchand`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!res.ok || !data.status) {
    throw new Error(data.message || `Plop Plop error (${res.status})`);
  }

  await supabase.from('cvisual_payment_transactions').insert({
    tenant_id: tenantId || null,
    plan_tier: planTier,
    reference_id: referenceId,
    transaction_id: data.transaction_id || null,
    amount_htg: plan.price_htg,
    payment_method: paymentMethod,
    phone_number: payload.phone_number || null,
    status: 'pending',
    payment_url: data.url || null,
    raw_response: data,
  });

  return {
    reference_id: referenceId,
    transaction_id: data.transaction_id,
    url: data.url || null,
    amount_htg: plan.price_htg,
    payment_method: paymentMethod,
  };
}

async function activateTenantPlan(txRow) {
  if (!txRow?.tenant_id || !PLAN_CATALOG[txRow.plan_tier]) return;
  const plan = PLAN_CATALOG[txRow.plan_tier];
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  await supabase
    .from('cvisual_tenants')
    .update({
      plan_tier: txRow.plan_tier,
      daily_quota: plan.daily_quota,
      monthly_quota: plan.monthly_quota,
      is_active: true,
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    })
    .eq('id', txRow.tenant_id);
}

async function verifyMerchantPayment({ referenceId, transactionId }) {
  const body = { client_id: PLOPPLOP_CLIENT_ID };
  if (referenceId) body.refference_id = referenceId;
  if (transactionId) body.transaction_id = transactionId;

  const res = await fetch(`${PLOPPLOP_BASE_URL}/api/paiement-verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();

  const isPaid = data?.trans_status === 'ok';
  const ref = data?.refference_id || referenceId;

  if (ref) {
    const { data: txRow } = await supabase
      .from('cvisual_payment_transactions')
      .update({
        status: isPaid ? 'ok' : 'pending',
        raw_response: data,
        updated_at: new Date().toISOString(),
      })
      .eq('reference_id', ref)
      .select('*')
      .single();

    if (isPaid && txRow) {
      await activateTenantPlan(txRow);
    }
  }

  return { paid: isPaid, data };
}

function verifyWebhookSignature(rawBody, receivedSignature) {
  if (!receivedSignature) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', PLOPPLOP_CLIENT_SECRET).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(receivedSignature));
  } catch {
    return false;
  }
}

module.exports = {
  PLAN_CATALOG,
  createMerchantPayment,
  verifyMerchantPayment,
  verifyWebhookSignature,
  activateTenantPlan,
};
