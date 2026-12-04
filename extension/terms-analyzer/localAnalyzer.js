/**
 * localAnalyzer.js
 * Deterministic, zero-dependency legal clause analyzer.
 * Works completely offline on actual policy sentences (never hardcoded per site),
 * answering what is asked, how it is used/shared, and what stands out for the site's purpose.
 */

const PURPOSE_KEYWORDS = [
  { type: 'ecommerce', regex: /\b(shop|store|cart|checkout|buy|order|ecommerce|marketplace)\b/i },
  { type: 'weather', regex: /\b(weather|forecast|climate|rain|temperature)\b/i },
  { type: 'maps', regex: /\b(map|maps|navigation|directions|ride|taxi)\b/i },
  { type: 'productivity', regex: /\b(notes?|pdf|converter|calculator|editor|docs?|calendar|task|utility)\b/i },
  { type: 'social', regex: /\b(social|chat|message|community|forum|video|photo|stream)\b/i }
];

function inferSitePurposeType(siteContext = {}) {
  const combined = `${siteContext.title || ''} ${siteContext.description || ''} ${siteContext.heading || ''} ${siteContext.hostname || ''}`;
  const match = PURPOSE_KEYWORDS.find((p) => p.regex.test(combined));
  return match ? match.type : 'general';
}

function findSentence(sentences, regex) {
  return sentences.find((s) => regex.test(s)) || '';
}

function buildQuote(sentence) {
  if (!sentence) return '';
  return sentence.length > 180 ? `${sentence.slice(0, 177)}...` : sentence;
}

/**
 * Analyzes filtered legal clauses locally without external API calls.
 * @param {Array<{ text: string, categories: string[], score: number }>} clauses
 * @param {{ title?: string, description?: string, heading?: string, hostname?: string }} siteContext
 * @param {{ status: 'ok' | 'partial' | 'unavailable', reason?: string }} completeness
 */
export function analyzeClausesLocally(clauses, siteContext = {}, completeness = { status: 'ok' }) {
  if (completeness.status === 'unavailable' || !clauses.length) {
    return {
      status: 'unavailable',
      site_purpose: siteContext.title || siteContext.hostname || 'This website',
      conditions: [],
      what_should_you_know: [],
      missing_or_unclear: [
        completeness.reason || 'No Terms & Conditions or Privacy Policy clauses could be read.'
      ]
    };
  }

  const sentences = clauses.map((c) => c.text);
  const purposeType = inferSitePurposeType(siteContext);
  const conditions = [];
  const whatShouldYouKnow = [];
  const missingOrUnclear = [];

  // 1. Location
  const locAdClause = findSentence(
    sentences,
    /\b(location|geolocation|gps)\b.*\b(advertis|ad partner|marketing|third[- ]part|sell|broker)/i
  ) || findSentence(
    sentences,
    /\b(advertis|ad partner|marketing|third[- ]part|sell)\b.*\b(location|geolocation|gps)/i
  );
  const locClause = locAdClause || findSentence(sentences, /\b(precise location|geolocation|gps|location data|location information|your location)\b/i);

  if (locClause) {
    const precise = /\b(precise|exact|gps)\b/i.test(locClause);
    const sharedWithAds = Boolean(locAdClause);
    const neededForService = purposeType === 'weather' || purposeType === 'maps' || purposeType === 'ecommerce';

    if (sharedWithAds) {
      conditions.push({
        category: 'Location',
        user_is_agreeing_to: precise
          ? 'Your precise location may be shared with advertisers.'
          : 'Your location may be shared with advertising partners.',
        why_it_matters: 'Location can reveal where you live and travel to outside companies.',
        certainty: /\bmay\b/i.test(locClause) ? 'explicit' : 'explicit',
        severity: 'high',
        source_quote: buildQuote(locClause)
      });
      whatShouldYouKnow.push(
        neededForService
          ? 'Your location may be used for advertising, not just the website\'s main service.'
          : 'This site asks for location even though its main service may not need it.'
      );
    } else if (neededForService) {
      conditions.push({
        category: 'Location',
        user_is_agreeing_to: 'The site collects your location to provide its local service.',
        why_it_matters: 'Matches the website\'s main feature.',
        certainty: 'explicit',
        severity: 'neutral',
        source_quote: buildQuote(locClause)
      });
    } else {
      conditions.push({
        category: 'Location',
        user_is_agreeing_to: precise
          ? 'The website can collect your precise device location.'
          : 'The website can collect your location information.',
        why_it_matters: 'Unclear why this site needs location access.',
        certainty: 'explicit',
        severity: 'noteworthy',
        source_quote: buildQuote(locClause)
      });
      if (!/\b(not shared|never share|only used to)\b/i.test(locClause)) {
        whatShouldYouKnow.push('It collects location data even though the site\'s main purpose appears unrelated.');
      }
    }
  }

  // 2. Data sharing / Selling
  const sellClause = findSentence(sentences, /\b(sell|rent|monetize)\b.*\b(data|information|profile)\b/i);
  const adShareClause = findSentence(
    sentences,
    /\b(third[- ]part(?:y|ies)|advertising partners?|marketing partners?|ad networks?|data brokers?)\b/i
  );
  const noShareClause = findSentence(sentences, /\b(do not sell|never sell|do not share.*advertis)\b/i);

  if (sellClause && !/\b(do not|never|will not)\s+sell\b/i.test(sellClause)) {
    conditions.push({
      category: 'Data sharing',
      user_is_agreeing_to: 'Your personal information may be sold or shared with partners.',
      why_it_matters: 'Outside companies could build profiles about you.',
      certainty: 'explicit',
      severity: 'high',
      source_quote: buildQuote(sellClause)
    });
    whatShouldYouKnow.push('Your data may be monetized by third parties beyond operating this website.');
  } else if (adShareClause && !noShareClause && !locAdClause) {
    conditions.push({
      category: 'Data sharing',
      user_is_agreeing_to: 'Your information may be shared with advertising partners.',
      why_it_matters: 'External partners may receive details about you or your usage.',
      certainty: 'explicit',
      severity: 'high',
      source_quote: buildQuote(adShareClause)
    });
  } else if (noShareClause) {
    conditions.push({
      category: 'Data sharing',
      user_is_agreeing_to: 'The site states it does not sell your data.',
      why_it_matters: 'Limits commercial resale of personal information.',
      certainty: 'explicit',
      severity: 'neutral',
      source_quote: buildQuote(noShareClause)
    });
  }

  // 3. Tracking / Personalized Ads
  const trackingClause = findSentence(
    sentences,
    /\b(track(?:ing|ed)?|cross[- ]site|personalized ads?|targeted advertising|behavioral advertising|cookies?|pixels?)\b/i
  );
  if (trackingClause) {
    const adTracking = /\b(personalized ads?|targeted advertising|behavioral|cross[- ]site|advertis)\b/i.test(trackingClause);
    conditions.push({
      category: 'Tracking',
      user_is_agreeing_to: adTracking
        ? 'Your activity may be tracked to personalize ads.'
        : 'Cookies are used to remember settings and measure site traffic.',
      why_it_matters: adTracking
        ? 'Your browsing habits help build an advertising profile.'
        : 'Routine analytics and session storage.',
      certainty: 'explicit',
      severity: adTracking ? 'noteworthy' : 'neutral',
      source_quote: buildQuote(trackingClause)
    });
  }

  // 4. Data retention
  const retentionClause = findSentence(
    sentences,
    /\b(retain(?:ed|s)?|retention|after (?:you )?(?:delete|close|terminat)|account (?:deletion|termination)|indefinitely|legitimate business purposes)\b/i
  );
  if (retentionClause) {
    const keptAfterDelete = /\b(after|terminat|delet|closure|legitimate business|indefinitely|as long as)\b/i.test(retentionClause);
    conditions.push({
      category: 'Data retention',
      user_is_agreeing_to: keptAfterDelete
        ? 'Some information may remain after you delete your account.'
        : 'Your data is stored only while needed for the service.',
      why_it_matters: keptAfterDelete
        ? 'Deleting your account may not remove every record immediately.'
        : 'Routine retention window.',
      certainty: /\b(legitimate business|as necessary|indefinitely)\b/i.test(retentionClause) ? 'implied' : 'explicit',
      severity: keptAfterDelete ? 'noteworthy' : 'neutral',
      source_quote: buildQuote(retentionClause)
    });
    if (/\b(indefinitely|unspecified|as long as necessary|legitimate business purposes)\b/i.test(retentionClause)) {
      whatShouldYouKnow.push('The policy does not set a clear time limit for deleting retained data.');
    }
  }

  // 5. Device / Account Permissions (Camera, Mic, Contacts, Notifications)
  const permClause = findSentence(
    sentences,
    /\b(camera|microphone|contacts?|address book|calendar|photos?|clipboard|sms|call logs?)\b/i
  );
  if (permClause) {
    const foundPerms = [];
    if (/\bcamera\b/i.test(permClause)) foundPerms.push('camera');
    if (/\bmicrophone\b/i.test(permClause)) foundPerms.push('microphone');
    if (/\b(contacts?|address book)\b/i.test(permClause)) foundPerms.push('contacts');
    if (/\bcalendar\b/i.test(permClause)) foundPerms.push('calendar');
    if (/\bclipboard\b/i.test(permClause)) foundPerms.push('clipboard');
    if (/\b(photos?|media library)\b/i.test(permClause)) foundPerms.push('photos');

    const permList = foundPerms.slice(0, 3).join(', ') || 'device features';
    const isSocialOrMedia = purposeType === 'social';
    conditions.push({
      category: 'Permissions',
      user_is_agreeing_to: `The site may request access to your ${permList}.`,
      why_it_matters: isSocialOrMedia
        ? 'Used for interactive or media features.'
        : 'Access goes beyond basic account login.',
      certainty: 'explicit',
      severity: isSocialOrMedia ? 'neutral' : 'noteworthy',
      source_quote: buildQuote(permClause)
    });
    if (!isSocialOrMedia && foundPerms.some((p) => p === 'contacts' || p === 'microphone' || p === 'camera')) {
      whatShouldYouKnow.push(`It mentions ${permList} access, which appears extra for this type of site.`);
    }
  }

  // 6. Personal Info (Shipping, Phone, DOB, Payment)
  const personalClause = findSentence(
    sentences,
    /\b(phone number|date of birth|home address|shipping address|payment|credit card|government id|biometric)\b/i
  );
  if (personalClause) {
    const isDelivery = purposeType === 'ecommerce' && /\b(shipping|delivery|billing|payment|order)\b/i.test(personalClause);
    conditions.push({
      category: 'Personal info',
      user_is_agreeing_to: isDelivery
        ? 'Name, address, and payment details are collected to fulfill orders.'
        : 'Sensitive personal details like phone number or ID may be collected.',
      why_it_matters: isDelivery
        ? 'Necessary for checkout and shipping.'
        : 'More personal detail than basic login requires.',
      certainty: 'explicit',
      severity: isDelivery ? 'neutral' : 'noteworthy',
      source_quote: buildQuote(personalClause)
    });
  }

  // Flag missing core transparency disclosures without inventing practices
  if (!adShareClause && !noShareClause && !sellClause) {
    missingOrUnclear.push('The text does not clearly state whether personal data is shared with third parties.');
  }
  if (!retentionClause) {
    missingOrUnclear.push('The text does not specify how long your data is kept after account deletion.');
  }

  if (completeness.status === 'partial') {
    missingOrUnclear.unshift(completeness.reason);
  }

  return {
    status: completeness.status,
    site_purpose: siteContext.title || siteContext.hostname || 'This website',
    conditions: conditions.slice(0, 6),
    what_should_you_know: whatShouldYouKnow.slice(0, 2),
    missing_or_unclear: missingOrUnclear.slice(0, 2)
  };
}
