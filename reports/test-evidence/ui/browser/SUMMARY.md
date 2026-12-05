# Browser pass (headless Chromium via the playwright-core already on the machine; read-only)

Written by the lead from the browser agent's report. Per-page JSON and screenshots are in this folder. Re-run with `browser-audit.cjs`.

Result: 21 pages, **0 console errors, 0 warnings, 0 page errors, 0 hydration errors, 0 failed requests, and 0 non-GET requests sent.** The recorder was proven to work with an injected console.error, console.warn and a 404 fetch.

## Visual and consistency issues found (cosmetic)

- `/incidents`:
  - The footer lists LIVE under "Quiet windows" although LIVE incidents are open.
  - The `audit-3` chip wraps onto two lines.
  - The first load took 23.6 s.
- `/incidents/<id>`:
  - The browser tab title is the generic site title.
  - On INC-580, the cause-card header is squeezed to about 80 px, and the GitOps diff lines are cut off on the right.
  - The switcher shows scenario A on a LIVE incident.
- `/topology?s=A`: the ledger-service team label is cut to "LED…".
- `/settings/gitops`:
  - Two connections share the repository id `local/demo-mesh-mesh`: one enabled, one disabled from the first test run.
  - The probe controller `wp4-probe` shows "healthy" next to "stale".
- `/?s=ZZZ`: the hint says to run `pnpm db:up`/`fixtures`, which cannot help for an unknown scenario.
- `/incidents?s=ZZZ`: the parameter is ignored, with no warning.
- Counts differ across pages: the sidebar badge, "Open incidents" on `/incidents`, and the API count of LIVE incidents disagree, and the Reliability review tab's "resolved" count differs from the `/incidents` Resolved filter.
