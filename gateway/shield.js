'use strict';

const ZERO_WIDTH_CHARS = ['\u200B', '\u200C', '\u200D', '\uFEFF'];
const FAST_LANE_KINDS = new Set(['receipt', 'welcome', 'otp', 'test', 'manual_direct']);
const IMMEDIATE_KINDS = new Set(['otp', 'test']);
const JL_FITNESS_GYM_ID = '6ed6093d-557d-4bb9-b3ba-f55fedcf65b3';

function parseSpintax(text) {
  if (!text || typeof text !== 'string') return text;
  let result = text;
  const regex = /\{([^{}]+)\}/g;
  while (regex.test(result)) {
    result = result.replace(regex, (_, group) => {
      const options = group.split('|');
      return options[Math.floor(Math.random() * options.length)];
    });
  }
  return result;
}

function injectInvisibleFingerprint(text) {
  if (!text) return text;
  const count = 2 + Math.floor(Math.random() * 3);
  let suffix = '';
  for (let i = 0; i < count; i++) {
    suffix += ZERO_WIDTH_CHARS[Math.floor(Math.random() * ZERO_WIDTH_CHARS.length)];
  }
  return `${text}${suffix}`;
}

/**
 * SecurGYM JL Fitness Rule:
 * Strip any https://securgym.com/m/... member portal links if gym_id matches or text mentions JL FITNESS.
 */
function applySecurGymJlFitnessRule(text, metadata = {}) {
  if (!text) return text;
  const isJlFitness =
    metadata?.gym_id === JL_FITNESS_GYM_ID ||
    /jl\s*fitness/i.test(text);

  if (!isJlFitness) return text;
  return text.replace(/https?:\/\/securgym\.com\/m\/[^\s)]+/gi, '').replace(/\n{3,}/g, '\n\n').trim();
}

function prepareOutgoingMessage(rawText, kind = 'manual', metadata = {}) {
  let text = applySecurGymJlFitnessRule(rawText, metadata);
  if (!FAST_LANE_KINDS.has(kind)) {
    text = parseSpintax(text);
  }
  if (!IMMEDIATE_KINDS.has(kind)) {
    text = injectInvisibleFingerprint(text);
  }
  return text;
}

async function simulateHumanTyping(sock, jid) {
  try {
    await sock.sendPresenceUpdate('composing', jid);
    const delay = 2000 + Math.floor(Math.random() * 2000); // 2-4 seconds
    await new Promise((r) => setTimeout(r, delay));
    await sock.sendPresenceUpdate('paused', jid);
  } catch (_) {}
}

function formatJid(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) throw new Error('Invalid phone number');
  return `${digits}@s.whatsapp.net`;
}

module.exports = {
  FAST_LANE_KINDS,
  IMMEDIATE_KINDS,
  parseSpintax,
  injectInvisibleFingerprint,
  applySecurGymJlFitnessRule,
  prepareOutgoingMessage,
  simulateHumanTyping,
  formatJid,
};
