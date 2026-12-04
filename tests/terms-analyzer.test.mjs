import test from 'node:test';
import assert from 'node:assert/strict';

import { filterRelevantClauses, assessPolicyCompleteness } from '../extension/terms-analyzer/clauseFilter.js';
import { extractTextFromHtml, looksLikeActualPolicyText } from '../extension/terms-analyzer/policyExtractor.js';
import { enforceWordLimit, isQuoteGrounded, normalizeAnalysisResult } from '../extension/terms-analyzer/promptSchema.js';
import { analyzePolicy } from '../extension/terms-analyzer/termsAnalyzer.js';
import { createTermsAnalyzerModule } from '../extension/terms-analyzer/integration.js';
import {
  buildSessionCacheKey,
  createSessionPolicyCache,
  isVerifiedCacheablePayload,
  normalizePolicyUrl
} from '../extension/terms-analyzer/sessionCache.js';

test('analyzes prompt example concisely without repeating bullets in What should you know', async () => {
  const samplePolicy =
    'We may collect precise geolocation information and share it with selected third-party advertising partners to provide personalized advertising. ' +
    'We may retain certain information after account termination where required for legitimate business purposes.';

  const result = await analyzePolicy({
    text: samplePolicy,
    siteContext: {
      hostname: 'breezeweather.example',
      title: 'BreezeWeather — Local Weather Forecast',
      description: 'Local weather alerts and temperature forecast.'
    }
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.mode, 'local');
  assert.ok(result.conditions.length >= 2);

  for (const cond of result.conditions) {
    const words = cond.user_is_agreeing_to.split(/\s+/).filter(Boolean);
    assert.ok(words.length >= 5 && words.length <= 15, `Expected 5-15 words, got: "${cond.user_is_agreeing_to}"`);
  }

  const categories = result.conditions.map((c) => c.category);
  assert.ok(categories.includes('Location'));
  assert.ok(categories.includes('Data retention'));
  assert.ok(result.what_should_you_know.length >= 1);
  assert.match(result.what_should_you_know[0], /advertising/i);
});

test('handles routine ecommerce shipping policy neutrally without inventing concerns', async () => {
  const shopPolicy =
    'We collect your shipping address and payment details to deliver your order. ' +
    'We do not sell your personal information to third parties. ' +
    'We retain transaction records for seven years as required for tax reporting.';

  const result = await analyzePolicy({
    text: shopPolicy,
    siteContext: {
      hostname: 'quickcart.example',
      title: 'QuickCart Online Store',
      description: 'Shop household goods with fast home delivery.'
    }
  });

  assert.equal(result.status, 'ok');
  const personal = result.conditions.find((c) => c.category === 'Personal info');
  const sharing = result.conditions.find((c) => c.category === 'Data sharing');
  assert.ok(personal);
  assert.equal(personal.severity, 'neutral');
  assert.ok(sharing);
  assert.match(sharing.user_is_agreeing_to, /does not sell/i);
  assert.equal(result.what_should_you_know.length, 0);
});

test('returns unavailable when policy is empty or too short without inventing practices', async () => {
  const emptyResult = await analyzePolicy({ text: '' });
  assert.equal(emptyResult.status, 'unavailable');
  assert.equal(emptyResult.conditions.length, 0);

  const tinyResult = await analyzePolicy({ text: 'Welcome to our app.' });
  assert.equal(tinyResult.status, 'unavailable');
  assert.equal(tinyResult.conditions.length, 0);
});

test('filters generic fluff and ungrounded hallucinated AI claims', () => {
  const sourceText =
    'We use cookies to remember your language preferences and store your email address for login.';

  const rawAiOutput = {
    status: 'ok',
    site_purpose: 'Notes app',
    conditions: [
      {
        category: 'Personal info',
        user_is_agreeing_to: 'This website collects and processes your personal information.',
        certainty: 'explicit',
        severity: 'neutral',
        source_quote: 'store your email address for login'
      },
      {
        category: 'Permissions',
        user_is_agreeing_to: 'The website accesses your camera and microphone in the background.',
        certainty: 'explicit',
        severity: 'high',
        source_quote: 'We access your camera and microphone continuously'
      },
      {
        category: 'Tracking',
        user_is_agreeing_to: 'Cookies remember your language settings during visits.',
        certainty: 'explicit',
        severity: 'neutral',
        source_quote: 'We use cookies to remember your language preferences'
      }
    ],
    what_should_you_know: [
      'Cookies remember your language settings during visits.'
    ]
  };

  const normalized = normalizeAnalysisResult(rawAiOutput, sourceText);
  assert.equal(normalized.conditions.length, 1);
  assert.equal(normalized.conditions[0].category, 'Tracking');
  // Duplicate note matching the condition bullet should be removed
  assert.equal(normalized.what_should_you_know.length, 0);
});

test('uses AI response when valid Gemini output is provided and falls back on API error', async () => {
  const policyText =
    'We collect your contact list when you connect social sync and share analytics with ad networks. ' +
    'We keep account backups for 90 days after deletion.';

  const mockSuccessFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  status: 'ok',
                  site_purpose: 'Utility app',
                  conditions: [
                    {
                      category: 'Permissions',
                      user_is_agreeing_to: 'The app collects your contact list when social sync is enabled.',
                      why_it_matters: 'Exposes friends and contacts.',
                      certainty: 'explicit',
                      severity: 'noteworthy',
                      source_quote: 'We collect your contact list when you connect social sync'
                    },
                    {
                      category: 'Data sharing',
                      user_is_agreeing_to: 'Usage analytics may be shared with outside advertising networks.',
                      why_it_matters: 'Third parties receive activity data.',
                      certainty: 'explicit',
                      severity: 'high',
                      source_quote: 'share analytics with ad networks'
                    }
                  ],
                  what_should_you_know: [
                    'A utility app rarely needs your contact list unless you choose social features.'
                  ],
                  missing_or_unclear: []
                })
              }
            ]
          }
        }
      ]
    })
  });

  const aiResult = await analyzePolicy({
    text: policyText,
    siteContext: { title: 'Unit Converter' },
    apiConfig: { apiKey: 'test-key' },
    fetchImpl: mockSuccessFetch
  });

  assert.equal(aiResult.mode, 'ai');
  assert.equal(aiResult.conditions.length, 2);
  assert.equal(aiResult.what_should_you_know.length, 1);

  const failingFetch = async () => ({ ok: false, status: 500 });
  const fallbackResult = await analyzePolicy({
    text: policyText,
    siteContext: { title: 'Unit Converter' },
    apiConfig: { apiKey: 'test-key' },
    fetchImpl: failingFetch
  });

  assert.equal(fallbackResult.mode, 'local');
  assert.ok(fallbackResult.conditions.length >= 2);
  assert.match(fallbackResult.meta.fallbackReason, /HTTP 500/);
});

test('extractTextFromHtml removes scripts, styles, and nav blocks cleanly', () => {
  const html = `
    <html>
      <head><style>.x{color:red;}</style><script>alert("xss")</script></head>
      <body>
        <nav><a href="/home">Home</a><a href="/login">Login</a></nav>
        <main>
          <h1>Privacy Policy</h1>
          <p>We collect your email address and location to send local alerts.</p>
        </main>
      </body>
    </html>
  `;
  const text = extractTextFromHtml(html);
  assert.doesNotMatch(text, /alert\(/);
  assert.doesNotMatch(text, /color:red/);
  assert.doesNotMatch(text, /Home/);
  assert.match(text, /We collect your email address and location/);
});

test('helper utilities enforce word limits, completeness checks, and clause filtering', () => {
  assert.equal(
    enforceWordLimit('One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen'),
    'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.'
  );
  assert.equal(isQuoteGrounded('precise geolocation information', 'We may collect precise geolocation information for ads.'), true);
  assert.equal(assessPolicyCompleteness('').status, 'unavailable');

  const filtered = filterRelevantClauses(
    'Copyright 2026.\nWe share your location data with advertising partners.\nWelcome to our website.'
  );
  assert.equal(filtered.clauses.length, 1);
  assert.ok(filtered.clauses[0].categories.includes('Location'));
});

test('integration facade analyzes text cleanly without browser globals', async () => {
  const mod = createTermsAnalyzerModule();
  const briefRes = await mod.analyzeText(
    'We use cookies and tracking pixels to personalize ads across websites and retain logs after account deletion.',
    { title: 'NewsReader' }
  );
  assert.equal(briefRes.status, 'partial');
  assert.ok(briefRes.conditions.some((c) => c.category === 'Tracking'));

  const fullRes = await mod.analyzeText(
    'We use cookies and tracking pixels to personalize ads across partner websites based on your reading history. ' +
    'We share analytics identifiers with third-party advertising networks and retain certain account logs after account deletion.',
    { title: 'NewsReader' }
  );
  assert.equal(fullRes.status, 'ok');
  assert.ok(fullRes.conditions.some((c) => c.category === 'Tracking'));
});

test('looksLikeActualPolicyText rejects short login modals and accepts real policy blocks', () => {
  const loginDialogText =
    'Log in or sign up in seconds. Use your email or another service to continue. ' +
    'By continuing, you agree to our Terms of Use. Read our Privacy Policy.';
  assert.equal(looksLikeActualPolicyText(loginDialogText, false), false);

  const realPolicyText =
    'We collect personal information you provide when creating an account, including your email address and usage logs. ' +
    'We may share analytics and device identifiers with third-party advertising partners and cookies providers. ' +
    'We retain certain account data after deletion where required for legal compliance and fraud prevention.';
  assert.equal(looksLikeActualPolicyText(realPolicyText, false), true);
});

function createMockSessionStorage() {
  const store = new Map();
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    }
  };
}

test('sessionCache normalizes policy URLs and builds consistent origin+policy keys', () => {
  const a = normalizePolicyUrl('https://github.com/site/privacy/?utm_source=nav#section-1');
  const b = normalizePolicyUrl('https://github.com/site/privacy');
  assert.equal(a, b);
  assert.equal(
    buildSessionCacheKey('https://github.com', a),
    buildSessionCacheKey('https://github.com', b)
  );
});

test('sessionCache remembers verified analyses across worker restarts, tabs, and subpages, and supports forceRefresh', async () => {
  const sharedStorage = createMockSessionStorage();
  const cacheInstance1 = createSessionPolicyCache(sharedStorage);
  let runCount = 0;

  const sampleVerifiedPayload = (label) => ({
    analysis: {
      status: 'ok',
      mode: 'ai',
      site_purpose: 'Code hosting',
      conditions: [
        {
          category: 'Tracking',
          user_is_agreeing_to: `${label} uses essential cookies for sign-in and security.`,
          certainty: 'explicit',
          severity: 'neutral',
          source_quote: 'essential cookies for sign-in and security'
        }
      ],
      what_should_you_know: [],
      missing_or_unclear: []
    },
    policyUrl: 'https://github.com/site/privacy',
    siteContext: { origin: 'https://github.com', hostname: 'github.com', title: 'GitHub' },
    discoveredLinks: []
  });

  // 1. Initial visit (Tab 1 on /login)
  const first = await cacheInstance1.getOrRun({
    origin: 'https://github.com',
    candidatePolicyUrls: ['https://github.com/site/privacy?utm_source=login'],
    runFn: async () => {
      runCount += 1;
      return sampleVerifiedPayload('GitHub');
    }
  });
  assert.equal(first.fromCache, false);
  assert.equal(runCount, 1);

  // 2. Simulate service worker restart + returning from another tab on /signup
  const cacheInstance2 = createSessionPolicyCache(sharedStorage);
  const second = await cacheInstance2.getOrRun({
    origin: 'https://github.com',
    candidatePolicyUrls: ['https://github.com/site/privacy/#cookies'],
    runFn: async () => {
      runCount += 1;
      return sampleVerifiedPayload('GitHub');
    }
  });
  assert.equal(second.fromCache, true);
  assert.equal(runCount, 1);

  // 3. Manual refresh replaces cached result
  const refreshed = await cacheInstance2.getOrRun({
    origin: 'https://github.com',
    candidatePolicyUrls: ['https://github.com/site/privacy'],
    forceRefresh: true,
    runFn: async () => {
      runCount += 1;
      return sampleVerifiedPayload('Updated GitHub');
    }
  });
  assert.equal(refreshed.fromCache, false);
  assert.equal(runCount, 2);

  const afterRefresh = await cacheInstance2.getOrRun({
    origin: 'https://github.com',
    candidatePolicyUrls: ['https://github.com/site/privacy'],
    runFn: async () => {
      runCount += 1;
      return sampleVerifiedPayload('Should not run');
    }
  });
  assert.equal(afterRefresh.fromCache, true);
  assert.match(afterRefresh.analysis.conditions[0].user_is_agreeing_to, /^Updated GitHub/);
  assert.equal(runCount, 2);
});

test('sessionCache deduplicates simultaneous requests and refuses unverified/failed/cross-origin results', async () => {
  const sharedStorage = createMockSessionStorage();
  const cache = createSessionPolicyCache(sharedStorage);

  // Concurrent tabs opening the same site simultaneously trigger only 1 fetch/AI call
  let slowCalls = 0;
  const runSlow = () =>
    cache.getOrRun({
      origin: 'https://example.com',
      candidatePolicyUrls: ['https://example.com/privacy'],
      runFn: async () => {
        slowCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return {
          analysis: {
            status: 'ok',
            conditions: [
              {
                category: 'Personal info',
                user_is_agreeing_to: 'Collects your email address to create an account.',
                source_quote: 'email address to create an account'
              }
            ]
          },
          policyUrl: 'https://example.com/privacy',
          siteContext: { origin: 'https://example.com' }
        };
      }
    });

  const [tabA, tabB] = await Promise.all([runSlow(), runSlow()]);
  assert.equal(slowCalls, 1);
  assert.equal(tabA.analysis.conditions.length, 1);
  assert.equal(tabB.analysis.conditions.length, 1);

  // Never cache partial, unavailable, fallbackReason, missing source_quote, or mismatched origin
  assert.equal(
    isVerifiedCacheablePayload(
      {
        analysis: { status: 'partial', conditions: [{ category: 'Tracking', user_is_agreeing_to: 'Uses cookies.', source_quote: 'cookies' }] },
        policyUrl: 'https://bad.example/privacy',
        siteContext: { origin: 'https://bad.example' }
      },
      'https://bad.example'
    ),
    false
  );
  assert.equal(
    isVerifiedCacheablePayload(
      {
        analysis: {
          status: 'ok',
          conditions: [{ category: 'Tracking', user_is_agreeing_to: 'Uses cookies.', source_quote: 'cookies' }],
          meta: { fallbackReason: 'HTTP 500' }
        },
        policyUrl: 'https://bad.example/privacy',
        siteContext: { origin: 'https://bad.example' }
      },
      'https://bad.example'
    ),
    false
  );
  assert.equal(
    isVerifiedCacheablePayload(
      {
        analysis: {
          status: 'ok',
          conditions: [{ category: 'Tracking', user_is_agreeing_to: 'Uses cookies.', source_quote: 'cookies' }]
        },
        policyUrl: 'https://other.example/privacy',
        siteContext: { origin: 'https://other.example' }
      },
      'https://expected.example'
    ),
    false
  );
});

test('routes Terms analysis through backendEndpoint when configured and falls back locally on error', async () => {
  const policyText =
    'We collect your contact list when you connect social sync and share analytics with ad networks. ' +
    'We keep account backups for 90 days after deletion.';

  const mockBackendFetch = async (url, init) => {
    assert.equal(url, 'http://localhost:4000/api/analyze-terms');
    const body = JSON.parse(init.body);
    assert.ok(body.condensedText.includes('contact list'));
    return {
      ok: true,
      json: async () => ({
        status: 'ok',
        site_purpose: 'Utility app',
        conditions: [
          {
            category: 'Data sharing',
            user_is_agreeing_to: 'Analytics identifiers may be shared with outside advertising networks.',
            why_it_matters: 'Third parties receive activity data.',
            certainty: 'explicit',
            severity: 'high',
            source_quote: 'share analytics with ad networks'
          }
        ],
        what_should_you_know: ['Advertising networks receive analytics data from this utility app.'],
        missing_or_unclear: []
      })
    };
  };

  const backendResult = await analyzePolicy({
    text: policyText,
    siteContext: { hostname: 'example.com', title: 'Unit Converter' },
    apiConfig: { backendEndpoint: 'http://localhost:4000/api/analyze-terms' },
    fetchImpl: mockBackendFetch
  });

  assert.equal(backendResult.mode, 'ai');
  assert.equal(backendResult.conditions.length, 1);
  assert.equal(backendResult.conditions[0].category, 'Data sharing');

  const offlineFetch = async () => {
    throw new Error('Failed to fetch');
  };
  const fallbackResult = await analyzePolicy({
    text: policyText,
    siteContext: { hostname: 'example.com', title: 'Unit Converter' },
    apiConfig: { backendEndpoint: 'http://localhost:4000/api/analyze-terms' },
    fetchImpl: offlineFetch
  });

  assert.equal(fallbackResult.mode, 'local');
  assert.ok(fallbackResult.conditions.length >= 1);
  assert.match(fallbackResult.meta.fallbackReason, /Failed to fetch/);
});
