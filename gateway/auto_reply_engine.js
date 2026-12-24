'use strict';

const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const { supabase } = require('./supabase_client');
const { formatJid, simulateHumanTyping } = require('./shield');

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const HUMAN_PAUSE_MS = 5 * 60 * 1000; // 5 minutes

class AutoReplyEngine {
  constructor() {
    this.botSentMessageIds = new Set();
    this.humanPausedUntil = new Map(); // `${accountIndex}:${remoteJid}` -> timestamp
  }

  trackBotMessage(msgId) {
    if (!msgId) return;
    this.botSentMessageIds.add(msgId);
    if (this.botSentMessageIds.size > 5000) {
      const first = this.botSentMessageIds.values().next().value;
      this.botSentMessageIds.delete(first);
    }
  }

  async getTenantConfig(tenantId, accountIndex) {
    if (!tenantId) return null;
    const { data: tenant } = await supabase
      .from('cvisual_tenants')
      .select('id, name, auto_reply_config')
      .eq('id', tenantId)
      .single();

    if (!tenant) return null;
    const cfg = tenant.auto_reply_config || {};

    // Load knowledge base items for this tenant (products, prices, FAQ)
    const { data: kbItems } = await supabase
      .from('cvisual_knowledge_base')
      .select('category, title, content, price')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
      .limit(50);

    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      accountIndex,
      ...cfg,
      knowledgeBase: kbItems || [],
    };
  }

  async callGemini(apiKey, systemPrompt, userText, imagePart = null) {
    const key = apiKey || process.env.GEMINI_API_KEY;
    if (!key) return null;

    const parts = [{ text: userText }];
    if (imagePart) {
      parts.push({ inline_data: { mime_type: imagePart.mimeType, data: imagePart.base64 } });
    }

    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 450 },
          }),
        });
        if (!res.ok) continue;
        const json = await res.json();
        const reply = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (reply) return reply.trim();
      } catch (_) {}
    }
    return null;
  }

  async handleIncoming(instance, upsertEvent) {
    if (upsertEvent?.type !== 'notify') return;
    const messages = upsertEvent.messages || [];

    for (const msg of messages) {
      const remoteJid = msg?.key?.remoteJid || '';
      if (!remoteJid) continue;

      // Ignore groups, newsletters, and status broadcasts
      if (
        remoteJid.endsWith('@g.us') ||
        remoteJid.endsWith('@newsletter') ||
        remoteJid === 'status@broadcast'
      ) {
        continue;
      }

      const pauseKey = `${instance.accountIndex}:${remoteJid}`;

      // Human takeover detection
      if (msg.key.fromMe) {
        if (!this.botSentMessageIds.has(msg.key.id)) {
          this.humanPausedUntil.set(pauseKey, Date.now() + HUMAN_PAUSE_MS);
        }
        continue;
      }

      // Check if AI is paused due to human takeover
      const pausedUntil = this.humanPausedUntil.get(pauseKey) || 0;
      if (Date.now() < pausedUntil) continue;

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        '';

      const isAudio = Boolean(msg.message?.audioMessage);
      const isImage = Boolean(msg.message?.imageMessage);
      if (!text && !isAudio && !isImage) continue;

      const cfg = await this.getTenantConfig(instance.tenantId, instance.accountIndex);
      if (!cfg || !cfg.enabled) continue;

      const lowerText = text.toLowerCase();
      const keywords = Array.isArray(cfg.booking_keywords)
        ? cfg.booking_keywords
        : ['randevou', 'rdv', 'rezerve', 'reserv', 'prix', 'pale ak moun', 'humain'];

      const matchedKeyword = keywords.find((kw) => lowerText.includes(String(kw).toLowerCase()));

      // Send instant alert to alert_phone if booking/human keyword matched
      if (matchedKeyword && cfg.alert_phone) {
        try {
          const alertJid = formatJid(cfg.alert_phone);
          const clientPhone = remoteJid.split('@')[0];
          const alertText = `🔔 *Alerte ${cfg.business_name || cfg.tenantName}*\nClient: +${clientPhone}\nMot-clé: "${matchedKeyword}"\nMessage: ${text || '[Message vocal]'}`;
          const alertSent = await instance.sock.sendMessage(alertJid, { text: alertText });
          this.trackBotMessage(alertSent?.key?.id);
        } catch (_) {}
      }

      let replyText = '';

      if (cfg.use_ai) {
        const kbContext = cfg.knowledgeBase.length
          ? '\n\nBase de connaissances (produits, prix, infos exactes):\n' +
            cfg.knowledgeBase
              .map((item) => `- [${item.category}] ${item.title}${item.price ? ` (${item.price})` : ''}: ${item.content}`)
              .join('\n')
          : '';

        const sysPrompt =
          (cfg.system_prompt ||
            `Tu es un conseiller humain chaleureux et professionnel de ${cfg.business_name || cfg.tenantName} sur WhatsApp. ` +
            `Parle de façon naturelle, fluide et humaine (phrases courtes, ton amical et direct, comme une vraie personne qui écrit sur WhatsApp, sans jamais dire que tu es une IA ou un robot).`) +
          (cfg.booking_url ? `\nLien de réservation: ${cfg.booking_url}` : '') +
          kbContext;

        let imagePart = null;
        if (isImage) {
          try {
            const imgBuf = await downloadMediaMessage(msg, 'buffer', {});
            imagePart = {
              mimeType: msg.message.imageMessage.mimetype || 'image/jpeg',
              base64: imgBuf.toString('base64'),
            };
          } catch (_) {}
        }

        const userPrompt = isAudio
          ? '[Le client a envoyé une note vocale WhatsApp. Réponds poliment en lui demandant de préciser sa demande par écrit ou propose-lui de parler à un agent.]'
          : isImage
          ? (text || 'Le client a envoyé cette photo. Identifie le produit ou la demande sur l’image et vérifie s’il correspond à un produit/service de notre base de connaissances (avec son prix si disponible).')
          : text;

        replyText = await this.callGemini(cfg.gemini_api_key, sysPrompt, userPrompt, imagePart);
      }

      if (!replyText) {
        if (matchedKeyword && cfg.booking_reply) {
          replyText = cfg.booking_reply;
        } else if (cfg.general_reply) {
          replyText = cfg.general_reply;
        }
      }

      if (!replyText) continue;

      await simulateHumanTyping(instance.sock, remoteJid);
      if (isAudio || cfg.voice_reply) {
        try {
          const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=fr&q=${encodeURIComponent(replyText.slice(0, 200))}`;
          const audioRes = await fetch(ttsUrl);
          if (audioRes.ok) {
            const audioBuf = Buffer.from(await audioRes.arrayBuffer());
            await instance.sock.sendPresenceUpdate('recording', remoteJid);
            await new Promise((r) => setTimeout(r, 1500));
            const sentVoice = await instance.sock.sendMessage(remoteJid, {
              audio: audioBuf,
              mimetype: 'audio/mpeg',
              ptt: false,
            });
            this.trackBotMessage(sentVoice?.key?.id);
            continue;
          }
        } catch (_) {}
      }
      const sent = await instance.sock.sendMessage(remoteJid, { text: replyText });
      this.trackBotMessage(sent?.key?.id);
    }
  }
}

module.exports = { AutoReplyEngine };
