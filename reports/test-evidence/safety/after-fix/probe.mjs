// After-fix probe helper (copy of ../probe.mjs): appends the raw request/response to after-fix/<transcript>.md. A header "content-type:" with an empty value removes it.
// usage: node probe.mjs <transcript-name> <label> <METHOD> <path> [body] [header:value ...]
//   body: JSON text, "@file" to read a file, "raw:<text>" to send text verbatim, "big:<bytes>" for an oversize body, "-" for none
import { appendFileSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const [, , tname, label, method, path, bodyArg = "-", ...hdrs] = process.argv;
const base = process.env.BASE ?? "http://localhost:3000";
let body;
let shown;
if (bodyArg === "-") body = undefined;
else if (bodyArg.startsWith("@")) body = readFileSync(bodyArg.slice(1), "utf8");
else if (bodyArg.startsWith("raw:")) body = bodyArg.slice(4);
else if (bodyArg.startsWith("big:")) {
  const n = Number(bodyArg.slice(4));
  body = JSON.stringify({ actor: "sre-demo", pad: "x".repeat(n) });
  shown = `{"actor":"sre-demo","pad":"x" * ${n}}  (${body.length} bytes)`;
} else body = bodyArg;
const headers = bodyArg === "-" ? {} : { "content-type": "application/json" };
for (const h of hdrs) { const i = h.indexOf(":"); headers[h.slice(0, i).toLowerCase()] = h.slice(i + 1); }
for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
const t0 = Date.now();
let status, text;
try {
  const res = await fetch(base + path, { method, headers, body });
  status = res.status;
  text = await res.text();
} catch (e) { status = "ERR"; text = String(e); }
const ms = Date.now() - t0;
let pretty = text;
try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch {}
const reqShown = shown ?? (body === undefined ? "(no body)" : body.length > 4000 ? body.slice(0, 4000) + `... (${body.length} bytes)` : body);
const respShown = pretty.length > 12000 ? pretty.slice(0, 12000) + `\n... (truncated, ${pretty.length} chars)` : pretty;
mkdirSync(join(here), { recursive: true });
appendFileSync(join(here, `${tname}.md`),
  `\n### ${label}\n\n\`${new Date(t0).toISOString()}\` · ${ms} ms\n\n\`\`\`http\n${method} ${path}\n${Object.entries(headers).map(([k, v]) => `${k}: ${k === "authorization" ? "<redacted>" : v}`).join("\n")}\n\n${reqShown}\n\`\`\`\n\n**HTTP ${status}**\n\n\`\`\`json\n${respShown}\n\`\`\`\n`);
console.log(`HTTP ${status} (${ms} ms)`);
console.log(pretty.length > 3000 ? pretty.slice(0, 3000) + "\n...(truncated in console)" : pretty);
