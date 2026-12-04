/**
 * termsCard.js
 * Minimal, user-friendly UI renderer for ScopeGuard's Terms & Conditions Analyzer.
 * Displays strictly:
 *   1. What you're agreeing to
 *   2. What should you know?
 *   3. Your choice (Continue / Go back)
 * Plus saved-session indicator and manual Refresh / Retry action.
 */

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Renders the analysis result into a container element and wires user choice callbacks.
 * @param {HTMLElement} container
 * @param {object} analysis
 * @param {{
 *   siteLabel?: string,
 *   policyUrl?: string,
 *   fromCache?: boolean,
 *   onContinue?: () => void,
 *   onGoBack?: () => void,
 *   onRefresh?: () => void
 * }} [options]
 */
export function renderTermsCard(container, analysis, options = {}) {
  if (!container) return;

  const siteLabel = options.siteLabel || analysis?.site_purpose || 'This website';
  const status = analysis?.status || 'unavailable';
  const fromCache = Boolean(options.fromCache || analysis?.fromCache);
  const conditions = Array.isArray(analysis?.conditions) ? analysis.conditions : [];
  const notes = Array.isArray(analysis?.what_should_you_know) ? analysis.what_should_you_know : [];
  const missing = Array.isArray(analysis?.missing_or_unclear) ? analysis.missing_or_unclear : [];

  const statusText =
    status === 'unavailable'
      ? 'Policy unavailable'
      : status === 'partial'
        ? 'Partial policy'
        : analysis?.mode === 'ai'
          ? 'AI clarity brief'
          : 'Instant brief';

  const savedBadgeHtml = fromCache
    ? `<div class="sg-saved-banner" data-sg-saved="true">Using saved analysis</div>`
    : '';

  const bulletsHtml =
    conditions.length > 0
      ? `<ul class="sg-terms-list">
          ${conditions
            .map((item) => {
              const dotClass =
                item.severity === 'high'
                  ? 'sg-dot-high'
                  : item.severity === 'noteworthy'
                    ? 'sg-dot-warn'
                    : 'sg-dot-neutral';
              const uncertainTag =
                item.certainty === 'uncertain'
                  ? '<span class="sg-tag-unclear">Unclear</span>'
                  : '';
              return `<li class="sg-terms-item">
                <span class="sg-dot ${dotClass}" aria-hidden="true"></span>
                <span><strong>${escapeHtml(item.category)}:</strong> ${escapeHtml(item.user_is_agreeing_to)} ${uncertainTag}</span>
              </li>`;
            })
            .join('')}
        </ul>`
      : `<p class="sg-empty-state">${escapeHtml(
          missing[0] || 'No clear Terms & Conditions or Privacy Policy text could be found on this page.'
        )}</p>`;

  const highlightText =
    notes.length > 0
      ? notes.map((n) => `<p class="sg-know-text">${escapeHtml(n)}</p>`).join('')
      : status === 'unavailable'
        ? `<p class="sg-know-text">You may want to check the site's privacy page before sharing personal details.</p>`
        : missing.length > 0
          ? `<p class="sg-know-text">${escapeHtml(missing[0])}</p>`
          : `<p class="sg-know-text sg-know-calm">No unusual practices stood out beyond what is listed above.</p>`;

  const policyLinkHtml = options.policyUrl
    ? `<a class="sg-source-link" href="${escapeHtml(options.policyUrl)}" target="_blank" rel="noopener noreferrer">View full policy</a>`
    : '<span></span>';

  const refreshLabel = status === 'unavailable' || status === 'partial' ? 'Retry analysis' : 'Refresh Analysis';
  const refreshBtnHtml =
    typeof options.onRefresh === 'function'
      ? `<button type="button" class="sg-refresh-btn" data-sg-action="refresh">${refreshLabel}</button>`
      : '';

  container.innerHTML = `
    <div class="sg-card" role="region" aria-label="ScopeGuard Terms Summary">
      <header class="sg-header">
        <div class="sg-brand">
          <span class="sg-shield" aria-hidden="true">🛡️</span>
          <div>
            <div class="sg-title">ScopeGuard</div>
            <div class="sg-subtitle">${escapeHtml(siteLabel)}</div>
          </div>
        </div>
        <span class="sg-pill sg-pill-${escapeHtml(status)}">${escapeHtml(statusText)}</span>
      </header>
      ${savedBadgeHtml}

      <section class="sg-section">
        <h2 class="sg-heading">What you're agreeing to</h2>
        ${bulletsHtml}
      </section>

      <section class="sg-section sg-know-box">
        <h2 class="sg-heading">What should you know?</h2>
        ${highlightText}
      </section>

      <section class="sg-section sg-choice-section">
        <h2 class="sg-heading">Your choice</h2>
        <div class="sg-actions">
          <button type="button" class="sg-btn sg-btn-secondary" data-sg-action="back">Go back</button>
          <button type="button" class="sg-btn sg-btn-primary" data-sg-action="continue">Continue</button>
        </div>
        <div class="sg-meta-row">
          ${policyLinkHtml}
          ${refreshBtnHtml}
        </div>
      </section>
    </div>
  `;

  const backBtn = container.querySelector('[data-sg-action="back"]');
  const continueBtn = container.querySelector('[data-sg-action="continue"]');
  const refreshBtn = container.querySelector('[data-sg-action="refresh"]');

  if (backBtn && typeof options.onGoBack === 'function') {
    backBtn.addEventListener('click', options.onGoBack);
  }
  if (continueBtn && typeof options.onContinue === 'function') {
    continueBtn.addEventListener('click', options.onContinue);
  }
  if (refreshBtn && typeof options.onRefresh === 'function') {
    refreshBtn.addEventListener('click', options.onRefresh);
  }
}
