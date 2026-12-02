/**
 * Deterministic language detection: keyword markers, no LLM cost.
 * Moved unchanged from ./language-policy (which re-exports it) so the flow
 * executor can use it without depending on the entitlement module.
 */
import { normalizeInboundCommand } from './inbound-command-normalization';

/** Deterministic language markers — no LLM needed */
const LANGUAGE_MARKERS: Record<string, RegExp[]> = {
  pcm: [
    /\b(abeg|wetin|dey|sef|sha|joor|wahala|bros|oga|shey|abi|dis|dat|nor|una|dem|im|e\s+be|no\s+vex|i\s+wan|make\s+i)\b/i,
  ],
  yo: [
    /\b(bawo|eku|ekaaro|ekale|ekasan|pele|jowo|omo)\b/i,
    /\bmo\s+(fe|nilo)\b/i,
    /\be\s+jowo\b/i,
  ],
  ha: [
    /\b(sannu|ina|yaya|barka|nagode|aboki)\b/i,
    /\bina\s+(son|so)\b/i,
  ],
  ig: [
    /\b(kedu|biko|ndewo|nnoo|daalu|nwanne)\b/i,
    /\bachoro\s+m\b/i,
  ],
  tw: [
    /\b(maakye|maaha|meda|wo\s+ho|mepa)\b/i,
    /\bmepe\s+se\b/i,
  ],
  fr: [/\b(bonjour|merci|oui|s'il\s+vous|bonsoir|salut|je\s+veux|comment)\b/i],
  es: [/\b(hola|gracias|por\s+favor|buenos|quiero|necesito|reservar)\b/i],
};

/**
 * Fast deterministic language detection — no LLM cost.
 * Returns detected language code, or null if uncertain.
 * Does NOT default to 'en' — caller must handle uncertainty.
 */
export function detectLanguageDeterministic(text: string): string | null {
  // Shared Slice 2 normalization is recognition-only; callers retain the raw
  // message for merchant/entity matching and display.
  const normalized = normalizeInboundCommand(text);

  // Check distinct non-Pidgin languages before Pidgin. Pidgin deliberately
  // contains English-like/West-African markers such as "una" that can collide
  // with ordinary Spanish words ("una"). A strong language marker wins first.
  const detectionOrder = ['yo', 'ha', 'ig', 'tw', 'fr', 'es', 'pcm'];
  for (const lang of detectionOrder) {
    const patterns = LANGUAGE_MARKERS[lang] || [];
    if (patterns.some(p => p.test(normalized))) return lang;
  }
  // No non-English markers found. Could be English or unrecognized.
  // Do NOT assume ASCII = English. Return null for uncertain.
  // Callers handle uncertainty per tier policy.
  return null;
}
