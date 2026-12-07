# P.R.I.S.M. — Simple Guide

**P.R.I.S.M.** *(Permission & Risk Intelligence Security Monitor)* is a Chrome browser extension that helps you stay safe online without needing to understand technical details or read long legal pages.

It gives you **three protections** in one simple popup:
1. **Permission Alerts** — Warns you when a website asks for access it shouldn't need (like your camera or location).
2. **Terms & Privacy Reader** — Summarizes long Privacy Policies and Terms & Conditions into plain English.
3. **Unused Site & Log-Out Reminders** — Reminds you about old websites you haven't visited in a while that still have your permissions or active logins.

---

## 1. Permission Alerts (`Permissions` Tab)

Many websites ask for access to your **camera, microphone, location, notifications, or clipboard**. Sometimes a site asks for something unnecessary—or a hidden ad or third-party script asks without you even clicking anything.

### How It Works
```mermaid
flowchart LR
    A["1. Website asks for camera, mic, location, etc."] --> B["2. P.R.I.S.M. checks what kind of site it is"]
    B --> C["3. Checks if you clicked anything and who asked"]
    C --> D["4. Gives a risk score from 0 to 100"]
    D --> E["5. Shows Safe, Caution, or a High-Risk warning"]
```

1. **Watches requests quietly:** The moment a website asks for a sensitive permission, P.R.I.S.M. notices it right away.
2. **Checks if it makes sense:**
   - A **video call site** asking for your camera is normal (**Safe**).
   - A **news blog** asking for your camera or clipboard is suspicious (**Excessive**).
3. **Looks for sneaky behavior:** P.R.I.S.M. flags extra risk if:
   - The request popped up on its own without you clicking a button.
   - A third-party company (like an embedded widget or ad) made the request instead of the main website.
4. **Double-checks with AI:** When something looks questionable, P.R.I.S.M. asks an AI assistant to review the page and confirm whether the request actually fits what you're doing.
5. **Warns you clearly:**
   - The extension icon shows **OK**, a **Caution** number, or **HIGH**.
   - High-risk requests show a red warning card at the **top-right** of the page.
   - If you trust a website, you can click **Trust Site** in the popup to mute warnings for it.

---

## 2. Terms & Privacy Reader (`Terms & Policy` Tab)

Most people click *"I agree"* on Terms & Conditions or Privacy Policies without reading thousands of words of legal text. P.R.I.S.M. reads it for you and highlights what actually matters.

### How It Works
```mermaid
flowchart LR
    A["1. Open Terms tab or check an 'I agree' box"] --> B["2. P.R.I.S.M. finds the site's Policy or Terms link"]
    B --> C["3. Pulls out the important privacy & legal rules"]
    C --> D["4. Summarizes risks in plain English"]
    D --> E["5. Shows a short summary card"]
```

1. **Finds the policy automatically:** When you open the **Terms & Policy** tab (or click **Analyze Page**), P.R.I.S.M. looks for the website's Privacy Policy or Terms of Service link—or reads the policy right off the page.
2. **Focuses on what matters:** Instead of sending everything, it picks out key rules about:
   - Whether your data is shared or sold to third parties
   - Location, camera, or tracking practices
   - How long your data is kept
   - Automatic renewals or forced arbitration
3. **Explains it simply:** An AI (or P.R.I.S.M.'s built-in offline analyzer if you have no AI connection) turns those clauses into a clean summary showing:
   - What the site does
   - Key risks to watch out for
   - What you should know
   - Anything important that seems missing or unclear
4. **Extra handy options:**
   - **Auto-Prompt (Optional):** Turn this on in Settings if you want P.R.I.S.M. to show a quick summary at the **bottom-right** of the screen whenever you check an *"I agree to Terms"* box.
   - **Paste Policy Text:** If a website blocks automatic reading, you can paste the text directly into the popup to analyze it.

---

## 3. Unused Site & Log-Out Reminders (`Site Hygiene` Tab)

Over time, you log into dozens of websites or grant them permissions (like Location or Notifications), then stop visiting them—leaving your accounts signed in and permissions active.

### How It Works
```mermaid
flowchart LR
    A["1. Visit a site with permissions or log in"] --> B["2. P.R.I.S.M. saves the site & updates 'Last used'"]
    B --> C["3. Checks every 6 hours for inactive sites"]
    C --> D{"4. Unused longer than your limit? (e.g. 30 days)"}
    D -->|"Yes"| E["5. Sends a reminder to Review, Log Out, or Keep Active"]
    D -->|"No"| F["Stays under Active Tracked Sites"]
```

1. **Tracks what needs attention:** Whenever you visit a website that holds browser permissions (Camera, Microphone, Location, Notifications, Clipboard) or has an active **Logged In** session, P.R.I.S.M. adds it to your **Site Hygiene** list.
2. **Updates automatically when you return:** Every time you revisit or switch to a tracked site, P.R.I.S.M. resets its timer to **Last used today**.
3. **Watches your chosen time limit:** In the **Site Hygiene** tab, you choose how long a site can sit unused before you want a reminder (**7, 14, 30, or 60 days**).
4. **Sends helpful reminders:** Every 6 hours, P.R.I.S.M. checks your list. If a site hasn't been visited past your time limit, it moves to **Unused / Stale Sites** and sends a notification with quick actions:
   - **Review & Revoke / Log Out:** Opens Chrome's Site Settings directly for that website so you can turn off permissions or clear site data to log out.
   - **Keep Active / Snooze:** Tells P.R.I.S.M. you still want the site and resets the reminder timer.
   - **Remove:** Stops tracking that site.
