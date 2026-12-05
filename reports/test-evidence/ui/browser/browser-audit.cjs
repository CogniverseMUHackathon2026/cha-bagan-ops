// Read-only headless browser audit. Uses a Playwright copy already present in the npx cache.
const path = require("path");
const fs = require("fs");
const PW = process.argv[2];
const OUT = process.argv[3];
const { chromium } = require(path.join(PW, "playwright-core"));

const BASE = "http://localhost:3000";
const PAGES = [
  ["home", "/"],
  ["home-s-A", "/?s=A"],
  ["home-s-LIVE", "/?s=LIVE"],
  ["incidents", "/incidents"],
  ["incidents-A", "/incidents/A"],
  ["incidents-LIVE", "/incidents/LIVE"],
  ["incident-INC-580", "/incidents/INC-580"],
  ["slo-s-A", "/slo?s=A"],
  ["reliability-slo", "/reliability"],
  ["reliability-storm", "/reliability?tab=storm"],
  ["reliability-gray", "/reliability?tab=gray"],
  ["reliability-alerts", "/reliability?tab=alerts"],
  ["reliability-review", "/reliability?tab=review"],
  ["changes-s-A", "/changes?s=A"],
  ["topology-s-A", "/topology?s=A"],
  ["agent-s-A", "/agent?s=A"],
  ["agent-s-LIVE", "/agent?s=LIVE"],
  ["audit", "/audit"],
  ["settings-gitops", "/settings/gitops"],
  ["home-s-ZZZ", "/?s=ZZZ"],
  ["incidents-s-ZZZ", "/incidents?s=ZZZ"],
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const results = [];
  for (const [name, route] of PAGES) {
    const page = await ctx.newPage();
    const consoleMsgs = [];
    const pageErrors = [];
    const failedRequests = [];
    const nonGet = [];
    page.on("console", (m) => {
      const t = m.type();
      if (t === "error" || t === "warning" || t === "assert") {
        const loc = m.location();
        consoleMsgs.push({ type: t, text: m.text().slice(0, 2000), url: loc && loc.url ? `${loc.url}:${loc.lineNumber}` : undefined });
      }
    });
    page.on("pageerror", (e) => pageErrors.push(String(e && e.stack ? e.stack : e).slice(0, 2000)));
    page.on("requestfailed", (r) => {
      const f = r.failure();
      failedRequests.push({ method: r.method(), url: r.url(), status: null, error: f ? f.errorText : "failed" });
    });
    page.on("request", (r) => {
      if (r.method() !== "GET" && r.method() !== "HEAD" && r.method() !== "OPTIONS") nonGet.push({ method: r.method(), url: r.url() });
    });
    page.on("response", (r) => {
      if (r.status() >= 400) failedRequests.push({ method: r.request().method(), url: r.url(), status: r.status(), error: null });
    });

    let status = null, navError = null;
    const t0 = Date.now();
    try {
      const resp = await page.goto(BASE + route, { waitUntil: "load", timeout: 60000 });
      status = resp ? resp.status() : null;
      try { await page.waitForLoadState("networkidle", { timeout: 8000 }); } catch {}
      await page.waitForTimeout(2500);
    } catch (e) { navError = String(e).slice(0, 500); }
    const loadMs = Date.now() - t0;

    let dom = {};
    try {
      dom = await page.evaluate(() => {
        const txt = (el) => (el.innerText || "").trim().replace(/\s+/g, " ");
        const alerts = [...document.querySelectorAll('[role="alert"]')].map((e) => txt(e).slice(0, 300)).filter(Boolean);
        const main = document.querySelector("main") || document.body;
        const portal = document.querySelector("nextjs-portal");
        let devOverlay = null;
        if (portal && portal.shadowRoot) {
          const sr = portal.shadowRoot;
          const issueEl = sr.querySelector("[data-issues-count]") || sr.querySelector("[data-issues]");
          const dialog = sr.querySelector('[data-nextjs-dialog], [data-nextjs-error-overlay], [aria-labelledby*="error"]');
          devOverlay = {
            issuesAttr: issueEl ? issueEl.getAttribute("data-issues-count") : null,
            text: (sr.textContent || "").replace(/\s+/g, " ").trim().slice(0, 600),
            dialogOpen: !!dialog,
          };
        }
        const bodyText = txt(document.body);
        const errorPhrases = ["Unhandled Runtime Error", "Application error", "Internal Server Error", "This page could not be found", "Hydration failed", "Something went wrong", "Error:", "undefined", "NaN", "[object Object]"]
          .filter((p) => bodyText.includes(p));
        const brokenImgs = [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src);
        const loadingLeft = [...document.querySelectorAll('[aria-busy="true"], .skeleton, [class*="skeleton"], [class*="animate-pulse"]')].length;
        const details = document.querySelectorAll("details").length;
        return {
          title: document.title,
          h1: [...document.querySelectorAll("h1")].map(txt),
          mainTextLength: txt(main).length,
          bodyTextHead: bodyText.slice(0, 500),
          alerts,
          errorPhrases,
          brokenImgs,
          loadingIndicatorsRemaining: loadingLeft,
          detailsCount: details,
          docHeight: document.documentElement.scrollHeight,
        };
      });
    } catch (e) { dom = { evalError: String(e) }; }

    // Expand <details> sections (client-only, no state change) to surface lazy content
    let expanded = 0;
    try {
      expanded = await page.evaluate(() => { let n = 0; document.querySelectorAll("details:not([open])").forEach((d) => { d.open = true; n++; }); return n; });
      if (expanded) await page.waitForTimeout(1200);
    } catch {}

    let screenshot = null;
    try {
      screenshot = `${name}.png`;
      await page.screenshot({ path: path.join(OUT, screenshot), fullPage: true, timeout: 30000 });
    } catch (e) { screenshot = null; }

    const rec = { page: name, url: BASE + route, httpStatus: status, navError, loadMs, consoleMessages: consoleMsgs, pageErrors, failedRequests, nonGetRequests: nonGet, detailsExpanded: expanded, dom, screenshot };
    fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(rec, null, 2));
    results.push(rec);
    console.log(`${name}\t${status}\tconsole=${consoleMsgs.length}\tpageErr=${pageErrors.length}\tfailed=${failedRequests.length}\tnonGet=${nonGet.length}\talerts=${(dom.alerts || []).length}\tphrases=${(dom.errorPhrases || []).join("|")}\t${loadMs}ms`);
    await page.close();
  }
  fs.writeFileSync(path.join(OUT, "_all.json"), JSON.stringify(results, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
