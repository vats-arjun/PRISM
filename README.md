# P.R.I.S.M. — Permission & Risk Intelligence Security Monitor

**P.R.I.S.M.** is a Chrome Manifest V3 security extension with a local Node.js/Express AI backend. It protects users across three unified security workflows inside a 3-tab popup dashboard:

1. **Real-Time Permission Monitoring** — Intercepts sensitive browser API requests, computes contextual risk scores (Layers 1–3), and alerts on excessive or third-party requests.
2. **Privacy Policy & Terms Analyzer** — Discovers, extracts, and summarizes website Terms & Conditions and Privacy Policies into plain-English risk briefs.
3. **Site Hygiene (Log Out & Unused Permission Time-Span Tracker)** — Tracks sites holding browser permissions or active logged-in sessions, refreshes activity on visits, and reminds users when a site goes unused beyond a configurable day threshold.

---

## Project Structure

```text
permission-guard/
├── extension/
│   ├── manifest.json                 # MV3 manifest (permissions, content scripts, ES module worker)
│   ├── background.js                 # Service worker: scoring pipeline, LLM calls, Terms cache, Site Hygiene alarms
│   ├── icons/
│   │   └── icon128.png               # Extension & notification icon
│   ├── rules/
│   │   └── matrix.json               # Site-category × permission expectation matrix
│   ├── scripts/
│   │   ├── interceptor.js            # MAIN world: wraps sensitive browser permission APIs
│   │   ├── bridge.js                 # ISOLATED world: flood control, DOM context, passive permissions & login signals
│   │   ├── overlay.js                # ISOLATED world: top-right Shadow DOM excessive-permission banner
│   │   └── terms-content.js          # ISOLATED world: policy link/text scanner & bottom-right Shadow DOM Terms card
│   ├── terms-analyzer/               # Modular Terms & Privacy analysis engine
│   │   ├── termsAnalyzer.js          # Orchestrates clause filtering, backend LLM request, and local fallback
│   │   ├── clauseFilter.js           # Extracts and scores relevant legal clauses
│   │   ├── localAnalyzer.js          # Offline rule-based policy risk analyzer
│   │   ├── policyExtractor.js        # Cleans HTML into readable policy text
│   │   ├── promptSchema.js           # Shared prompt builder & response normalizer
│   │   ├── sessionCache.js           # Per-origin session storage cache with in-flight deduplication
│   │   ├── integration.js            # Framework-agnostic facade
│   │   ├── termsCard.js              # Policy brief UI renderer
│   │   └── termsCard.css             # Policy brief styles
│   └── popup/
│       ├── popup.html                # 3-tab dashboard (Permissions | Terms & Policy | Site Hygiene)
│       ├── popup.js                  # Reactive UI controller for all three tabs
│       └── popup.css                 # Dashboard styling
├── backend/
│   ├── server.js                     # Express API (:4000): /health, /api/classify, /api/analyze-terms
│   ├── classifier.js                 # Gemini primary + bounded retries + Grok/Groq fallback + MOCK_LLM support
│   ├── .env.example                  # Sample backend environment configuration
│   └── package.json
├── test-site/                        # Local test pages for permissions, 3rd-party iframes, and terms demos
│   ├── index.html
│   ├── terms-demo.html
│   ├── terms-demo.js
│   └── third-party-widget.html
└── tests/
    └── terms-analyzer.test.mjs       # Node unit & integration tests (node --test)
```

---

## Workflow 1: Real-Time Permission Monitoring (`Permissions` Tab)

Detects sensitive JavaScript API calls at `document_start`, evaluates whether the request fits the site's purpose, and warns the user in real time.

### Monitored APIs
- `navigator.geolocation.getCurrentPosition` / `watchPosition`
- `navigator.mediaDevices.getUserMedia` (camera / microphone)
- `Notification.requestPermission`
- `navigator.clipboard.readText` / `read`
- `navigator.permissions.query`

### Step-by-Step Workflow

```mermaid
flowchart TD
    A["Website calls sensitive API in MAIN world (interceptor.js)"] --> B["Capture stack initiator, user gesture, iframe state -> postMessage"]
    B --> C["ISOLATED bridge (bridge.js): 1500ms dedup & 100/page flood cap + DOM metadata + last click"]
    C --> D["background.js: Layer 1 & 2 local scoring via rules/matrix.json (0-100)"]
    D -->|"verdict == Expected"| E["Store in chrome.storage.session & update tab badge"]
    D -->|"verdict != Expected"| F["Layer 3: POST localhost:4000/api/classify (24h cache + in-flight dedup)"]
    F -->|"Gemini -> Grok/Groq fallback"| G["Recompute score with AI verdict & update tabEvents"]
    F -->|"Backend offline / error"| H["Keep local score (llmStatus: fallback)"]
    E --> I["If score >= 66 and domain not trusted -> show top-right banner (overlay.js)"]
    G --> I
    H --> I
```

1. **Interception (`extension/scripts/interceptor.js`):** Wraps target browser APIs in the `MAIN` world at `document_start`. Captures `navigator.userActivation.isActive`, stack-parsed `initiatorUrl`, `isInIframe`, and `pageUrl`, then emits `PERM_GUARD_EVENT` via `window.postMessage`.
2. **Enrichment & Flood Control (`extension/scripts/bridge.js`):** Deduplicates repeated `api|initiatorUrl` calls within `1500ms`, enforces a `100`-event cap per page, attaches truncated page metadata (`title`, `description`, `h1`/`h2`, and `lastClicked` element within `5000ms`), and sends `PERM_GUARD_EVENT` to `background.js`.
3. **3-Layer Risk Scoring (`extension/background.js`):**
   - **Layer 1 & 2 (Instant Local Score):** Classifies the site category (e.g., `E-Commerce`, `Communication`, `Maps/Delivery`, `Developer/Tools`), looks up the expected verdict in `extension/rules/matrix.json` (`Expected: 0`, `Conditional: 25`, `Excessive: 60`), and adds contextual penalties:
     - Missing user gesture (`+20`, excluding `permissions_query`)
     - Third-party initiator script or cross-origin iframe (`+30`)
     - High-sensitivity API (`camera`, `microphone`, `clipboard`: `+15` when base score > 0)
     - Clamped to `0–100`: **Safe** (`0–30`), **Caution** (`31–65`), **Excessive** (`66–100`).
   - **Layer 3 (AI Semantic Audit):** When the matrix verdict is not `Expected`, `background.js` checks a 7-day local cache, deduplicates identical in-flight calls, and queries `POST http://localhost:4000/api/classify`. The backend tries Gemini (with bounded retries) and automatically falls back to Grok/Groq if configured, or returns offline gracefully (`llmStatus: "fallback"`).
4. **Alerts & Controls (`extension/scripts/overlay.js` & Tab 1):**
   - Updates the extension toolbar badge (`OK`, numeric caution score, or `HIGH`).
   - If `score >= 66` and the hostname is not in `trustedDomains`, `overlay.js` renders a Shadow DOM warning card in the **top-right corner** (`top: 16px; right: 16px`, auto-dismissing after 15s unless hovered).
   - Users can inspect full event reasons in **Tab 1 (`Permissions`)**, toggle **Trust Site** (mutes banners for that domain), or click **Clear Log**.

---

## Workflow 2: Privacy Policy & Terms Analyzer (`Terms & Policy` Tab)

Reads a site's Terms of Service or Privacy Policy, filters relevant legal clauses, and summarizes hidden risks without sending raw bloated HTML to the LLM.

### Step-by-Step Workflow

```mermaid
flowchart TD
    A["Trigger: Open Terms & Policy tab, click Analyze Page, or check consent box"] --> B["terms-content.js scans DOM for inline policy text & policy links"]
    B --> C["Send TERMS_ANALYZE_SCAN_PAYLOAD to background.js"]
    C --> D{"Session cache hit?"}
    D -->|"Yes"| E["Return cached brief (fromCache: true)"]
    D -->|"No"| F["3-stage retrieval: inline -> worker fetch -> same-origin tab fetch -> background tab render"]
    F --> G["clauseFilter.js extracts & condenses high-signal legal clauses"]
    G --> H["POST localhost:4000/api/analyze-terms (Gemini -> Grok/Groq)"]
    H -->|"Backend reachable"| I["Normalize structured brief & cache in chrome.storage.session"]
    H -->|"Offline / error"| J["Fallback to localAnalyzer.js rule engine"]
    I --> K["Render in Tab 2 card or bottom-right Shadow DOM card"]
    J --> K
```

1. **Discovery (`extension/scripts/terms-content.js`):**
   - Scans the current page for explicit policy containers (`[data-scopeguard-policy]`, `.privacy-policy`, `.terms-content`, `main`, `article`) verified by legal-keyword density, and collects prioritized `<a>` links (`privacy`, `terms`, `cookies`, prioritized higher when near forms/modals).
   - **Optional Auto-Prompt:** If enabled in Tab 2 Settings (`scopeguard_auto_prompt`), checking an *"I agree to Terms/Privacy"* checkbox temporarily intercepts the check and displays the policy card before continuing.
2. **Multi-Stage Policy Fetch (`extension/background.js`):**
   - Uses `termsSessionCache` (`chrome.storage.session`) to cache verified analyses per origin + candidate policy URLs and deduplicate simultaneous requests.
   - Resolves policy text in fallback order: inline page text -> background `fetch(..., { credentials: "include" })` -> same-origin `terms-content.js` fetch -> headless background tab (`chrome.tabs.create({ active: false })` + `chrome.scripting.executeScript`, detecting anti-bot gates if blocked).
3. **Clause Filtering & Analysis (`extension/terms-analyzer/` + `backend/server.js`):**
   - `clauseFilter.js` selects relevant clauses (data collection, third-party sharing, retention, arbitration, location/biometrics, selling data, etc.) and keeps text concise (up to `12000` chars on `/api/analyze-terms`).
   - `termsAnalyzer.js` sends the condensed text to `POST http://localhost:4000/api/analyze-terms` (Gemini with Grok/Groq fallback). If the backend is offline or returns an error, it automatically falls back to `localAnalyzer.js` so analysis still works offline.
4. **Non-Overlapping Display:**
   - **Popup Tab 2 (`Terms & Policy`):** Displays site purpose, risk conditions, key takeaways, missing/unclear points, a **Paste policy text** box for gated pages, and **Analyze Page** refresh.
   - **In-Page Modal:** Positioned at **bottom-right** (`bottom: 16px; right: 16px`) inside Shadow DOM so it never overlaps Permission Guard's top-right warning banner.

---

## Workflow 3: Site Hygiene & Log-Out / Unused Permission Time-Span (`Site Hygiene` Tab)

Prevents forgotten accounts and stale browser permissions from lingering silently after you stop visiting a website.

### What Gets Tracked in `trackedSites` (`chrome.storage.local`)
Each entry is keyed by `origin` (e.g., `https://cloud.mongodb.com`) and stores:
- `origin`, `hostname`
- `permissions`: granted/requested browser permissions (`camera`, `microphone`, `geolocation`, `notifications`, `clipboard`) and/or `logged_in`
- `firstSeen`, `lastVisited`, `snoozedUntil`, `lastNotifiedAt`

### Step-by-Step Workflow

```mermaid
flowchart TD
    A["Visit top-level http(s) site or grant/use a permission"] --> B["bridge.js checks navigator.permissions.query + login/DOM/storage signals"]
    B --> C["background.js inspects cookies metadata & recent auth redirects (account.*, login.*)"]
    C -->|"Has granted permissions OR active login"| D["Upsert origin in trackedSites with lastVisited = now"]
    E["User revisits or activates tracked tab"] -->|"tabs.onUpdated / tabs.onActivated"| F["Refresh lastVisited = now (60s write debounce)"]
    G["chrome.alarms triggers every 6 hours (360 min)"] --> H["Compare (now - lastVisited) against staleDays (7/14/30/60 days)"]
    H -->|"Elapsed >= staleDays and not snoozed"| I["List under Unused / Stale Sites + update Tab 3 badge"]
    I -->|"Reminders enabled & 7-day notify cooldown passed"| J["Show Chrome notification: Review & Revoke | Keep / Snooze"]
    J -->|"Review & Revoke"| K["Open chrome://settings/content/siteDetails?site=origin"]
    J -->|"Keep / Snooze"| L["Refresh lastVisited & set snoozedUntil = now + staleDays"]
```

1. **Passive Permission & Login Detection (`bridge.js` + `background.js`):**
   - **Browser Permissions:** After page load (`150ms`), `bridge.js` quietly runs `navigator.permissions.query` for `geolocation`, `notifications`, `camera`, and `microphone` (no permission prompts are ever triggered) and also records active non-query permission calls (`PERM_GUARD_EVENT`).
   - **Logged-In Sessions:** Detects active logins using a privacy-safe combination of:
     - `chrome.cookies.getAll({ url })` (inspects cookie names, expiry, and `httpOnly` flags — never stores or logs cookie values)
     - Recent auth/SSO flows (explicit password form submissions via `PERM_GUARD_LOGIN_ATTEMPT` or navigating through `account.*`, `login.*`, `auth.*`, `sso.*` subdomains on the same registrable domain)
     - Authenticated DOM/SPA signals (`Log out` / `Sign out` controls, account menu aria labels, and `localStorage`/`sessionStorage` auth key names, while excluding login pages containing password fields)
     - A `1800ms` follow-up check for SPAs that hydrate after `load`, plus on-demand `PERM_GUARD_SCAN_ACTIVE_HYGIENE` when opening the **Site Hygiene** tab.
2. **Activity Refresh:**
   - Whenever you load (`status === "complete"`) or switch to (`chrome.tabs.onActivated`) a tracked origin, `refreshTrackedSiteVisit()` updates `lastVisited` (throttled to avoid redundant writes within 60 seconds).
3. **Time-Span Threshold & Periodic Alarms (`background.js`):**
   - `PERM_GUARD_HYGIENE_CHECK` runs via `chrome.alarms` every **360 minutes (6 hours)** (and on browser startup/install).
   - Configurable **Unused after** time span in Tab 3 (`7`, `14`, `30` [default], or `60` days), stored in `hygieneSettings`.
   - Any site where `now - lastVisited >= staleDays * 86400000` and `now >= snoozedUntil` is flagged as **Unused / Stale**.
4. **Actionable Notifications & 1-Click Cleanup (`popup.js` + `background.js`):**
   - Fires a Chrome notification (at most once every 7 days per site unless triggered via **Test Stale Reminder**):
     - **Review & Revoke** (or **Revoke / Log Out** in popup): Opens `chrome://settings/content/siteDetails?site=<origin>` directly so you can revoke Camera/Location/Notifications or click **Delete data** to clear cookies and log out.
     - **Keep / Snooze** (or **Keep Active** in popup): Resets `lastVisited` and snoozes reminders for another `staleDays` cycle.
     - **Remove**: Removes the origin from `trackedSites`.

---

## Running Tests

From the project root:
```powershell
node --test tests/terms-analyzer.test.mjs
```
