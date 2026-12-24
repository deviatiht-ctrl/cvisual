-- ============================================================================
-- CVISUAL WhatsApp Gateway SaaS - Schema & Extensions
-- Supabase Project: https://oykuhhogcdbmoybskexd.supabase.co
-- ============================================================================

-- 1. Tenants (Clients / Entreprises avec Clé API cv_live_...)
CREATE TABLE IF NOT EXISTS public.cvisual_tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    email TEXT,
    api_key TEXT UNIQUE NOT NULL,
    plan_tier TEXT NOT NULL DEFAULT 'starter' CHECK (plan_tier IN ('starter', 'pro', 'enterprise')),
    daily_quota INTEGER NOT NULL DEFAULT 50,
    monthly_quota INTEGER NOT NULL DEFAULT 1500,
    is_active BOOLEAN NOT NULL DEFAULT true,
    expires_at TIMESTAMPTZ,
    auto_reply_config JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.cvisual_tenants ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE public.cvisual_tenants ADD COLUMN IF NOT EXISTS auto_reply_config JSONB DEFAULT '{}'::jsonb;

-- 2. WhatsApp Accounts (Lignes WhatsApp 1..20)
CREATE TABLE IF NOT EXISTS public.cvisual_whatsapp_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_index INTEGER UNIQUE NOT NULL,
    label TEXT NOT NULL DEFAULT 'Ligne WhatsApp',
    phone_number TEXT,
    service_status TEXT NOT NULL DEFAULT 'DISCONNECTED',
    qr_code_data_url TEXT,
    tenant_id UUID REFERENCES public.cvisual_tenants(id) ON DELETE SET NULL,
    daily_reminder_limit INTEGER NOT NULL DEFAULT 45,
    sent_reminders_today INTEGER NOT NULL DEFAULT 0,
    sent_transactional_today INTEGER NOT NULL DEFAULT 0,
    consecutive_reminders_count INTEGER NOT NULL DEFAULT 0,
    restricted_until TIMESTAMPTZ,
    is_enabled BOOLEAN NOT NULL DEFAULT true,
    last_sent_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Messages Outbox
CREATE TABLE IF NOT EXISTS public.cvisual_messages_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID REFERENCES public.cvisual_tenants(id) ON DELETE CASCADE,
    to_phone TEXT NOT NULL,
    message TEXT NOT NULL,
    pdf_base64 TEXT,
    pdf_file_name TEXT,
    kind TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
    assigned_account_index INTEGER,
    sent_by_phone TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ
);

ALTER TABLE public.cvisual_messages_outbox ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

-- 4. Webhooks par Tenant
CREATE TABLE IF NOT EXISTS public.cvisual_webhooks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.cvisual_tenants(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    events TEXT[] NOT NULL DEFAULT ARRAY['message.sent', 'message.failed'],
    secret TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Demandes de Plan & Inscriptions
CREATE TABLE IF NOT EXISTS public.cvisual_plan_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID REFERENCES public.cvisual_tenants(id) ON DELETE CASCADE,
    company_name TEXT,
    email TEXT,
    phone TEXT,
    requested_plan TEXT NOT NULL CHECK (requested_plan IN ('starter', 'pro', 'enterprise')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'paid')),
    payment_reference TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.cvisual_plan_requests ADD COLUMN IF NOT EXISTS company_name TEXT;
ALTER TABLE public.cvisual_plan_requests ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE public.cvisual_plan_requests ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE public.cvisual_plan_requests ADD COLUMN IF NOT EXISTS payment_reference TEXT;

-- 6. Base de connaissances IA par Tenant (produits, prix, FAQ, horaires pour l'Agent IA)
CREATE TABLE IF NOT EXISTS public.cvisual_knowledge_base (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.cvisual_tenants(id) ON DELETE CASCADE,
    category TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    price TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. Transactions Paiement Plop Plop (MonCash / NatCash / Carte / KashPaw)
CREATE TABLE IF NOT EXISTS public.cvisual_payment_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID REFERENCES public.cvisual_tenants(id) ON DELETE SET NULL,
    plan_tier TEXT NOT NULL,
    reference_id TEXT UNIQUE NOT NULL,
    transaction_id TEXT,
    amount_htg NUMERIC(12, 2) NOT NULL,
    payment_method TEXT NOT NULL,
    phone_number TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    payment_url TEXT,
    raw_response JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. Paramètres globaux Anti-Ban & Gateway
CREATE TABLE IF NOT EXISTS public.cvisual_gateway_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.cvisual_gateway_settings (key, value)
VALUES (
    'anti_ban',
    '{"fast_lane_min_ms": 150000, "fast_lane_max_ms": 210000, "slow_lane_min_ms": 600000, "slow_lane_max_ms": 960000, "cooldown_every_n": 5, "cooldown_ms": 600000, "daily_reminder_limit": 45, "quiet_hours_start": "20:30", "quiet_hours_end": "08:00", "quiet_hours_tz": "America/Port-au-Prince"}'::jsonb
)
ON CONFLICT (key) DO NOTHING;

-- Indexes pour performance
CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON public.cvisual_messages_outbox (status, created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_tenant ON public.cvisual_messages_outbox (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kb_tenant ON public.cvisual_knowledge_base (tenant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_payments_ref ON public.cvisual_payment_transactions (reference_id);
