// Remediator: the platform's approved fixes, applied to the real files (pull, like a GitOps agent).
//
// Every 3 s it asks the platform for pending remediation orders (GET /api/live/remediations?feed=LIVE&status=pending),
// applies each one exactly once, and reports the result (POST /api/live/remediations/{id}). See PROTOCOL.md,
// "Real remediation". The platform never writes these files itself.
//
//   - mesh field  (DestinationRule, VirtualService, EnvoyFilter, ConfigMap): the JSON leaf is set back to `toValue`,
//     keeping its JSON type; "(absent)" deletes it. Written atomically (temp file + rename).
//   - Deployment image (services/<svc>.mjs): the exact earlier file content is restored from .state/blobs/.
//   - the live value must still be `fromValue`; if someone changed it since the plan, nothing is touched and the
//     order is reported failed ("the world changed").
// The write is announced to the change watcher first, so the resulting revision is recorded as the platform's own
// (service account), and its id is reported back as `revertRevisionId`.

import { rename, readFile, writeFile } from "node:fs/promises";
import { flattenObject, PLATFORM_SERVICE_ACCOUNT, sha } from "./changes.mjs";

const POLL_MS = 3000;
const REVISION_WAIT_MS = 6000;
const ABSENT = "(absent)";

/**
 * @param {{ platform: string, token?: string, feed?: string, changes: import("./changes.mjs").ChangeWatcher,
 *           log: (rec: { tsMs: number, service: string, level: string, message: string, traceId: null }) => void }} o
 */
export function startRemediator(o) {
  const base = o.platform.replace(/\/+$/, "");
  const feed = o.feed ?? "LIVE";
  const listUrl = `${base}/api/live/remediations?feed=${encodeURIComponent(feed)}&status=pending`;
  const headers = (json) => ({ ...(json ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) });
  const changes = o.changes;
  const say = (level, message) => o.log({ tsMs: Date.now(), service: "demo-mesh-sync", level, message, traceId: null });

  /** id → the report already made (re-sent as is while the platform still lists the order as pending). */
  const done = new Map();
  const inFlight = new Set();
  let stopped = false;
  let timer = null;
  let lastProblem = null;

  // ---------- platform calls ----------

  async function fetchPending() {
    let res;
    try {
      res = await fetch(listUrl, { headers: headers(false), signal: AbortSignal.timeout(10_000) });
    } catch {
      return null; // platform down: try again quietly
    }
    if (!res.ok) {
      // 404: a platform without remediation orders. Anything else: say it once, not every 3 s.
      const problem = `HTTP ${res.status}`;
      if (res.status !== 404 && problem !== lastProblem) say("warning", `platform remediation: could not list orders (${problem}${res.status === 401 ? ": check LIVE_INGEST_TOKEN" : ""})`);
      lastProblem = problem;
      await res.text().catch(() => {});
      return null;
    }
    lastProblem = null;
    const doc = await res.json().catch(() => null);
    return Array.isArray(doc?.remediations) ? doc.remediations : [];
  }

  async function report(id, body) {
    try {
      const res = await fetch(`${base}/api/live/remediations/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text().catch(() => "");
      if (res.ok) return "ok";
      if (res.status === 409) {
        say("warning", `platform remediation ${id}: the platform already has a different result for it (409): ${text.slice(0, 160)}`);
        return "ok";
      }
      return `HTTP ${res.status}`;
    } catch (e) {
      return e?.cause?.code ?? e?.message ?? "unreachable";
    }
  }

  // ---------- one order ----------

  async function handle(order) {
    let outcome;
    try {
      outcome = await apply(order);
    } catch (e) {
      outcome = { status: "failed", detail: `could not apply: ${e?.message ?? e}`, revertRevisionId: null };
    }
    done.set(order.id, outcome);
    const head = `platform remediation ${order.id}`;
    if (outcome.status === "applied") say("info", `${head}: ${outcome.summary ?? outcome.detail}`);
    else say("warning", `${head}: failed: ${outcome.detail}`);
    const { summary: _s, ...body } = outcome;
    const r = await report(order.id, body);
    if (r !== "ok") say("warning", `${head}: result not delivered yet (${r}); will retry`);
    else outcome.reported = true;
  }

  async function apply(order) {
    // Already applied (e.g. the mesh restarted before reporting): the revert revision is in the persisted history.
    const prior = changes.revisionsOfRemediation(order.id);
    if (prior.length) return appliedResult(order, prior, "(already applied)");

    const rev = locateRevision(order);
    if (order.objectKind === "Deployment") return applyDeployment(order, rev);
    return applyMesh(order, rev);
  }

  function locateRevision(order) {
    const byId = changes.findRevision(order.revisionId);
    if (byId) return byId;
    const fields = splitList(order.field);
    const froms = splitList(order.fromValue, fields.length);
    for (let i = changes.revisions.length - 1; i >= 0; i--) {
      const r = changes.revisions[i];
      if (r.objectKind !== order.objectKind || r.objectName !== order.objectName) continue;
      const k = fields.indexOf(r.field);
      if (k >= 0 && (froms?.[k] === undefined || r.currentValue === froms[k])) return r;
    }
    return null;
  }

  // ---------- Deployment: restore the earlier file content ----------

  async function applyDeployment(order, rev) {
    const svc = order.objectName;
    const abs = rev?.abs ?? changes.codeFileOf(svc);
    const tag = (v) => (v && v !== ABSENT ? String(v).split(":").pop().trim().toLowerCase() : null);
    const fromTag = tag(order.fromValue);
    const toTag = tag(order.toValue);
    if (!toTag) return failed(`no image to roll back to (toValue "${order.toValue}")`);

    let cur;
    try {
      cur = await readFile(abs);
    } catch (e) {
      return failed(`cannot read services/${svc}.mjs: ${e.code ?? e.message}`);
    }
    const curTag = sha(cur).slice(0, 7);
    if (fromTag && curTag !== fromTag) return failed(`the world changed since the plan: ${order.field} is registry.local/${svc}:${curTag}, expected ${order.fromValue}`);

    // The content to restore: the revision's own previous content when its tag matches, else any kept content with that tag.
    let target = rev?.prevHash && rev.prevHash.startsWith(toTag) ? rev.prevHash : null;
    let buf = target ? await changes.readBlob(target) : null;
    if (!buf) {
      for (const h of await changes.findBlobs(toTag)) {
        buf = await changes.readBlob(h);
        if (buf) {
          target = h;
          break;
        }
      }
    }
    if (!buf) return failed(`the content of image ${order.toValue} was not kept (no .state/blobs/${toTag}…), so services/${svc}.mjs cannot be restored; undo the change by hand`);

    changes.expectChange(abs, target, attributionOf(order));
    await atomicWrite(abs, buf);
    const revs = await waitForRevisions(order.id);
    return appliedResult(order, revs, null, { what: "image", from: curTag, to: target.slice(0, 7), file: `services/${svc}.mjs` });
  }

  // ---------- mesh object: set the leaves back ----------

  async function applyMesh(order, rev) {
    const abs = rev?.abs ?? changes.meshFileOf(order.objectKind, order.objectName);
    if (!abs) return failed(`unknown object kind ${order.objectKind}`);
    const fields = splitList(order.field);
    const froms = splitList(order.fromValue, fields.length);
    const tos = splitList(order.toValue, fields.length);
    if (!fields.length) return failed("the order names no field");
    if (!froms || !tos) return failed(`cannot pair ${fields.length} fields with their values ("${order.fromValue}" → "${order.toValue}")`);

    let text;
    try {
      text = (await readFile(abs, "utf-8")).replace(/^﻿/, "");
    } catch (e) {
      return failed(`cannot read ${relOf(abs)}: ${e.code ?? e.message}`);
    }
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      return failed(`${relOf(abs)} is not valid JSON right now (${e.message}); the world changed since the plan`);
    }
    const flat = flattenObject(obj);
    for (let i = 0; i < fields.length; i++) {
      const cur = flat[fields[i]] ?? ABSENT;
      if (cur !== froms[i]) return failed(`the world changed since the plan: ${fields[i]} is ${cur}, expected ${froms[i]}`);
    }

    // The earlier content, when kept, tells each leaf's JSON type (and its exact formatting, see below).
    const prevBuf = rev?.prevHash ? await changes.readBlob(rev.prevHash) : null;
    let prevObj = null;
    try {
      prevObj = prevBuf ? JSON.parse(prevBuf.toString("utf-8").replace(/^﻿/, "")) : null;
    } catch {
      prevObj = null;
    }

    const next = JSON.parse(JSON.stringify(obj));
    for (let i = 0; i < fields.length; i++) {
      const path = leafPath(obj, fields[i]);
      if (tos[i] === ABSENT) deleteLeaf(next, path);
      else setLeaf(next, path, typed(tos[i], getLeaf(obj, path), prevObj ? getLeaf(prevObj, leafPath(prevObj, fields[i])) : undefined, fields[i]));
    }
    const nextFlat = flattenObject(next);
    for (let i = 0; i < fields.length; i++) {
      if ((nextFlat[fields[i]] ?? ABSENT) !== tos[i]) return failed(`could not set ${fields[i]} to ${tos[i]} (got ${nextFlat[fields[i]] ?? ABSENT})`);
    }

    // Byte-for-byte when the result is exactly the earlier content; otherwise 2-space JSON.
    let out = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, "utf-8");
    if (prevObj && sameFlat(flattenObject(prevObj), nextFlat) && sameMeta(prevObj, next)) out = prevBuf;
    const hash = sha(out);
    changes.expectChange(abs, hash, attributionOf(order));
    await atomicWrite(abs, out);
    const revs = await waitForRevisions(order.id);
    const short = (f) => f.split(".").slice(-1)[0];
    return appliedResult(order, revs, null, {
      what: fields.map(short).join(", "),
      from: froms.join(", "),
      to: tos.join(", "),
      file: relOf(abs),
    });
  }

  // ---------- helpers ----------

  function attributionOf(order) {
    return { revisionId: order.revisionId ?? null, incidentId: order.incidentId, actionId: order.actionId, approvedBy: order.approvedBy ?? order.actor, remediationId: order.id };
  }

  async function waitForRevisions(id) {
    const until = Date.now() + REVISION_WAIT_MS;
    for (;;) {
      const revs = changes.revisionsOfRemediation(id);
      if (revs.length || Date.now() >= until) return revs;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  function appliedResult(order, revs, note, w) {
    const revertRevisionId = revs.length ? revs[revs.length - 1].id : null;
    const obj = `${order.objectKind}/${order.objectName}`;
    const change = w ? `${obj} ${w.what} ${w.from} → ${w.to}` : obj;
    const cause = order.revisionId ?? "the change";
    const summary = `reverted ${cause} (${change}) for ${order.incidentId}, approved by ${order.approvedBy ?? order.actor}${note ? ` ${note}` : ""}${revertRevisionId ? ` → ${revertRevisionId}` : ""}`;
    const detail = `${w ? `${w.file} restored: ${w.what} ${w.from} → ${w.to}` : `${obj} already restored`}; recorded as ${revertRevisionId ?? "(revision not yet recorded)"} by ${PLATFORM_SERVICE_ACCOUNT}`;
    return { status: "applied", detail, revertRevisionId, summary };
  }

  function failed(detail) {
    return { status: "failed", detail, revertRevisionId: null };
  }

  const relOf = (abs) => {
    const p = abs.split("\\").join("/");
    const i = p.lastIndexOf("/demo-mesh/");
    return i >= 0 ? p.slice(i + "/demo-mesh/".length) : p;
  };

  // ---------- loop ----------

  async function poll() {
    if (stopped) return;
    try {
      const orders = await fetchPending();
      for (const order of orders ?? []) {
        if (stopped) break;
        if (!order?.id || (order.feed && order.feed !== feed) || (order.status && order.status !== "pending")) continue;
        const prev = done.get(order.id);
        if (prev) {
          // Applied before but the platform has not got the result: send the same result again, apply nothing.
          if (!prev.resending) {
            prev.resending = true;
            const { summary: _s, reported: _r, resending: _x, ...body } = prev;
            const r = await report(order.id, body);
            prev.resending = false;
            if (r === "ok") prev.reported = true;
          }
          continue;
        }
        if (inFlight.has(order.id)) continue;
        inFlight.add(order.id);
        try {
          await handle(order);
        } finally {
          inFlight.delete(order.id);
        }
      }
    } finally {
      if (!stopped) timer = setTimeout(poll, POLL_MS);
    }
  }
  timer = setTimeout(poll, 500);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    /** For tests: orders handled so far (id → result). */
    results: () => new Map(done),
  };
}

// ---------- value / path helpers ----------

/** "a,b" → ["a","b"] for a multi-field order; one field keeps its value whole (values may contain commas). */
function splitList(s, n) {
  if (s === undefined || s === null) return n === undefined ? [] : null;
  const str = String(s);
  if (n === undefined) return str.split(",").map((x) => x.trim()).filter(Boolean);
  if (n === 1) return [str];
  const parts = str.split(",").map((x) => x.trim());
  return parts.length === n ? parts : null;
}

/** Field (as in a revision) → path into the object: spec leaves have no "spec." prefix; data.<KEY> and metadata.* keep one key. */
function leafPath(obj, field) {
  let f = String(field);
  const meta = /^metadata\.(labels|annotations)\.(.+)$/.exec(f);
  if (meta) return ["metadata", meta[1], meta[2]];
  // ConfigMap data keys may contain dots: the rest of the field is one key.
  const data = /^data\.(.+)$/.exec(f);
  if (data && (obj?.kind === "ConfigMap" || (obj?.data !== undefined && obj?.spec === undefined))) return ["data", data[1]];
  if (f.startsWith("spec.")) f = f.slice(5);
  const out = ["spec"];
  for (const part of f.split(".")) {
    const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!m) {
      out.push(part);
      continue;
    }
    if (m[1]) out.push(m[1]);
    for (const idx of m[2].matchAll(/\[(\d+)\]/g)) out.push(Number(idx[1]));
  }
  return out;
}

function getLeaf(obj, path) {
  let v = obj;
  for (const k of path) {
    if (v === null || typeof v !== "object") return undefined;
    v = v[k];
  }
  return v;
}

function setLeaf(obj, path, value) {
  let v = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i];
    if (v[k] === null || typeof v[k] !== "object") v[k] = typeof path[i + 1] === "number" ? [] : {};
    v = v[k];
  }
  v[path[path.length - 1]] = value;
}

function deleteLeaf(obj, path) {
  const parent = getLeaf(obj, path.slice(0, -1));
  if (parent === null || typeof parent !== "object") return;
  const k = path[path.length - 1];
  if (Array.isArray(parent) && typeof k === "number") parent.splice(k, 1);
  else delete parent[k];
}

/** The JSON value for `s`: the type of the current leaf, else of the earlier content's leaf, else inferred (never for ConfigMap data). */
function typed(s, current, earlier, field) {
  const like = current !== undefined && current !== null ? current : earlier;
  if (typeof like === "number") {
    const n = Number(s);
    return Number.isFinite(n) ? n : s;
  }
  if (typeof like === "boolean") return s === "true" ? true : s === "false" ? false : s;
  if (typeof like === "string") return s;
  if (/^data\./.test(field)) return s;
  if (s === "null") return null;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if (s === "true" || s === "false") return s === "true";
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function sameFlat(a, b) {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

function sameMeta(a, b) {
  return JSON.stringify({ apiVersion: a.apiVersion, kind: a.kind, metadata: a.metadata }) === JSON.stringify({ apiVersion: b.apiVersion, kind: b.kind, metadata: b.metadata });
}

async function atomicWrite(abs, buf) {
  const tmp = `${abs}.remediate-${process.pid}.tmp`;
  await writeFile(tmp, buf);
  await rename(tmp, abs);
}
