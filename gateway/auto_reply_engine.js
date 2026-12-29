'use strict';

const dns = require('dns').promises;
const net = require('net');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const { supabase } = require('./supabase_client');
const { formatJid, simulateHumanTyping } = require('./shield');

const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-3.5-flash-lite'];
const HUMAN_PAUSE_MS = 5 * 60 * 1000; // 5 minutes

function tenantHasAi(tenant) {
  if (!tenant) return false;
  const cfg = tenant.auto_reply_config || {};
  if (cfg.ai_allowed === false) return false;
  if (cfg.ai_allowed === true) return true;
  return tenant.plan_tier === 'pro' || tenant.plan_tier === 'enterprise';
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80') || low.startsWith('::ffff:127.');
}

async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL invalide (utilisez https://...)');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Seuls les liens http:// et https:// sont autorisés');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Adresse locale non autorisée');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Adresse IP privée non autorisée');
    return parsed.toString();
  }
  const resolved = await dns.lookup(host, { all: true });
  if (!resolved.length || resolved.some((r) => isPrivateIp(r.address))) {
    throw new Error('Hôte résolu vers une IP privée non autorisée');
  }
  return parsed.toString();
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseJsonArrayFromText(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const arr = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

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

  async getTenantConfig(tenantId, accountIndex = 0) {
    if (!tenantId) return null;
    const { data: tenant } = await supabase
      .from('cvisual_tenants')
      .select('id, name, plan_tier, auto_reply_config')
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
      .order('created_at', { ascending: false })
      .limit(80);

    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      planTier: tenant.plan_tier,
      aiAllowed: tenantHasAi(tenant),
      accountIndex,
      ...cfg,
      knowledgeBase: kbItems || [],
    };
  }

  buildSystemPrompt(cfg) {
    const biz = cfg.business_name || cfg.tenantName || "l'entreprise";
    const toneMap = {
      chaleureux: 'chaleureux, amical et proche du client',
      professionnel: 'professionnel, clair, précis et rassurant',
      commercial: 'dynamique, orienté vente et prise de rendez-vous',
      concis: 'très bref, direct et efficace (1 à 2 phrases max)',
    };
    const toneDesc = toneMap[cfg.tone] || 'chaleureux, naturel et professionnel';
    const langInstruction = cfg.language
      ? `Réponds principalement en ${cfg.language}, en t'adaptant à la langue du client (français, créole haïtien, anglais).`
      : `Adapte-toi automatiquement à la langue du client (français, créole haïtien ou anglais).`;

    const kbContext = cfg.knowledgeBase?.length
      ? '\n\nBase de connaissances mémorisée (produits, prix, services, règles exactes):\n' +
        cfg.knowledgeBase
          .map((item) => `- [${item.category}] ${item.title}${item.price ? ` (${item.price})` : ''}: ${item.content}`)
          .join('\n')
      : '';

    const basePrompt =
      cfg.system_prompt ||
      `Tu es un conseiller humain ${toneDesc} de ${biz} sur WhatsApp. ` +
        `Parle de façon naturelle, fluide et humaine (phrases courtes, comme une vraie personne qui écrit sur WhatsApp, sans jamais dire que tu es une IA ou un robot). ` +
        `Utilise exclusivement les informations et prix exacts de la base de connaissances ci-dessous; si une info manque, propose de vérifier avec un responsable.`;

    return (
      basePrompt +
      `\n${langInstruction}` +
      (cfg.booking_url ? `\nLien de réservation / commande : ${cfg.booking_url}` : '') +
      kbContext
    );
  }

  async callGemini(apiKey, systemPrompt, userText, imagePart = null, maxTokens = 550) {
    const key = apiKey || process.env.GEMINI_API_KEY;
    if (!key) return null;

    const parts = [{ text: userText }];
    if (imagePart && imagePart.base64) {
      parts.push({
        inline_data: {
          mime_type: imagePart.mimeType || 'image/jpeg',
          data: imagePart.base64,
        },
      });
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
            generationConfig: { temperature: 0.35, maxOutputTokens: maxTokens },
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

  async trainFromChat(tenantId, instruction) {
    const { data, error } = await supabase
      .from('cvisual_knowledge_base')
      .insert({
        tenant_id: tenantId,
        category: 'ai_training',
        title: `Instruction (${new Date().toLocaleDateString('fr-FR')})`,
        content: instruction,
      })
      .select('*')
      .single();
    if (error) throw new Error(error.message);

    const cfg = await this.getTenantConfig(tenantId, 0);
    const reply = await this.callGemini(
      cfg?.gemini_api_key,
      `Tu es l'assistant IA de ${cfg?.business_name || cfg?.tenantName || "l'entreprise"}. L'administrateur vient de t'apprendre une nouvelle règle ou information. Confirme brièvement (2 phrases max) que tu as bien mémorisé et résume ce que tu répondras aux clients.`,
      instruction,
      null,
      200
    );

    return {
      saved: data,
      ai_confirmation: reply || 'Information mémorisée dans votre base de connaissances IA.',
    };
  }

  async trainFromUrl(tenantId, rawUrl, note = '') {
    const safeUrl = await assertSafePublicUrl(rawUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let html = '';
    try {
      const res = await fetch(safeUrl, {
        signal: controller.signal,
        headers: { 'User-Agent': 'CVisualBot/1.0 (+https://cvisual.agency)' },
      });
      if (!res.ok) throw new Error(`Impossible de lire le lien (HTTP ${res.status})`);
      html = (await res.text()).slice(0, 150000);
    } finally {
      clearTimeout(timer);
    }

    const pageText = stripHtmlToText(html).slice(0, 14000);
    if (pageText.length < 20) {
      throw new Error('Aucun texte lisible trouvé sur cette page.');
    }

    const cfg = await this.getTenantConfig(tenantId, 0);
    const extractionPrompt =
      `Tu es un extracteur de connaissances commerciales pour ${cfg?.business_name || cfg?.tenantName || "l'entreprise"}. ` +
      `Analyse le contenu de cette page web et extrais les informations utiles pour un assistant WhatsApp (produits, services, prix exacts, horaires, adresse, contacts, FAQ). ` +
      `Réponds UNIQUEMENT avec un tableau JSON valide au format: [{"category":"product|pricing|faq|general","title":"...","price":"... ou null","content":"..."}]. Maximum 12 éléments concis.`;

    const aiRaw = await this.callGemini(
      cfg?.gemini_api_key,
      extractionPrompt,
      `URL: ${safeUrl}${note ? `\nNote admin: ${note}` : ''}\n\nContenu:\n${pageText}`,
      null,
      1200
    );

    const parsed = parseJsonArrayFromText(aiRaw);
    const hostname = new URL(safeUrl).hostname;
    const rows =
      parsed && parsed.length
        ? parsed.slice(0, 15).map((it) => ({
            tenant_id: tenantId,
            category: String(it.category || 'general').slice(0, 40),
            title: String(it.title || hostname).slice(0, 180),
            price: it.price ? String(it.price).slice(0, 80) : null,
            content: `${String(it.content || '').slice(0, 2000)} (Source: ${safeUrl})`,
          }))
        : [
            {
              tenant_id: tenantId,
              category: 'url',
              title: `Page web : ${hostname}`,
              price: null,
              content: `${note ? note + ' — ' : ''}${pageText.slice(0, 3500)} (Source: ${safeUrl})`,
            },
          ];

    const { data, error } = await supabase.from('cvisual_knowledge_base').insert(rows).select('*');
    if (error) throw new Error(error.message);

    return {
      added: data.length,
      items: data,
      ai_summary: `${data.length} information(s) extraite(s) et mémorisée(s) depuis ${hostname}.`,
    };
  }

  async trainFromImage(tenantId, { imageBase64, mimeType = 'image/jpeg', note = '' }) {
    if (!imageBase64) throw new Error('image_base64 est requis');
    const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '');
    if (cleanBase64.length > 14 * 1024 * 1024) {
      throw new Error('Image trop lourde (max ~10 Mo)');
    }

    const cfg = await this.getTenantConfig(tenantId, 0);
    const extractionPrompt =
      `Tu es un assistant Vision IA pour ${cfg?.business_name || cfg?.tenantName || "l'entreprise"}. ` +
      `Analyse attentivement cette image (menu, liste de prix, flyer, photo de produit ou catalogue). ` +
      `Extrais chaque produit/service, son prix exact, ses caractéristiques et toute règle/horaire visible. ` +
      `Réponds UNIQUEMENT avec un tableau JSON valide: [{"category":"product|pricing|faq|general","title":"...","price":"... ou null","content":"..."}]. Maximum 15 éléments.`;

    const aiRaw = await this.callGemini(
      cfg?.gemini_api_key,
      extractionPrompt,
      note ? `Contexte fourni par l'entreprise : ${note}` : 'Extrais tous les produits, prix et détails visibles sur cette photo.',
      { mimeType, base64: cleanBase64 },
      1400
    );

    if (!aiRaw) {
      throw new Error('Impossible d’analyser l’image (vérifiez GEMINI_API_KEY sur le serveur Gateway).');
    }

    const parsed = parseJsonArrayFromText(aiRaw);
    const rows =
      parsed && parsed.length
        ? parsed.slice(0, 15).map((it) => ({
            tenant_id: tenantId,
            category: String(it.category || 'product').slice(0, 40),
            title: String(it.title || 'Produit photo').slice(0, 180),
            price: it.price ? String(it.price).slice(0, 80) : null,
            content: String(it.content || '').slice(0, 2000),
          }))
        : [
            {
              tenant_id: tenantId,
              category: 'product',
              title: note ? `Photo : ${note.slice(0, 80)}` : `Analyse photo (${new Date().toLocaleDateString('fr-FR')})`,
              price: null,
              content: aiRaw.slice(0, 3000),
            },
          ];

    const { data, error } = await supabase.from('cvisual_knowledge_base').insert(rows).select('*');
    if (error) throw new Error(error.message);

    return {
      added: data.length,
      items: data,
      ai_summary: `${data.length} produit(s)/info(s) extrait(s) de la photo et mémorisé(s) par l'IA.`,
    };
  }

  async testReply(tenantId, message, imagePart = null) {
    const cfg = await this.getTenantConfig(tenantId, 0);
    if (!cfg) throw new Error('Tenant not found');
    const sysPrompt = this.buildSystemPrompt(cfg);
    const reply = await this.callGemini(cfg.gemini_api_key, sysPrompt, message, imagePart);
    return reply || '(Aucune réponse Gemini — vérifiez GEMINI_API_KEY)';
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
      if (!cfg || !cfg.enabled || !cfg.aiAllowed) continue;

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
        const sysPrompt = this.buildSystemPrompt(cfg);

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
          const ttsLang = cfg.language === 'en' ? 'en' : 'fr';
          const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${ttsLang}&q=${encodeURIComponent(replyText.slice(0, 200))}`;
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

module.exports = { AutoReplyEngine, tenantHasAi };
