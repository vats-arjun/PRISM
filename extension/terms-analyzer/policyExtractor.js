/**
 * policyExtractor.js
 * Discovers Terms & Conditions / Privacy Policy text or links from the active DOM,
 * and cleans HTML documents into readable text without executing scripts.
 */

const POLICY_LINK_KEYWORDS = [
  { type: 'privacy', regex: /\b(privacy\s*(policy|notice|statement)?|your privacy|data\s*(policy|protection))\b/i, priority: 3 },
  { type: 'terms', regex: /\b(terms\s*(of\s*(service|use)|&\s*conditions|and\s*conditions)?|user agreement|tos)\b/i, priority: 2 },
  { type: 'cookies', regex: /\b(cookie\s*(policy|notice))\b/i, priority: 1 }
];

const INLINE_POLICY_SELECTORS = [
  '[data-scopeguard-policy]',
  '.terms-content',
  '.privacy-policy',
  '.legal-text',
  '#terms',
  '#privacy',
  '[role="dialog"]',
  'main',
  'article'
];

const LEGAL_DENSITY_TERMS = [
  /\bcollect(?:s|ed|ing)?\b/i,
  /\bshare(?:s|d|ing)?\b/i,
  /\bthird[- ]part(?:y|ies)\b/i,
  /\bretain(?:s|ed)?\b|\bretention\b/i,
  /\bcookies?\b/i,
  /\bpersonal\s+(?:data|information)\b/i,
  /\blocation\b|\bgeolocation\b/i,
  /\badvertis(?:ing|ers?|ements?)\b/i,
  /\btrack(?:ing|ed)?\b/i,
  /\bdisclos(?:e|ed|ing)\b/i,
  /\bdelet(?:e|ion)\b|\bterminat(?:e|ion)\b/i
];

/**
 * Checks whether an inline block looks like actual policy text rather than
 * a short login banner saying "By continuing you agree to our Terms".
 * @param {string} text
 * @param {boolean} [hasExplicitMarker]
 * @returns {boolean}
 */
export function looksLikeActualPolicyText(text, hasExplicitMarker = false) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  if (hasExplicitMarker && clean.length >= 40) return true;
  if (clean.length < 260) return false;

  let hits = 0;
  for (const rx of LEGAL_DENSITY_TERMS) {
    if (rx.test(clean)) hits += 1;
  }
  return hits >= 3;
}

/**
 * Strips script/style/nav tags from raw HTML string and returns plain readable text.
 * Safe in both browser and Node environments.
 * @param {string} html
 * @returns {string}
 */
export function extractTextFromHtml(html) {
  if (!html || typeof html !== 'string') return '';

  // Remove script, style, noscript, svg, nav, header, footer blocks before text extraction
  let cleaned = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ')
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, ' ')
    .replace(/<nav\b[^<]*(?:(?!<\/nav>)<[^<]*)*<\/nav>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  cleaned = decodeBasicEntities(cleaned)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned;
}

function decodeBasicEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/**
 * Extracts basic site context from a DOM Document to help judge whether
 * requested permissions fit the site's stated purpose.
 * @param {Document} doc
 * @param {string} [pageUrl]
 * @returns {{ url: string, hostname: string, title: string, description: string, heading: string }}
 */
export function extractSiteContext(doc, pageUrl = '') {
  if (!doc) {
    return { url: pageUrl, hostname: safeHostname(pageUrl), title: '', description: '', heading: '' };
  }

  const title = (doc.title || '').trim();
  const metaDesc = doc.querySelector('meta[name="description"], meta[property="og:description"]');
  const description = (metaDesc?.getAttribute('content') || '').trim();
  const h1 = doc.querySelector('h1');
  const heading = (h1?.textContent || '').replace(/\s+/g, ' ').trim();
  const resolvedUrl = pageUrl || doc.location?.href || '';

  return {
    url: resolvedUrl,
    hostname: safeHostname(resolvedUrl),
    title,
    description,
    heading
  };
}

function safeHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Inspects the current DOM for:
 *  1) Whether the user is already viewing a legal policy / inline consent text
 *  2) Links to Terms & Conditions and Privacy Policies (prioritizing links near forms/checkboxes)
 * @param {Document} doc
 * @param {string} [baseUrl]
 * @returns {{
 *   inlineText: string,
 *   isPolicyPage: boolean,
 *   policyLinks: Array<{ url: string, label: string, type: string, nearForm: boolean, priority: number }>
 * }}
 */
export function discoverPolicyFromDocument(doc, baseUrl = '') {
  if (!doc) {
    return { inlineText: '', isPolicyPage: false, policyLinks: [] };
  }

  const pageUrl = baseUrl || doc.location?.href || '';
  const titleAndUrl = `${doc.title || ''} ${pageUrl}`;
  const isPolicyPage = /\b(privacy|terms|conditions|legal|policy|tos)\b/i.test(titleAndUrl);

  let inlineText = '';
  for (const selector of INLINE_POLICY_SELECTORS) {
    const el = doc.querySelector(selector);
    if (!el) continue;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const hasExplicitMarker = selector === '[data-scopeguard-policy]';
    if (looksLikeActualPolicyText(text, hasExplicitMarker)) {
      inlineText = (el.innerText || el.textContent || '').trim();
      break;
    }
  }

  // Fallback for dedicated policy pages where main/article wasn't used
  if (!inlineText && isPolicyPage && doc.body) {
    const bodyText = (doc.body.innerText || doc.body.textContent || '').trim();
    if (looksLikeActualPolicyText(bodyText, false)) {
      inlineText = bodyText;
    }
  }

  const links = Array.from(doc.querySelectorAll('a[href]'));
  const found = [];
  const seenUrls = new Set();

  for (const anchor of links) {
    const label = (anchor.textContent || anchor.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    const rawHref = anchor.getAttribute('href') || '';
    if (!rawHref || rawHref.startsWith('javascript:')) continue;

    let resolvedUrl = rawHref;
    try {
      resolvedUrl = new URL(rawHref, pageUrl || 'https://example.com').href;
    } catch {
      continue;
    }

    const match = POLICY_LINK_KEYWORDS.find(
      (kw) => kw.regex.test(label) || kw.regex.test(rawHref)
    );
    if (!match) continue;

    if (seenUrls.has(resolvedUrl)) continue;
    seenUrls.add(resolvedUrl);

    const nearForm = Boolean(anchor.closest('form, [role="dialog"], .signup, .login, .auth, .consent'));
    found.push({
      url: resolvedUrl,
      label: label || match.type,
      type: match.type,
      nearForm,
      priority: match.priority + (nearForm ? 3 : 0)
    });
  }

  found.sort((a, b) => b.priority - a.priority);

  return {
    inlineText,
    isPolicyPage,
    policyLinks: found.slice(0, 6)
  };
}
