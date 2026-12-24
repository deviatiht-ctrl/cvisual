const waTenantState = { tenants: [], lines: [], selected: null, history: new Map() };
const waElement = id => document.getElementById(id);
function waText(tag, text, className = '') {
    const node = document.createElement(tag);
    node.textContent = text ?? '';
    if (className) node.className = className;
    return node;
}
function renderTenantGroups(tenants) {
    const signature = JSON.stringify([tenants, waElement('tenantFilter').value]);
    if (waTenantState.signature === signature) return;
    waTenantState.signature = signature;
    waTenantState.tenants = tenants;
    const root = waElement('tenantGroups');
    root.replaceChildren();
    const filter = waElement('tenantFilter').value;
    const plans = [...new Set(tenants.map(t => t.plan_tier || 'Non défini'))];
    for (const plan of plans) {
        if (filter && filter !== plan) continue;
        const items = tenants.filter(t => (t.plan_tier || 'Non défini') === plan);
        const group = waText('div', '', 'wa-group');
        group.append(waText('h4', plan.toUpperCase() + ' · ' + items.length));
        for (const tenant of items) {
            const row = waText('div', '', 'wa-tenant-row');
            const detail = waText('button', '', 'wa-tenant-name');
            detail.type = 'button';
            detail.append(waText('strong', tenant.name), waText('small', tenant.email || 'Sans e-mail'));
            detail.addEventListener('click', () => openTenantDetails(tenant.id));
            const status = waText('span', tenant.is_active ? 'Actif' : 'Suspendu', 'wa-status ' + (tenant.is_active ? 'is-active' : 'is-inactive'));
            const toggle = waText('button', tenant.is_active ? 'Suspendre' : 'Activer', 'wa-secondary');
            toggle.type = 'button';
            toggle.addEventListener('click', () => toggleTenant(tenant.id, !tenant.is_active));
            row.append(detail, status, toggle);
            group.append(row);
        }
        root.append(group);
    }
    if (!root.childElementCount) root.append(waText('p', 'Aucune entreprise pour ce filtre.', 'wa-empty'));
}
function openTenantDetails(id) {
    const tenant = waTenantState.tenants.find(t => t.id === id);
    if (!tenant) return;
    waTenantState.selected = id;
    const details = waElement('tenantDetails');
    details.replaceChildren();
    const lines = waTenantState.lines.filter(l => l.tenant_id === id);
    for (const [label, value] of [
        ['Nom', tenant.name], ['E-mail', tenant.email || 'Non renseigné'],
        ['Plan', tenant.plan_tier || 'Non défini'], ['Statut', tenant.is_active ? 'Actif' : 'Suspendu'],
        ['Quota journalier', tenant.daily_quota ?? '—'], ['Quota mensuel', tenant.monthly_quota ?? '—'],
        ['Lignes privées', lines.length]
    ]) {
        details.append(waText('dt', label), waText('dd', value));
    }
    for (const line of lines) {
        details.append(waText('dt', line.label || 'Ligne'), waText('dd', line.phone_number || line.service_status || '—'));
    }
    waElement('tenantDialog').showModal();
}
waElement('tenantFilter').addEventListener('change', () => renderTenantGroups(waTenantState.tenants));
waElement('closeTenant').addEventListener('click', () => waElement('tenantDialog').close());
waElement('trainTenant').addEventListener('click', () => {
    waElement('aiTenantSelect').value = waTenantState.selected;
    waElement('tenantDialog').close();
    showTab('ai', document.querySelector('[data-tab="ai"]'));
    loadTenantKb();
    renderTrainingHistory();
});
function renderTrainingHistory() {
    const tid = waElement('aiTenantSelect').value;
    const root = waElement('trainingHistory');
    root.replaceChildren();
    const messages = waTenantState.history.get(tid) || [];
    if (!messages.length) root.append(waText('p', 'Sélectionnez une entreprise puis écrivez une instruction.', 'wa-empty'));
    for (const message of messages) {
        const bubble = waText('div', '', 'wa-bubble ' + (message.role === 'Vous' ? 'from-user' : 'from-ai'));
        bubble.append(waText('small', message.role), waText('p', message.text));
        root.append(bubble);
    }
    root.scrollTop = root.scrollHeight;
}
waElement('aiTenantSelect').addEventListener('change', renderTrainingHistory);
waElement('trainingForm').addEventListener('submit', event => {
    event.preventDefault();
    trainAiChat();
});
window.trainAiChat = async function() {
    const tid = waElement('aiTenantSelect').value;
    const input = waElement('aiTrainInput');
    const instruction = input.value.trim();
    if (!tid || !instruction) return;
    const messages = waTenantState.history.get(tid) || [];
    waTenantState.history.set(tid, messages);
    messages.push({role: 'Vous', text: instruction});
    input.value = '';
    const submit = waElement('trainingForm').querySelector('button');
    submit.disabled = true;
    renderTrainingHistory();
    try {
        const res = await fetch(apiBase() + '/api/admin/tenants/' + encodeURIComponent(tid) + '/ai-train-chat', {
            method: 'POST', headers: headers(), body: JSON.stringify({instruction})
        });
        const data = await res.json();
        messages.push({role: 'IA', text: data.ai_confirmation || data.error || (res.ok ? 'Instruction enregistrée.' : 'Erreur HTTP ' + res.status)});
        if (waElement('aiTenantSelect').value === tid) loadTenantKb();
    } catch (err) {
        messages.push({role: 'IA', text: 'Erreur : ' + err.message});
    } finally {
        submit.disabled = false;
        renderTrainingHistory();
    }
};
for (const id of ['kbFile', 'kbFolder']) {
    waElement(id).addEventListener('change', () => {
        waElement(id === 'kbFile' ? 'kbFolder' : 'kbFile').value = '';
        waElement('kbFileStatus').textContent = '';
    });
}
window.uploadKbFile = async function() {
    const tid = waElement('aiTenantSelect').value;
    const status = waElement('kbFileStatus');
    const files = [...waElement('kbFile').files, ...waElement('kbFolder').files]
        .filter(file => /\.(txt|md|csv|json)$/i.test(file.name));
    if (!tid || !files.length) {
        status.textContent = 'Sélectionnez une entreprise et des fichiers TXT, MD, CSV ou JSON.';
        return;
    }
    const button = document.querySelector('[onclick="uploadKbFile()"]');
    button.disabled = true;
    let completed = 0, failed = 0;
    try {
        for (const file of files) {
            status.textContent = 'Importation ' + (completed + failed + 1) + ' / ' + files.length;
            try {
                const content = await file.text();
                const res = await fetch(apiBase() + '/api/admin/tenants/' + encodeURIComponent(tid) + '/knowledge-base/upload', {
                    method: 'POST', headers: headers(),
                    body: JSON.stringify({filename: file.webkitRelativePath || file.name, content})
                });
                const data = await res.json();
                if (!res.ok || !data.ok) failed++; else completed++;
            } catch { failed++; }
        }
        status.textContent = completed + ' fichier(s) importé(s), ' + failed + ' échec(s).';
        if (!failed) { waElement('kbFile').value = ''; waElement('kbFolder').value = ''; }
        if (waElement('aiTenantSelect').value === tid) await loadTenantKb();
    } finally { button.disabled = false; }
};

renderTrainingHistory();
setInterval(loadOverview, 3000);
loadOverview();
loadAntiBan().catch(() => {});
