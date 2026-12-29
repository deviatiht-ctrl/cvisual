'use strict';

const state = {
    lines: [],
    tenants: [],
    outbox: [],
    kbItems: [],
    chatHistory: new Map(),
    overviewInFlight: false,
    toastTimer: null,
};

const $ = (id) => document.getElementById(id);

function esc(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showToast(msg) {
    const el = $('cvToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

// Gateway URL & Secret initialization
const urlInput = $('gatewayUrl');
const secretInput = $('adminSecret');
const savedUrl = localStorage.getItem('cv_gateway_url');
const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
urlInput.value =
    !isLocal && (!savedUrl || savedUrl.includes('localhost'))
        ? 'https://cvisualgateway.onrender.com'
        : savedUrl || (isLocal ? location.origin : 'https://cvisualgateway.onrender.com');
secretInput.value = localStorage.getItem('cv_admin_secret') || 'cvisual_super_admin_2026';

function apiBase() {
    return urlInput.value.replace(/\/+$/, '');
}

function headers() {
    return {
        'Content-Type': 'application/json',
        'X-Admin-Secret': secretInput.value,
    };
}

function saveConfigAndLoad() {
    localStorage.setItem('cv_gateway_url', apiBase());
    localStorage.setItem('cv_admin_secret', secretInput.value);
    showToast('Connexion au serveur Gateway...');
    loadOverview();
    loadAntiBan();
}

function showTab(name, btn) {
    document.querySelectorAll('main section[id^="tab-"]').forEach((s) => s.classList.add('hidden'));
    const target = $('tab-' + name);
    if (target) target.classList.remove('hidden');
    document.querySelectorAll('.cv-tab-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    if (name === 'api') renderApiPanel();
    if (name === 'ai') onAiTenantChange();
}

function showTrainMode(mode, btn) {
    ['chat', 'url', 'image', 'manual'].forEach((m) => {
        const el = $('train-mode-' + m);
        if (el) el.classList.toggle('hidden', m !== mode);
    });
    document.querySelectorAll('.cv-subtab-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
}

function planLabel(t) {
    if (!t) return '—';
    if (t.plan_tier === 'enterprise') return 'Enterprise (Multi-Lignes + IA)';
    if (t.plan_tier === 'pro') return t.ai_allowed ? 'Pro IA (Privée + IA)' : 'Pro (Ligne Privée)';
    return 'Starter (Messages Seul.)';
}

function planBadgeClass(tier) {
    if (tier === 'enterprise') return 'cv-badge-plan-enterprise';
    if (tier === 'pro') return 'cv-badge-plan-pro';
    return 'cv-badge-plan-starter';
}

function applyPlanPreset() {
    const preset = $('tPlanPreset').value;
    if (preset === 'starter') {
        $('tDaily').value = 50;
        $('tMonthly').value = 1500;
        $('tAiAllowed').checked = false;
    } else if (preset === 'pro_no_ai') {
        $('tDaily').value = 500;
        $('tMonthly').value = 15000;
        $('tAiAllowed').checked = false;
    } else if (preset === 'pro_ai') {
        $('tDaily').value = 500;
        $('tMonthly').value = 15000;
        $('tAiAllowed').checked = true;
    } else if (preset === 'enterprise') {
        $('tDaily').value = 5000;
        $('tMonthly').value = 150000;
        $('tAiAllowed').checked = true;
    }
}

// ============================================================================
// OVERVIEW POLLING & RENDERERS
// ============================================================================

async function loadOverview() {
    if (!secretInput.value || state.overviewInFlight) return;
    state.overviewInFlight = true;
    try {
        const res = await fetch(apiBase() + '/api/admin/overview', { headers: headers() });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();

        state.lines = data.lines || [];
        state.tenants = data.tenants || [];
        state.outbox = data.outbox || [];

        const readyLines = state.lines.filter((l) => l.service_status === 'READY');
        const aiTenantsCount = state.tenants.filter((t) => t.ai_allowed).length;
        const totalToday = state.tenants.reduce((acc, t) => acc + (t.sent_today || 0), 0);

        $('sysDot').className = 'w-3.5 h-3.5 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399] shrink-0';
        $('sysTitle').textContent = 'Gateway EN LIGNE';
        $('sysSub').textContent = apiBase();
        $('statReady').textContent = readyLines.length;
        $('statTotalLines').textContent = state.lines.length;
        $('statTenants').textContent = state.tenants.length;
        $('statAiTenants').textContent = aiTenantsCount ? `(${aiTenantsCount} IA)` : '';
        $('statTodayMsgs').textContent = totalToday;

        syncTenantSelectors();
        renderLinesGrid();
        renderTenantsTable();
        renderApiPanel();
        renderOutbox();
    } catch (err) {
        $('sysDot').className = 'w-3.5 h-3.5 rounded-full bg-red-500 shrink-0';
        $('sysTitle').textContent = 'Gateway Hors Ligne';
        $('sysSub').textContent = err.message;
    } finally {
        state.overviewInFlight = false;
    }
}

function syncTenantSelectors() {
    const sig = JSON.stringify(state.tenants.map((t) => [t.id, t.name, t.plan_tier, t.ai_allowed]));
    const newLineSel = $('newLineTenant');
    if (newLineSel && newLineSel.dataset.sig !== sig) {
        const prev = newLineSel.value;
        newLineSel.innerHTML =
            '<option value="">Pool Partagé CVisual (Messages Auto)</option>' +
            state.tenants.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} — ${esc(planLabel(t))}</option>`).join('');
        if ([...newLineSel.options].some((o) => o.value === prev)) newLineSel.value = prev;
        newLineSel.dataset.sig = sig;
    }

    for (const selId of ['apiTenantSelect', 'aiTenantSelect']) {
        const sel = $(selId);
        if (!sel || sel.dataset.sig === sig) continue;
        const prev = sel.value;
        sel.innerHTML = state.tenants.length
            ? state.tenants.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (${esc(t.plan_tier.toUpperCase())}${t.ai_allowed ? ' + IA' : ''})</option>`).join('')
            : '<option value="">Aucune entreprise</option>';
        if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
        sel.dataset.sig = sig;
        if (selId === 'aiTenantSelect') onAiTenantChange();
    }

    const lineSig = JSON.stringify(state.lines.map((l) => [l.account_index, l.label, l.service_status, l.phone_number]));
    const testLineSel = $('testWaLine');
    if (testLineSel && testLineSel.dataset.sig !== lineSig) {
        const prev = testLineSel.value;
        testLineSel.innerHTML =
            '<option value="">Auto (première ligne READY)</option>' +
            state.lines
                .map(
                    (l) =>
                        `<option value="${l.account_index}">#${l.account_index} ${esc(l.label)} (${esc(l.phone_number || l.service_status)})</option>`
                )
                .join('');
        if ([...testLineSel.options].some((o) => o.value === prev)) testLineSel.value = prev;
        testLineSel.dataset.sig = lineSig;
    }
}

// ============================================================================
// TAB 1: QR CODES & LINES
// ============================================================================

function renderLinesGrid() {
    const grid = $('linesGrid');
    if (!state.lines.length) {
        grid.innerHTML = `<div class="col-span-full cv-card text-center py-12 text-zinc-400 text-sm">Aucune ligne WhatsApp configurée. Créez votre première ligne ci-dessus pour générer un QR code.</div>`;
        return;
    }

    grid.innerHTML = state.lines
        .map((l) => {
            const isReady = l.service_status === 'READY';
            const isQr = l.service_status === 'QR_PENDING' || Boolean(l.qr_code_data_url && !isReady);
            const badgeCls = isReady ? 'cv-badge-ready' : isQr ? 'cv-badge-qr' : 'cv-badge-off';
            const statusText = isReady ? '● ACTIF • CONNECTÉ' : isQr ? '● SCANNER QR' : `● ${l.service_status}`;
            const limit = l.daily_reminder_limit || 45;
            const sentRem = l.sent_reminders_today || 0;
            const sentTx = l.sent_transactional_today || 0;
            const pct = Math.min(100, Math.round((sentRem / Math.max(1, limit)) * 100));

            const scopeHtml = l.tenant_id
                ? `<span class="text-amber-400 font-semibold">Ligne Privée :</span> ${esc(l.tenant_name || l.tenant_id.slice(0, 8))} <span class="cv-badge ${planBadgeClass(l.tenant_plan)} ml-1">${esc((l.tenant_plan || '').toUpperCase())}</span>`
                : `<span class="text-zinc-300 font-semibold">Pool Partagé CVisual</span> <span class="text-zinc-500">(Starter)</span>`;

            const centerBlock = isReady
                ? `<div class="cv-subcard my-4 text-center border-emerald-500/30 bg-emerald-500/5">
                        <p class="text-[11px] uppercase tracking-wider text-emerald-400 font-bold">WhatsApp Connecté</p>
                        <p class="text-lg font-extrabold text-white mt-1 font-mono">+${esc(String(l.phone_number || '').replace(/^\+/, ''))}</p>
                        <p class="text-[11px] text-zinc-400 mt-1">Transac. auj: ${sentTx} • Rappels: ${sentRem}/${limit}</p>
                   </div>`
                : l.qr_code_data_url
                ? `<div class="my-4 text-center">
                        <div class="cv-qr-frame"><img src="${esc(l.qr_code_data_url)}" alt="QR WhatsApp" class="w-44 h-44 block" /></div>
                        <p class="text-[11px] text-amber-300 mt-2">Ouvrez WhatsApp → Appareils connectés → Scanner</p>
                   </div>`
                : `<div class="cv-subcard my-4 text-center py-8 text-xs text-zinc-500">
                        Cliquez sur <b>Démarrer</b> ou <b>Nouveau QR</b> pour afficher le code QR.
                   </div>`;

            return `
                <div class="cv-card flex flex-col justify-between">
                    <div>
                        <div class="flex justify-between items-start gap-2 mb-2">
                            <div>
                                <h4 class="font-bold text-white text-base">#${l.account_index} ${esc(l.label)}</h4>
                                <p class="text-xs text-zinc-400 mt-1">${scopeHtml}</p>
                            </div>
                            <span class="cv-badge ${badgeCls}">${esc(statusText)}</span>
                        </div>

                        ${centerBlock}

                        <div class="mb-4">
                            <div class="flex justify-between text-[11px] text-zinc-400 mb-1">
                                <span>Quota Anti-Ban (Rappels/jour)</span>
                                <span class="text-zinc-200 font-semibold">${sentRem} / ${limit}</span>
                            </div>
                            <div class="cv-progress-track"><div class="cv-progress-fill" style="width:${pct}%"></div></div>
                        </div>
                    </div>

                    <div class="flex flex-wrap gap-2 pt-3 border-t border-white/10">
                        <button onclick="lineAction(${l.account_index}, 'start')" class="cv-btn-gold flex-1 py-1.5 text-xs">Démarrer</button>
                        <button onclick="lineAction(${l.account_index}, 'reset')" class="cv-btn-ghost flex-1 py-1.5 text-xs">Nouveau QR</button>
                        <button onclick="openLineEdit(${l.account_index})" class="cv-btn-ghost py-1.5 px-2.5 text-xs" title="Assigner / Modifier">⚙</button>
                        <button onclick="deleteLine(${l.account_index}, '${esc(l.label)}')" class="cv-btn-danger py-1.5 px-2.5 text-xs" title="Supprimer">🗑</button>
                    </div>
                </div>
            `;
        })
        .join('');
}

async function createLine() {
    const label = $('newLineLabel').value.trim();
    const tenant_id = $('newLineTenant').value || null;
    const daily_reminder_limit = Number($('newLineLimit').value) || 45;
    const res = await fetch(apiBase() + '/api/admin/lines', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ label, tenant_id, daily_reminder_limit }),
    });
    if (res.ok) {
        $('newLineLabel').value = '';
        showToast('Ligne créée ! Génération du QR code...');
        loadOverview();
    } else {
        const d = await res.json().catch(() => ({}));
        showToast('Erreur : ' + (d.error || res.status));
    }
}

async function lineAction(idx, action) {
    showToast(action === 'reset' ? `Réinitialisation QR ligne #${idx}...` : `Démarrage ligne #${idx}...`);
    await fetch(`${apiBase()}/api/admin/lines/${idx}/${action}`, { method: 'POST', headers: headers() });
    setTimeout(loadOverview, 900);
}

function openLineEdit(idx) {
    const line = state.lines.find((l) => l.account_index === idx);
    if (!line) return;
    $('editLineIdx').value = idx;
    $('editLineTitle').textContent = `#${idx}`;
    $('editLineLabel').value = line.label || '';
    $('editLineLimit').value = line.daily_reminder_limit || 45;
    $('editLineTenant').innerHTML =
        '<option value="">Pool Partagé CVisual (Aucune entreprise exclusive)</option>' +
        state.tenants.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (${esc(t.plan_tier.toUpperCase())})</option>`).join('');
    $('editLineTenant').value = line.tenant_id || '';
    $('lineDialog').showModal();
}

async function saveLineEdit() {
    const idx = Number($('editLineIdx').value);
    const res = await fetch(`${apiBase()}/api/admin/lines/${idx}`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({
            label: $('editLineLabel').value.trim(),
            tenant_id: $('editLineTenant').value || null,
            daily_reminder_limit: Number($('editLineLimit').value) || 45,
        }),
    });
    if (res.ok) {
        $('lineDialog').close();
        showToast(`Ligne #${idx} mise à jour !`);
        loadOverview();
    }
}

async function deleteLine(idx, label) {
    if (!confirm(`Supprimer définitivement la ligne #${idx} (${label}) ?`)) return;
    const res = await fetch(`${apiBase()}/api/admin/lines/${idx}`, { method: 'DELETE', headers: headers() });
    if (res.ok) {
        showToast(`Ligne #${idx} supprimée.`);
        loadOverview();
    }
}

async function testSendWa(voice = false) {
    const to = $('testWaTo').value.trim();
    const message = $('testWaMsg').value.trim();
    const account_index = $('testWaLine').value || null;
    if (!to || !message) return showToast('Entrez un numéro et un message.');
    $('testWaOut').textContent = voice ? 'Génération & envoi de la note vocale...' : 'Envoi en cours...';
    const res = await fetch(apiBase() + '/api/admin/test-send', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ to, message, voice, account_index }),
    });
    const data = await res.json();
    $('testWaOut').textContent = data.ok
        ? `✓ ${voice ? 'Note vocale envoyée' : 'Message envoyé'} via Ligne #${data.accountIndex} (+${data.sentByPhone || ''})`
        : `Erreur : ${data.error}`;
}

// ============================================================================
// TAB 2: TENANTS & PLANS MANAGEMENT
// ============================================================================

function renderTenantsTable() {
    const tbody = $('tenantsTableBody');
    const filter = $('tenantFilter').value;
    const search = ($('tenantSearch').value || '').toLowerCase().trim();

    const filtered = state.tenants.filter((t) => {
        if (filter && t.plan_tier !== filter) return false;
        if (search && !`${t.name} ${t.email || ''}`.toLowerCase().includes(search)) return false;
        return true;
    });

    if (!filtered.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center py-8 text-zinc-500">Aucune entreprise trouvée.</td></tr>`;
        return;
    }

    tbody.innerHTML = filtered
        .map((t) => {
            const ownedLines = state.lines.filter((l) => l.tenant_id === t.id);
            const linesHtml = ownedLines.length
                ? ownedLines
                      .map(
                          (l) =>
                              `<div class="text-xs"><span class="${l.service_status === 'READY' ? 'text-emerald-400' : 'text-amber-400'}">●</span> <b>#${l.account_index}</b> ${esc(l.phone_number ? '+' + l.phone_number : l.service_status)}</div>`
                      )
                      .join('')
                : `<span class="text-xs text-zinc-500">Pool Partagé CVisual</span>`;

            const dPct = Math.min(100, Math.round(((t.sent_today || 0) / Math.max(1, t.daily_quota || 1)) * 100));
            const mPct = Math.min(100, Math.round(((t.sent_this_month || 0) / Math.max(1, t.monthly_quota || 1)) * 100));
            const aiOn = Boolean(t.auto_reply_config?.enabled && t.ai_allowed);
            const expText = t.expires_at ? new Date(t.expires_at).toLocaleDateString('fr-FR') : 'Sans limite';

            return `
                <tr>
                    <td>
                        <div class="font-bold text-white">${esc(t.name)}</div>
                        <div class="text-xs text-zinc-400">${esc(t.email || 'Sans email')}</div>
                    </td>
                    <td>
                        <span class="cv-badge ${planBadgeClass(t.plan_tier)}">${esc(planLabel(t))}</span>
                        <div class="text-[11px] mt-1 ${aiOn ? 'text-emerald-400' : 'text-zinc-500'}">
                            ${t.ai_allowed ? (aiOn ? '● Agent IA Actif' : '○ Agent IA en pause') : '— Sans IA'}
                            ${t.kb_count ? ` • ${t.kb_count} mém.` : ''}
                        </div>
                    </td>
                    <td>${linesHtml}</td>
                    <td class="min-w-[165px]">
                        <div class="text-[11px] text-zinc-300 flex justify-between"><span>Jour</span><span>${t.sent_today || 0} / ${t.daily_quota}</span></div>
                        <div class="cv-progress-track mb-1.5"><div class="cv-progress-fill" style="width:${dPct}%"></div></div>
                        <div class="text-[11px] text-zinc-400 flex justify-between"><span>Mois</span><span>${t.sent_this_month || 0} / ${t.monthly_quota}</span></div>
                        <div class="cv-progress-track"><div class="cv-progress-fill" style="width:${mPct}%"></div></div>
                    </td>
                    <td>
                        <span class="cv-badge ${t.is_active ? 'cv-badge-ready' : 'cv-badge-off'}">${t.is_active ? 'Actif' : 'Suspendu'}</span>
                        <div class="text-[11px] text-zinc-400 mt-1">Exp: ${esc(expText)}</div>
                    </td>
                    <td>
                        <div class="flex flex-wrap gap-1.5">
                            <button onclick="openTenantApi('${esc(t.id)}')" class="cv-btn-gold py-1 px-2.5 text-[11px]">API & Prompt</button>
                            ${t.ai_allowed ? `<button onclick="openTenantAi('${esc(t.id)}')" class="cv-btn-ghost py-1 px-2.5 text-[11px]">IA</button>` : ''}
                            <button onclick="openTenantEdit('${esc(t.id)}')" class="cv-btn-ghost py-1 px-2 text-[11px]" title="Modifier">✎</button>
                            <button onclick="toggleTenant('${esc(t.id)}', ${!t.is_active})" class="cv-btn-ghost py-1 px-2 text-[11px]">${t.is_active ? 'Pause' : 'Activer'}</button>
                            <button onclick="deleteTenant('${esc(t.id)}', '${esc(t.name)}')" class="cv-btn-danger py-1 px-2 text-[11px]" title="Supprimer">🗑</button>
                        </div>
                    </td>
                </tr>
            `;
        })
        .join('');
}

async function createTenant() {
    const name = $('tName').value.trim();
    if (!name) return showToast("Entrez le nom de l'entreprise.");
    const preset = $('tPlanPreset').value;
    const plan_tier = preset === 'starter' ? 'starter' : preset === 'enterprise' ? 'enterprise' : 'pro';
    const expiresRaw = $('tExpires').value;

    const res = await fetch(apiBase() + '/api/admin/tenants', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
            name,
            email: $('tEmail').value.trim() || null,
            plan_tier,
            daily_quota: Number($('tDaily').value) || 50,
            monthly_quota: Number($('tMonthly').value) || 1500,
            ai_allowed: $('tAiAllowed').checked,
            expires_at: expiresRaw ? new Date(expiresRaw + 'T23:59:59Z').toISOString() : null,
        }),
    });

    if (res.ok) {
        const data = await res.json();
        $('tName').value = '';
        $('tEmail').value = '';
        showToast(`Entreprise "${name}" créée ! Clé API générée.`);
        await loadOverview();
        if (data.tenant?.id) openTenantApi(data.tenant.id);
    } else {
        const d = await res.json().catch(() => ({}));
        showToast('Erreur : ' + (d.error || res.status));
    }
}

function openTenantEdit(id) {
    const t = state.tenants.find((x) => x.id === id);
    if (!t) return;
    $('editTenantId').value = t.id;
    $('editTenantName').value = t.name || '';
    $('editTenantEmail').value = t.email || '';
    $('editTenantPlan').value = t.plan_tier || 'starter';
    $('editTenantDaily').value = t.daily_quota || 50;
    $('editTenantMonthly').value = t.monthly_quota || 1500;
    $('editTenantExpires').value = t.expires_at ? t.expires_at.slice(0, 10) : '';
    $('editTenantAi').checked = Boolean(t.ai_allowed);
    $('tenantDialog').showModal();
}

async function saveTenantEdit() {
    const id = $('editTenantId').value;
    const expRaw = $('editTenantExpires').value;
    const res = await fetch(`${apiBase()}/api/admin/tenants/${id}`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({
            name: $('editTenantName').value.trim(),
            email: $('editTenantEmail').value.trim() || null,
            plan_tier: $('editTenantPlan').value,
            daily_quota: Number($('editTenantDaily').value) || 50,
            monthly_quota: Number($('editTenantMonthly').value) || 1500,
            expires_at: expRaw ? new Date(expRaw + 'T23:59:59Z').toISOString() : null,
            auto_reply_config: { ai_allowed: $('editTenantAi').checked },
        }),
    });
    if (res.ok) {
        $('tenantDialog').close();
        showToast('Entreprise mise à jour !');
        loadOverview();
    }
}

async function toggleTenant(id, active) {
    await fetch(`${apiBase()}/api/admin/tenants/${id}`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({ is_active: active }),
    });
    showToast(active ? 'Compte activé.' : 'Compte suspendu.');
    loadOverview();
}

async function deleteTenant(id, name) {
    if (!confirm(`Supprimer définitivement "${name}" et sa clé API ?`)) return;
    await fetch(`${apiBase()}/api/admin/tenants/${id}`, { method: 'DELETE', headers: headers() });
    showToast(`Entreprise "${name}" supprimée.`);
    loadOverview();
}

function openTenantApi(id) {
    $('apiTenantSelect').value = id;
    showTab('api', document.querySelector('[data-tab="api"]'));
    renderApiPanel();
}

function openTenantAi(id) {
    $('aiTenantSelect').value = id;
    showTab('ai', document.querySelector('[data-tab="ai"]'));
    onAiTenantChange();
}

// ============================================================================
// TAB 3: API KEYS, PLAN-SPECIFIC PROMPTS & DOCS
// ============================================================================

function buildSmartIntegrationPrompt(t) {
    const baseUrl = apiBase() || 'https://cvisualgateway.onrender.com';
    const hasPrivateLine = t.plan_tier === 'pro' || t.plan_tier === 'enterprise';
    const hasAi = Boolean(t.ai_allowed);
    const ownedLines = state.lines.filter((l) => l.tenant_id === t.id);
    const lineSummary = ownedLines.length
        ? ownedLines.map((l) => `#${l.account_index} (${l.phone_number ? '+' + l.phone_number : l.service_status})`).join(', ')
        : hasPrivateLine
        ? 'Ligne privée dédiée (aucun autre message ne passe dessus)'
        : 'Pool partagé CVisual';

    let prompt = `# PROMPT D'INTÉGRATION — CVISUAL WHATSAPP GATEWAY (${t.name})
Tu dois intégrer l'API CVisual WhatsApp Gateway dans le site web / application de "${t.name}".

## 1. CONFIGURATION & SÉCURITÉ
- Base URL : ${baseUrl}
- Authentification (Header obligatoire) :
  Authorization: Bearer ${t.api_key}
- IMPORTANT : Stocke la clé API côté serveur (variable d'environnement CVISUAL_WHATSAPP_API_KEY), ne l'expose jamais dans le code front-end public.
- Plan actif : ${planLabel(t)}
- Quotas : ${t.daily_quota} messages/jour | ${t.monthly_quota} messages/mois
- Ligne WhatsApp : ${lineSummary}

## 2. ENDPOINTS D'ENVOI WHATSAPP (INCLUS)
- Vérifier mon compte & quotas :
  GET ${baseUrl}/api/v1/me
- Vérifier si la ligne WhatsApp est en ligne :
  GET ${baseUrl}/api/v1/status
- Envoyer un message texte (ou facture PDF en base64) :
  POST ${baseUrl}/api/v1/messages/send
  Body JSON : { "to": "509XXXXXXXX", "message": "Bonjour ...", "mode": "async", "kind": "manual" }
  (Option PDF : ajouter "pdf_base64": "...", "pdf_file_name": "facture.pdf")
- Envoyer une note vocale WhatsApp :
  POST ${baseUrl}/api/v1/messages/send-voice
  Body JSON : { "to": "509XXXXXXXX", "text": "Bonjour, votre commande est prête !", "language": "fr" }
- Envoi groupé (1 à 100 messages) :
  POST ${baseUrl}/api/v1/messages/send-bulk
  Body JSON : { "messages": [{ "to": "509XXXXXXXX", "message": "..." }] }
- Vérifier si un numéro existe sur WhatsApp :
  POST ${baseUrl}/api/v1/numbers/check  Body: { "phone": "509XXXXXXXX" }`;

    if (hasPrivateLine) {
        prompt += `

## 3. GESTION LIGNE PRIVÉE EXCLUSIVE (INCLUS DANS VOTRE PLAN)
Votre ligne est 100% réservée à "${t.name}" : aucun autre client ne passe dessus.
- Lister mes lignes privées : GET ${baseUrl}/api/v1/lines/dedicated
- Afficher le QR Code dans mon espace admin : GET ${baseUrl}/api/v1/accounts/<INDEX>/qr
- Démarrer / Réinitialiser QR : POST ${baseUrl}/api/v1/accounts/<INDEX>/start ou /reset
- Webhooks (statuts d'envoi en temps réel) : POST ${baseUrl}/api/v1/webhooks/register { "url": "https://monsite.com/webhook", "events": ["message.sent", "message.failed"] }`;
    }

    if (hasAi) {
        prompt += `

## ${hasPrivateLine ? '4' : '3'}. AGENT IA WHATSAPP & ENTRAÎNEMENT DEPUIS VOTRE SITE (INCLUS)
Créez dans le dashboard de "${t.name}" un espace pour configurer et entraîner l'Agent IA directement :
- Lire / Modifier le comportement de l'IA (nom, ton, prompt système, réponses vocales, téléphone d'alerte) :
  GET / PUT ${baseUrl}/api/v1/lines/auto-reply
  Body PUT : { "enabled": true, "use_ai": true, "voice_reply": false, "business_name": "${t.name}", "tone": "chaleureux", "system_prompt": "...", "alert_phone": "509XXXXXXXX" }
- Lister / Ajouter / Supprimer des produits & prix dans la mémoire IA :
  GET ${baseUrl}/api/v1/knowledge-base
  POST ${baseUrl}/api/v1/knowledge-base  Body: { "category": "product", "title": "...", "price": "1500 HTG", "content": "..." }
  DELETE ${baseUrl}/api/v1/knowledge-base/:id
- Entraîner l'IA par Chat (lui apprendre une règle en parlant) :
  POST ${baseUrl}/api/v1/ai/train-chat  Body: { "instruction": "Nos horaires sont 8h-18h..." }
- Entraîner l'IA depuis un Lien / URL (elle lit le site et mémorise les prix) :
  POST ${baseUrl}/api/v1/ai/train-url   Body: { "url": "https://monsite.com/tarifs", "note": "Tarifs 2026" }
- Entraîner l'IA depuis une Photo (menu, flyer, photo produit avec prix) :
  POST ${baseUrl}/api/v1/ai/train-image Body: { "image_base64": "<BASE64>", "mime_type": "image/jpeg", "note": "Catalogue" }
- Simuler / Tester une réponse IA :
  POST ${baseUrl}/api/v1/ai/test        Body: { "message": "Combien coûte le forfait ?" }`;
    } else {
        prompt += `

## NOTE SUR L'AGENT IA
Le plan actuel (${t.plan_tier.toUpperCase()}) n'inclut pas l'Agent IA Auto-Reply (envoi WhatsApp automatique uniquement).`;
    }

    prompt += `

## EXEMPLE JAVASCRIPT (NODE / BACKEND)
\`\`\`js
const res = await fetch('${baseUrl}/api/v1/messages/send', {
  method: 'POST',
  headers: {
    'Authorization': 'Bearer ' + process.env.CVISUAL_WHATSAPP_API_KEY,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ to: '509XXXXXXXX', message: 'Bonjour de ${t.name} !', mode: 'async' })
});
const data = await res.json();
\`\`\`
Documentation JSON complète : GET ${baseUrl}/api/v1/docs`;

    return prompt;
}

function renderApiPanel() {
    const tid = $('apiTenantSelect')?.value;
    const t = state.tenants.find((x) => x.id === tid);
    if (!t) {
        $('apiKeyDisplay').value = '';
        $('integrationPromptBox').value = 'Créez d’abord une entreprise dans l’onglet 2 pour générer sa clé API et son prompt d’intégration.';
        return;
    }

    $('apiKeyDisplay').value = t.api_key || '';
    $('apiPlanBadge').className = `cv-badge ${planBadgeClass(t.plan_tier)}`;
    $('apiPlanBadge').textContent = planLabel(t);

    const hasPrivate = t.plan_tier === 'pro' || t.plan_tier === 'enterprise';
    const hasAi = Boolean(t.ai_allowed);
    const caps = [
        [true, `Envoi Messages Auto & Groupés (${t.daily_quota}/jour)`],
        [true, 'Envoi PDF & Notes Vocales via API'],
        [hasPrivate, 'Ligne WhatsApp Privée 100% Exclusive'],
        [hasAi, 'Agent IA Auto-Reply 24/7 (Texte + Vocal + Vision)'],
        [hasAi, 'Entraînement IA depuis le site client (Chat, Lien, Photo)'],
    ];
    $('apiCapabilitiesList').innerHTML = caps
        .map(
            ([ok, label]) =>
                `<li class="${ok ? 'text-emerald-300' : 'text-zinc-500 line-through'}">${ok ? '✓' : '✕'} ${esc(label)}</li>`
        )
        .join('');

    $('integrationPromptBox').value = buildSmartIntegrationPrompt(t);
}

function toggleApiKeyVisibility() {
    const inp = $('apiKeyDisplay');
    inp.type = inp.type === 'password' ? 'text' : 'password';
}

function copySelectedApiKey() {
    const val = $('apiKeyDisplay').value;
    if (!val) return;
    navigator.clipboard.writeText(val);
    showToast('Clé API copiée dans le presse-papiers !');
}

async function rotateSelectedApiKey() {
    const tid = $('apiTenantSelect').value;
    const t = state.tenants.find((x) => x.id === tid);
    if (!t) return;
    if (!confirm(`Régénérer la clé API de "${t.name}" ? L'ancienne clé cessera immédiatement de fonctionner.`)) return;
    const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/rotate-key`, { method: 'POST', headers: headers() });
    if (res.ok) {
        showToast('Nouvelle clé API générée !');
        await loadOverview();
        renderApiPanel();
    }
}

function copyIntegrationPrompt() {
    const txt = $('integrationPromptBox').value;
    if (!txt) return;
    navigator.clipboard.writeText(txt);
    showToast("Prompt d'intégration complet copié !");
}

// ============================================================================
// TAB 4: AI TRAINING STUDIO (CHAT, URL, IMAGE VISION, FILES, PERSONA)
// ============================================================================

function onAiTenantChange() {
    const tid = $('aiTenantSelect')?.value;
    const t = state.tenants.find((x) => x.id === tid);
    if (!t) return;

    const cfg = t.auto_reply_config || {};
    const badge = $('aiPlanStatusBadge');
    const notice = $('aiUpgradeNotice');

    if (!t.ai_allowed) {
        badge.className = 'cv-badge cv-badge-off';
        badge.textContent = 'IA NON INCLUSE';
        notice.classList.remove('hidden');
    } else if (cfg.enabled) {
        badge.className = 'cv-badge cv-badge-ready';
        badge.textContent = '● AGENT IA ACTIF';
        notice.classList.add('hidden');
    } else {
        badge.className = 'cv-badge cv-badge-qr';
        badge.textContent = '○ AGENT IA EN PAUSE';
        notice.classList.add('hidden');
    }

    $('cfgBizName').value = cfg.business_name || t.name || '';
    $('cfgTone').value = cfg.tone || 'chaleureux';
    $('cfgLang').value = cfg.language || 'Français / Créole haïtien';
    $('cfgAlertPhone').value = cfg.alert_phone || '';
    $('cfgBookingUrl').value = cfg.booking_url || '';
    $('cfgSysPrompt').value = cfg.system_prompt || '';
    $('cfgVoiceReply').checked = Boolean(cfg.voice_reply);

    loadTenantKb();
    renderTrainingHistory();
}

async function toggleTenantAi(enabled) {
    const tid = $('aiTenantSelect').value;
    if (!tid) return;
    const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({
            auto_reply_config: { enabled, use_ai: enabled },
        }),
    });
    if (res.ok) {
        showToast(enabled ? 'Agent IA activé !' : 'Agent IA mis en pause.');
        await loadOverview();
        onAiTenantChange();
    }
}

async function saveAiPersonaConfig() {
    const tid = $('aiTenantSelect').value;
    if (!tid) return;
    const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({
            auto_reply_config: {
                business_name: $('cfgBizName').value.trim(),
                tone: $('cfgTone').value,
                language: $('cfgLang').value.trim(),
                alert_phone: $('cfgAlertPhone').value.trim(),
                booking_url: $('cfgBookingUrl').value.trim(),
                system_prompt: $('cfgSysPrompt').value.trim(),
                voice_reply: $('cfgVoiceReply').checked,
            },
        }),
    });
    if (res.ok) {
        showToast('Personnalité & règles IA sauvegardées !');
        await loadOverview();
    } else {
        showToast('Erreur lors de la sauvegarde.');
    }
}

async function loadTenantKb() {
    const tid = $('aiTenantSelect')?.value;
    if (!tid) return;
    const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/knowledge-base`, { headers: headers() });
    if (!res.ok) return;
    const data = await res.json();
    state.kbItems = data.items || [];
    renderKbList();
}

function renderKbList() {
    const q = ($('kbSearch')?.value || '').toLowerCase().trim();
    const list = $('kbList');
    const items = state.kbItems.filter((i) => !q || `${i.category} ${i.title} ${i.content} ${i.price || ''}`.toLowerCase().includes(q));
    $('kbCountBadge').textContent = state.kbItems.length;

    if (!items.length) {
        list.innerHTML = `<li class="text-xs text-zinc-500 py-4 text-center">Aucune connaissance enregistrée pour le moment.</li>`;
        return;
    }

    list.innerHTML = items
        .map(
            (i) => `
            <li class="cv-subcard flex justify-between items-start gap-3">
                <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2 mb-1">
                        <span class="cv-badge cv-badge-plan-pro text-[10px]">${esc(i.category)}</span>
                        <span class="font-bold text-white text-xs">${esc(i.title)}</span>
                        ${i.price ? `<span class="text-xs font-bold text-amber-400">${esc(i.price)}</span>` : ''}
                    </div>
                    <p class="text-xs text-zinc-400 leading-relaxed">${esc(i.content)}</p>
                </div>
                <button onclick="deleteKbItem('${esc(i.id)}')" class="text-zinc-500 hover:text-red-400 text-sm px-1.5" title="Supprimer">✕</button>
            </li>
        `
        )
        .join('');
}

async function addKbItem() {
    const tid = $('aiTenantSelect').value;
    const title = $('kbTitle').value.trim();
    const content = $('kbContent').value.trim();
    if (!tid || !title || !content) return showToast('Titre et description requis.');
    const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/knowledge-base`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
            category: $('kbCat').value,
            title,
            price: $('kbPrice').value.trim() || null,
            content,
        }),
    });
    if (res.ok) {
        $('kbTitle').value = '';
        $('kbPrice').value = '';
        $('kbContent').value = '';
        showToast('Fiche ajoutée à la mémoire IA !');
        loadTenantKb();
    }
}

async function deleteKbItem(itemId) {
    const tid = $('aiTenantSelect').value;
    if (!tid) return;
    await fetch(`${apiBase()}/api/admin/tenants/${tid}/knowledge-base/${itemId}`, { method: 'DELETE', headers: headers() });
    showToast('Élément supprimé.');
    loadTenantKb();
}

function renderTrainingHistory() {
    const tid = $('aiTenantSelect')?.value;
    const root = $('trainingHistory');
    if (!root) return;
    const msgs = state.chatHistory.get(tid) || [];
    if (!msgs.length) {
        root.innerHTML = `<p class="text-xs text-zinc-500 text-center my-auto">Écrivez une instruction, un prix ou une règle : l'IA va la mémoriser immédiatement.</p>`;
        return;
    }
    root.innerHTML = msgs
        .map(
            (m) => `
            <div class="cv-bubble ${m.role === 'Vous' ? 'from-user' : 'from-ai'}">
                <small>${esc(m.role)}</small>
                ${esc(m.text)}
            </div>
        `
        )
        .join('');
    root.scrollTop = root.scrollHeight;
}

$('trainingForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const tid = $('aiTenantSelect').value;
    const inp = $('aiTrainInput');
    const instruction = inp.value.trim();
    if (!tid || !instruction) return;

    const msgs = state.chatHistory.get(tid) || [];
    state.chatHistory.set(tid, msgs);
    msgs.push({ role: 'Vous', text: instruction });
    inp.value = '';
    renderTrainingHistory();

    const btn = $('trainingForm').querySelector('button');
    btn.disabled = true;
    try {
        const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/ai-train-chat`, {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ instruction }),
        });
        const data = await res.json();
        msgs.push({ role: 'Agent IA', text: data.ai_confirmation || data.error || 'Mémorisé.' });
        loadTenantKb();
    } catch (err) {
        msgs.push({ role: 'Agent IA', text: 'Erreur : ' + err.message });
    } finally {
        btn.disabled = false;
        renderTrainingHistory();
    }
});

async function trainAiFromUrl() {
    const tid = $('aiTenantSelect').value;
    const url = $('aiTrainUrl').value.trim();
    const note = $('aiTrainUrlNote').value.trim();
    if (!tid || !url) return showToast('Entrez un lien https://...');

    const btn = $('aiTrainUrlBtn');
    const status = $('aiTrainUrlStatus');
    btn.disabled = true;
    status.textContent = 'Lecture de la page web & extraction IA en cours...';
    try {
        const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/ai-train-url`, {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ url, note }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'Erreur HTTP ' + res.status);
        status.textContent = '✓ ' + data.ai_summary;
        $('aiTrainUrl').value = '';
        $('aiTrainUrlNote').value = '';
        showToast(data.ai_summary);
        loadTenantKb();
    } catch (err) {
        status.textContent = 'Erreur : ' + err.message;
    } finally {
        btn.disabled = false;
    }
}

function fileToBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}

function previewTrainImage() {
    const file = $('aiTrainImgFile').files[0];
    const img = $('aiTrainImgPreview');
    if (!file) {
        img.classList.add('hidden');
        return;
    }
    img.src = URL.createObjectURL(file);
    img.classList.remove('hidden');
}

async function trainAiFromImage() {
    const tid = $('aiTenantSelect').value;
    const file = $('aiTrainImgFile').files[0];
    const note = $('aiTrainImgNote').value.trim();
    if (!tid || !file) return showToast('Sélectionnez une photo (menu, prix, produit).');

    const btn = $('aiTrainImgBtn');
    const status = $('aiTrainImgStatus');
    btn.disabled = true;
    status.textContent = 'Analyse Gemini Vision de la photo en cours...';
    try {
        const dataUrl = await fileToBase64(file);
        const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/ai-train-image`, {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({
                image_base64: dataUrl,
                mime_type: file.type || 'image/jpeg',
                note,
            }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'Erreur HTTP ' + res.status);
        status.textContent = '✓ ' + data.ai_summary;
        $('aiTrainImgFile').value = '';
        $('aiTrainImgNote').value = '';
        $('aiTrainImgPreview').classList.add('hidden');
        showToast(data.ai_summary);
        loadTenantKb();
    } catch (err) {
        status.textContent = 'Erreur : ' + err.message;
    } finally {
        btn.disabled = false;
    }
}

async function uploadKbFile() {
    const tid = $('aiTenantSelect').value;
    const files = [...$('kbFile').files].filter((f) => /\.(txt|md|csv|json)$/i.test(f.name));
    if (!tid || !files.length) return showToast('Choisissez un fichier .txt, .md, .csv ou .json.');

    const btn = $('kbUploadBtn');
    const status = $('kbFileStatus');
    btn.disabled = true;
    let ok = 0;
    let fail = 0;
    try {
        for (const f of files) {
            status.textContent = `Importation ${ok + fail + 1}/${files.length}...`;
            try {
                const content = await f.text();
                const res = await fetch(`${apiBase()}/api/admin/tenants/${tid}/knowledge-base/upload`, {
                    method: 'POST',
                    headers: headers(),
                    body: JSON.stringify({ filename: f.name, content }),
                });
                const d = await res.json();
                if (res.ok && d.ok) ok++;
                else fail++;
            } catch {
                fail++;
            }
        }
        status.textContent = `✓ ${ok} fichier(s) importé(s), ${fail} échec(s).`;
        $('kbFile').value = '';
        loadTenantKb();
    } finally {
        btn.disabled = false;
    }
}

async function testAi() {
    const tid = $('aiTenantSelect').value;
    const message = $('testAiMsg').value.trim();
    const imgFile = $('testAiImg').files[0];
    if (!tid || (!message && !imgFile)) return showToast('Écrivez une question ou joignez une photo.');

    const out = $('testAiOut');
    out.classList.remove('hidden');
    out.textContent = 'Génération de la réponse IA...';
    try {
        const body = { tenant_id: tid, message };
        if (imgFile) {
            body.image_base64 = await fileToBase64(imgFile);
            body.mime_type = imgFile.type || 'image/jpeg';
        }
        const res = await fetch(apiBase() + '/api/admin/test-ai', {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify(body),
        });
        const data = await res.json();
        out.textContent = data.reply || data.error || 'Aucune réponse.';
    } catch (err) {
        out.textContent = 'Erreur : ' + err.message;
    }
}

// ============================================================================
// TAB 5: OUTBOX & ANTI-BAN
// ============================================================================

function renderOutbox() {
    const tbody = $('outboxBody');
    if (!state.outbox.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center py-6 text-zinc-500">Aucun message dans l'outbox.</td></tr>`;
        return;
    }
    tbody.innerHTML = state.outbox
        .map((m) => {
            const cls = m.status === 'sent' ? 'cv-badge-ready' : m.status === 'pending' || m.status === 'processing' ? 'cv-badge-qr' : 'cv-badge-off';
            return `
                <tr>
                    <td class="text-xs text-zinc-300 font-semibold">${esc(m.tenant_name || 'Admin / Test')}</td>
                    <td class="font-mono text-xs">${esc(m.to_phone)}</td>
                    <td class="text-xs">${esc(m.kind)}</td>
                    <td>
                        <span class="cv-badge ${cls}">${esc(m.status)}</span>
                        ${m.error_message ? `<div class="text-[10px] text-red-400 mt-0.5">${esc(m.error_message)}</div>` : ''}
                    </td>
                    <td class="text-xs">#${m.assigned_account_index || '—'}</td>
                    <td class="text-xs text-zinc-400">${m.sent_at ? new Date(m.sent_at).toLocaleString('fr-FR') : new Date(m.created_at).toLocaleString('fr-FR')}</td>
                </tr>
            `;
        })
        .join('');
}

async function retryFailedOutbox() {
    const res = await fetch(apiBase() + '/api/admin/outbox/retry-failed', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({}),
    });
    const data = await res.json();
    showToast(`Relancés : ${data.retried || 0} | Doublons annulés : ${data.duplicates_skipped || 0}`);
    loadOverview();
}

async function loadAntiBan() {
    const res = await fetch(apiBase() + '/api/admin/settings/anti-ban', { headers: headers() });
    if (!res.ok) return;
    const data = await res.json();
    $('antiBanJson').value = JSON.stringify(data.settings || {}, null, 2);
}

async function saveAntiBan() {
    try {
        const val = JSON.parse($('antiBanJson').value);
        const res = await fetch(apiBase() + '/api/admin/settings/anti-ban', {
            method: 'PUT',
            headers: headers(),
            body: JSON.stringify(val),
        });
        if (res.ok) showToast('Paramètres Anti-Ban sauvegardés !');
    } catch {
        showToast('JSON Anti-Ban invalide.');
    }
}

// Initial boot
loadOverview();
loadAntiBan().catch(() => {});
setInterval(loadOverview, 4000);
