/**
 * integration.js
 * Drop-in integration facade for embedding the Terms & Conditions Analyzer
 * into an existing ScopeGuard Chrome extension without modifying core modules.
 */

import { analyzePolicy } from './termsAnalyzer.js';
import { filterRelevantClauses } from './clauseFilter.js';
import {
  discoverPolicyFromDocument,
  extractSiteContext,
  extractTextFromHtml
} from './policyExtractor.js';
import { renderTermsCard } from './termsCard.js';

/**
 * Creates a self-contained Terms Analyzer module instance.
 * @param {{
 *   getApiKey?: () => Promise<string>,
 *   fetchUrlText?: (url: string) => Promise<string>
 * }} [adapters]
 */
export function createTermsAnalyzerModule(adapters = {}) {
  return {
    /**
     * Analyzes raw legal text directly.
     */
    async analyzeText(text, siteContext = {}) {
      const apiKey = adapters.getApiKey ? await adapters.getApiKey() : '';
      return analyzePolicy({
        text,
        siteContext,
        apiConfig: apiKey ? { apiKey } : {}
      });
    },

    /**
     * Discovers policy text/links from a DOM Document, fetches a linked policy if needed,
     * and returns the structured brief + resolved policy URL.
     */
    async analyzeDocument(doc, pageUrl = '') {
      const siteContext = extractSiteContext(doc, pageUrl);
      const discovered = discoverPolicyFromDocument(doc, pageUrl);

      let policyText = discovered.inlineText;
      let policyUrl = discovered.policyLinks[0]?.url || pageUrl;
      const inlineHasClauses = filterRelevantClauses(policyText).clauses.length >= 1;

      if ((!policyText || !inlineHasClauses) && discovered.policyLinks.length > 0 && adapters.fetchUrlText) {
        for (const link of discovered.policyLinks) {
          try {
            const htmlOrText = await adapters.fetchUrlText(link.url);
            const cleaned = /<\/?[a-z][\s\S]*>/i.test(htmlOrText)
              ? extractTextFromHtml(htmlOrText)
              : htmlOrText;
            if (cleaned && filterRelevantClauses(cleaned).clauses.length >= 1) {
              policyText = cleaned;
              policyUrl = link.url;
              break;
            }
          } catch {
            // Try next discovered policy link
          }
        }
      }

      const analysis = await this.analyzeText(policyText, siteContext);
      return {
        analysis,
        policyUrl,
        discoveredLinks: discovered.policyLinks,
        siteContext
      };
    },

    renderCard: renderTermsCard
  };
}
