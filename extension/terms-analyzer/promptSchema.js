/**
 * promptSchema.js
 * Builds the LLM prompt & JSON schema for concise Terms & Conditions analysis,
 * and validates/normalizes both AI and local outputs for accuracy and brevity.
 */

const GENERIC_FLUFF_PATTERNS = [
  /^this website collects and processes your personal information\.?$/i,
  /^we collect (?:personal )?information to provide and improve our services\.?$/i,
  /^the website uses your data in accordance with its privacy policy\.?$/i
];

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'for', 'with', 'in', 'on', 'at', 'by',
  'your', 'you', 'may', 'can', 'be', 'is', 'are', 'that', 'this', 'from', 'it', 'its',
  'website', 'site', 'service', 'information', 'data'
]);

export const SYSTEM_PROMPT = `You are ScopeGuard's Terms & Conditions clarity assistant.
Your job is NOT to summarize the whole legal document. Tell an ordinary user in the fewest possible words what access or permissions they are giving and what happens to their data.

STRICT RULES:
1. Every "user_is_agreeing_to" item MUST be 5 to 15 words in plain, everyday English. No legal jargon.
2. Never write generic filler like "This website collects and processes your personal information."
3. State specifically WHAT is collected, HOW it is used, and WHO it is shared with.
4. Only include conditions grounded in the provided text. Include a verbatim "source_quote" from the text for every condition.
5. Distinguish explicitly stated practices ("explicit"), reasonably implied practices ("implied"), and unclear/unstated practices ("uncertain").
6. Never invent permissions, sharing, or risks. If the policy does not say data is shared, do not claim it is shared.
7. Do not label a site malicious, give legal advice, or claim a clause is illegal.
8. If a condition matches the site's stated purpose, explain it neutrally.
9. "what_should_you_know" must have 0 to 2 short sentences highlighting ONLY notable concerns or purpose mismatches, and MUST NOT repeat the bullets in "conditions".
10. Show only the 3 to 6 most important conditions.`;

/**
 * Builds the prompt sent to an LLM (e.g., Gemini generateContent).
 * @param {string} condensedPolicyText
 * @param {{ hostname?: string, title?: string, description?: string }} siteContext
 * @returns {{ systemInstruction: string, userPrompt: string }}
 */
export function buildAnalysisPrompt(condensedPolicyText, siteContext = {}) {
  const siteSummary = [
    siteContext.hostname ? `Domain: ${siteContext.hostname}` : '',
    siteContext.title ? `Page Title: ${siteContext.title}` : '',
    siteContext.description ? `Site Description: ${siteContext.description}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const userPrompt = `Analyze the following legal clauses for this website.

SITE CONTEXT:
${siteSummary || 'Unknown website purpose'}

EXTRACTED LEGAL CLAUSES:
"""
${condensedPolicyText.slice(0, 12000)}
"""

Return ONLY valid JSON matching this structure:
{
  "status": "ok" | "partial" | "unavailable",
  "site_purpose": "short description of what the site appears to do",
  "conditions": [
    {
      "category": "Location | Data sharing | Tracking | Data retention | Personal info | Permissions | User rights",
      "user_is_agreeing_to": "5-15 words in simple English",
      "why_it_matters": "short reason why it matters or matches service",
      "certainty": "explicit" | "implied" | "uncertain",
      "severity": "neutral" | "noteworthy" | "high",
      "source_quote": "short exact excerpt from the provided legal clauses"
    }
  ],
  "what_should_you_know": [
    "short non-repetitive sentence only for notable points"
  ],
  "missing_or_unclear": [
    "important detail that the policy does not specify"
  ]
}`;

  return {
    systemInstruction: SYSTEM_PROMPT,
    userPrompt
  };
}

function normalizeWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function contentTokens(text) {
  return normalizeWhitespace(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t));
}

/**
 * Enforces 5-15 word conciseness cleanly without cutting mid-word.
 * @param {string} sentence
 * @returns {string}
 */
export function enforceWordLimit(sentence, maxWords = 15) {
  const clean = normalizeWhitespace(sentence);
  if (!clean) return '';

  const words = clean.split(' ');
  if (words.length <= maxWords) {
    return /[.!?]$/.test(clean) ? clean : `${clean}.`;
  }

  const trimmed = words.slice(0, maxWords).join(' ').replace(/[,;:\-]+$/, '');
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Verifies that a condition's quote is grounded in the actual extracted policy text.
 * @param {string} quote
 * @param {string} sourceText
 * @returns {boolean}
 */
export function isQuoteGrounded(quote, sourceText) {
  const normSource = normalizeWhitespace(sourceText).toLowerCase();
  const normQuote = normalizeWhitespace(quote).toLowerCase().replace(/\.{3}$/, '');
  if (!normSource || !normQuote) return false;

  if (normQuote.length >= 16 && normSource.includes(normQuote.slice(0, 40))) {
    return true;
  }

  const tokens = contentTokens(normQuote);
  if (tokens.length === 0) return false;
  const matched = tokens.filter((t) => normSource.includes(t));
  return matched.length >= Math.min(3, tokens.length) && matched.length / tokens.length >= 0.6;
}

function isTooSimilar(textA, textB) {
  const a = new Set(contentTokens(textA));
  const b = new Set(contentTokens(textB));
  if (a.size === 0 || b.size === 0) return false;

  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) overlap += 1;
  }
  return overlap / Math.min(a.size, b.size) >= 0.75;
}

/**
 * Validates, grounds, deduplicates, and normalizes raw analysis output.
 * @param {object} rawResult
 * @param {string} sourceText
 * @param {{ status?: string }} [fallbackCompleteness]
 */
export function normalizeAnalysisResult(rawResult, sourceText = '', fallbackCompleteness = {}) {
  const status = ['ok', 'partial', 'unavailable'].includes(rawResult?.status)
    ? rawResult.status
    : (fallbackCompleteness.status || 'ok');

  const rawConditions = Array.isArray(rawResult?.conditions) ? rawResult.conditions : [];
  const cleanConditions = [];
  const seenBullets = new Set();

  for (const item of rawConditions) {
    const category = normalizeWhitespace(item?.category || 'Privacy');
    const summary = enforceWordLimit(item?.user_is_agreeing_to || '');
    const wordCount = summary.split(/\s+/).filter(Boolean).length;

    if (!summary || wordCount < 4) continue;
    if (GENERIC_FLUFF_PATTERNS.some((rx) => rx.test(summary))) continue;

    // Require grounding when sourceText is available
    if (sourceText && item?.source_quote && !isQuoteGrounded(item.source_quote, sourceText)) {
      continue;
    }

    const dedupeKey = `${category.toLowerCase()}:${summary.toLowerCase()}`;
    if (seenBullets.has(dedupeKey)) continue;
    seenBullets.add(dedupeKey);

    cleanConditions.push({
      category,
      user_is_agreeing_to: summary,
      why_it_matters: normalizeWhitespace(item?.why_it_matters || ''),
      certainty: ['explicit', 'implied', 'uncertain'].includes(item?.certainty)
        ? item.certainty
        : 'explicit',
      severity: ['neutral', 'noteworthy', 'high'].includes(item?.severity)
        ? item.severity
        : 'neutral',
      source_quote: normalizeWhitespace(item?.source_quote || '')
    });

    if (cleanConditions.length >= 6) break;
  }

  const rawNotes = Array.isArray(rawResult?.what_should_you_know) ? rawResult.what_should_you_know : [];
  const cleanNotes = [];
  for (const note of rawNotes) {
    const normalized = enforceWordLimit(note, 22);
    if (!normalized) continue;
    const repeatsCondition = cleanConditions.some((c) => isTooSimilar(normalized, c.user_is_agreeing_to));
    if (repeatsCondition) continue;
    if (cleanNotes.some((existing) => isTooSimilar(normalized, existing))) continue;
    cleanNotes.push(normalized);
    if (cleanNotes.length >= 2) break;
  }

  const rawMissing = Array.isArray(rawResult?.missing_or_unclear) ? rawResult.missing_or_unclear : [];
  const cleanMissing = rawMissing
    .map((m) => normalizeWhitespace(m))
    .filter(Boolean)
    .slice(0, 2);

  return {
    status,
    site_purpose: normalizeWhitespace(rawResult?.site_purpose || ''),
    conditions: cleanConditions,
    what_should_you_know: cleanNotes,
    missing_or_unclear: cleanMissing
  };
}
