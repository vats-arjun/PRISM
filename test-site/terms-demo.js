const SCENARIOS = {
  weather: {
    title: "BreezeWeather — Local Forecast",
    description: "Local weather forecast and daily rain alerts for your city.",
    text: "We may collect precise geolocation information and share it with selected third-party advertising partners to provide personalized advertising. We track your browsing activity across partner apps using cookies and pixels to deliver targeted ads. We may retain certain information after account termination where required for legitimate business purposes."
  },
  shop: {
    title: "QuickCart — Online Store",
    description: "Online store for household goods, checkout, and home shipping.",
    text: "We collect your shipping address and payment details only to process your order and deliver items. We do not sell your personal data to advertisers. Cookies are used to keep items in your shopping cart and remember login settings. Order records are kept for seven years for tax compliance."
  },
  unclear: {
    title: "MinimalNotes — Simple Notes",
    description: "Lightweight note-taking web app.",
    text: "By using this service you agree to our standard conditions and applicable rules."
  }
};

const policyBox = document.getElementById("policy-container");
const previewRoot = document.getElementById("scopeguard-preview");
const heading = document.getElementById("site-heading");
const metaDesc = document.querySelector('meta[name="description"]');

function renderInstructions(scenario) {
  previewRoot.innerHTML = "";
  const titleEl = document.createElement("p");
  titleEl.innerHTML = "";
  titleEl.textContent = `Active scenario: ${scenario.title}`;
  titleEl.style.fontWeight = "700";
  titleEl.style.marginBottom = "8px";

  const infoEl = document.createElement("p");
  infoEl.textContent =
    "Open the Permission Guard popup and switch to the 'Terms & Policy' tab (click 'Analyze Page' after changing scenarios), or enable 'Show brief automatically when checking I agree to Terms' in Settings and tick the checkbox on the left.";

  previewRoot.appendChild(titleEl);
  previewRoot.appendChild(infoEl);
}

async function runScenario(key) {
  const scenario = SCENARIOS[key];
  if (!scenario) return;

  document.title = scenario.title;
  if (metaDesc) metaDesc.content = scenario.description;
  heading.textContent = `${scenario.title.split("—")[0].trim()} — Sign Up`;
  policyBox.textContent = scenario.text;

  // If served from repo root, optionally render live inline preview via integration.js
  try {
    const [{ createTermsAnalyzerModule }] = await Promise.all([
      import("../extension/terms-analyzer/integration.js")
    ]);
    const mod = createTermsAnalyzerModule();
    const analysis = await mod.analyzeText(scenario.text, {
      title: scenario.title,
      description: scenario.description,
      hostname: window.location.hostname || "localhost"
    });
    mod.renderCard(previewRoot, analysis, {
      siteLabel: scenario.title.split("—")[0].trim(),
      onContinue: () => {
        document.getElementById("agree-checkbox").checked = true;
      },
      onGoBack: () => {
        document.getElementById("agree-checkbox").checked = false;
      }
    });
  } catch {
    // When served with test-site/ as web root (e.g. localhost:3000), show extension test instructions
    renderInstructions(scenario);
  }
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    runScenario(btn.dataset.scenario);
  });
});

document.getElementById("demo-form").addEventListener("submit", (e) => {
  e.preventDefault();
});

runScenario("weather");
