'use strict';

const { supabase } = require('./supabase_client');
const { AccountInstance } = require('./account_instance');

const MAX_CONCURRENT_ACCOUNTS = Number(process.env.MAX_CONCURRENT_ACCOUNTS || 20);

class ClusterManager {
  constructor({ autoReplyEngine } = {}) {
    this.instances = new Map(); // account_index -> AccountInstance
    this.autoReplyEngine = autoReplyEngine;
  }

  async init() {
    const { data: accounts, error } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('*')
      .eq('is_enabled', true)
      .order('account_index', { ascending: true })
      .limit(MAX_CONCURRENT_ACCOUNTS);

    if (error) {
      console.error('[ClusterManager] Failed to load accounts:', error.message);
      return;
    }

    for (const row of accounts || []) {
      await this.ensureInstance(row, true);
    }
    console.log(`[ClusterManager] Initialized ${this.instances.size} WhatsApp line(s).`);
  }

  async ensureInstance(accountRow, autoStart = false) {
    const idx = accountRow.account_index;
    let inst = this.instances.get(idx);
    if (!inst) {
      if (this.instances.size >= MAX_CONCURRENT_ACCOUNTS) {
        throw new Error(`Maximum concurrent accounts (${MAX_CONCURRENT_ACCOUNTS}) reached`);
      }
      inst = new AccountInstance(accountRow, {
        onMessageUpsert: (instance, m) =>
          this.autoReplyEngine ? this.autoReplyEngine.handleIncoming(instance, m) : Promise.resolve(),
      });
      this.instances.set(idx, inst);
    } else {
      inst.tenantId = accountRow.tenant_id || null;
      inst.label = accountRow.label || inst.label;
      inst.restrictedUntil = accountRow.restricted_until || null;
    }

    if (autoStart && inst.status !== 'READY' && inst.status !== 'CONNECTING') {
      inst.start().catch((err) => console.error(`[Cluster] Start #${idx} failed:`, err.message));
    }
    return inst;
  }

  getInstance(accountIndex) {
    return this.instances.get(Number(accountIndex)) || null;
  }

  /**
   * Strict Isolation Rule:
   * - A line with tenant_id !== null is 100% EXCLUSIVE to that tenant.
   * - A tenant with dedicated lines uses its own READY lines first.
   * - Shared lines (tenant_id === null) are only used if tenant has no dedicated line or as shared pool for basic/starter.
   */
  async selectAccountForTenant(tenantId, requestedIndex = null) {
    const { data: accounts } = await supabase
      .from('cvisual_whatsapp_accounts')
      .select('*')
      .eq('is_enabled', true)
      .order('account_index', { ascending: true });

    if (!accounts || !accounts.length) return null;

    if (requestedIndex !== null && requestedIndex !== undefined) {
      const target = accounts.find((a) => a.account_index === Number(requestedIndex));
      if (!target) return null;
      if (target.tenant_id && target.tenant_id !== tenantId) {
        throw new Error(`Line #${requestedIndex} belongs exclusively to another tenant`);
      }
      const inst = this.getInstance(target.account_index);
      if (!inst || inst.status !== 'READY' || !inst.sock) return null;
      return { row: target, instance: inst };
    }

    // 1. Check if tenant has dedicated line(s) assigned
    const tenantDedicatedAll = tenantId ? accounts.filter((a) => a.tenant_id === tenantId) : [];
    if (tenantDedicatedAll.length > 0) {
      const dedicatedReady = tenantDedicatedAll.filter((a) => {
        const inst = this.getInstance(a.account_index);
        return inst?.status === 'READY' && inst?.sock;
      });
      if (dedicatedReady.length > 0) {
        const chosen = dedicatedReady[Math.floor(Math.random() * dedicatedReady.length)];
        return { row: chosen, instance: this.getInstance(chosen.account_index) };
      }
      // Strict Private Line isolation: never silently leak onto the shared pool if tenant's private line is offline
      return null;
    }

    // 2. Shared pool (tenant_id IS NULL) for tenants without dedicated lines
    const shared = accounts.filter((a) => {
      const inst = this.getInstance(a.account_index);
      return !a.tenant_id && inst?.status === 'READY' && inst?.sock;
    });
    if (shared.length > 0) {
      const chosen = shared[Math.floor(Math.random() * shared.length)];
      return { row: chosen, instance: this.getInstance(chosen.account_index) };
    }

    return null;
  }

  async removeInstance(accountIndex) {
    const idx = Number(accountIndex);
    const inst = this.instances.get(idx);
    if (inst) {
      try {
        await inst.stop();
      } catch (_) {}
      this.instances.delete(idx);
    }
  }

  async shutdownAll() {
    const promises = [];
    for (const inst of this.instances.values()) {
      promises.push(inst.stop());
    }
    await Promise.allSettled(promises);
  }
}

module.exports = { ClusterManager, MAX_CONCURRENT_ACCOUNTS };
