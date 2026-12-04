// The "kubelet + deployment controller" of the demo mesh: one forked process (pod) per service.
//
// Pushes the mesh state and the endpoints to every pod, restarts crashed pods with CrashLoopBackOff backoff
// (1 s, 2 s, 4 s, 8 s, capped at 10 s; reset after 30 s healthy), and rolls out new code: a healthy pod hot-swaps
// the module (no downtime, new pod name); a crashlooping pod is restarted at once with the new code.

import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SERVICES, SERVICE_IDS } from "./topology.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOST = join(HERE, "service-host.mjs");
const BACKOFF_START = 1000;
const BACKOFF_MAX = 10_000;
const HEALTHY_RESET_MS = 30_000;

const podName = (svc, version) => `${svc}-${String(version).slice(0, 5)}-${randomBytes(3).toString("hex").slice(0, 5)}`;

export class Supervisor {
  /**
   * @param {{ changes: import("./changes.mjs").ChangeWatcher, collector: import("./collector.mjs").Collector,
   *           echo?: (svc: string, stream: "out"|"err", line: string) => void, onEvent?: (text: string) => void }} o
   */
  constructor(o) {
    this.changes = o.changes;
    this.collector = o.collector;
    this.echo = o.echo ?? (() => {});
    this.onEvent = o.onEvent ?? (() => {});
    this.pods = new Map();
    this.stopping = false;
    this.timer = null;
    for (const svc of SERVICE_IDS) {
      const version = this.changes.codeVersion(svc);
      this.pods.set(svc, {
        svc,
        child: null,
        pod: podName(svc, version),
        version,
        ready: false,
        restarts: 0,
        notReady: null,
        backoffMs: BACKOFF_START,
        healthySince: null,
        restartTimer: null,
        crashError: null,
        stderrTail: [],
      });
    }
  }

  start() {
    for (const svc of SERVICE_IDS) this.spawn(svc);
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const p of this.pods.values()) if (p.ready && p.healthySince && now - p.healthySince > HEALTHY_RESET_MS) p.backoffMs = BACKOFF_START;
    }, 5000);
  }

  log(service, level, message) {
    this.collector.addLog({ tsMs: Date.now(), service, level, message, traceId: null });
  }

  spawn(svc) {
    const p = this.pods.get(svc);
    if (this.stopping) return;
    clearTimeout(p.restartTimer);
    p.restartTimer = null;
    p.crashError = null;
    p.stderrTail = [];
    p.version = this.changes.codeVersion(svc);
    const child = fork(HOST, [svc], {
      env: { ...process.env, POD_NAME: p.pod, CODE_VERSION: p.version, SERVICE_ID: svc },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    p.child = child;
    const lines = (stream, kind) => {
      let buf = "";
      stream.setEncoding("utf-8");
      stream.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, "");
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          if (kind === "err") {
            p.stderrTail.push(line);
            if (p.stderrTail.length > 20) p.stderrTail.shift();
          }
          this.echo(svc, kind, line);
        }
      });
    };
    lines(child.stdout, "out");
    lines(child.stderr, "err");
    child.on("message", (m) => this.onMessage(svc, child, m));
    child.on("error", (e) => {
      p.crashError ??= e.message;
    });
    child.on("exit", (code, signal) => this.onExit(svc, child, code, signal));
    this.sendTo(child, { type: "mesh", mesh: this.changes.meshState() });
    this.sendTo(child, { type: "endpoints", endpoints: this.endpoints() });
  }

  sendTo(child, msg) {
    try {
      if (child && child.connected) child.send(msg);
    } catch {
      /* the pod is gone; its exit handler takes over */
    }
  }

  broadcast(msg) {
    for (const p of this.pods.values()) this.sendTo(p.child, msg);
  }

  endpoints() {
    const out = {};
    for (const [svc, p] of this.pods) out[svc] = { port: SERVICES[svc].port, pod: p.pod, ready: p.ready };
    return out;
  }

  onMessage(svc, child, m) {
    const p = this.pods.get(svc);
    if (!m || typeof m !== "object" || p.child !== child) {
      if (m?.type === "tel") this.collector.ingest(m);
      return;
    }
    if (m.type === "tel") this.collector.ingest(m);
    else if (m.type === "ready") {
      const wasReady = p.ready;
      p.ready = true;
      p.notReady = null;
      p.healthySince = Date.now();
      if (m.pod) p.pod = m.pod;
      if (!wasReady) this.onEvent(`${svc}: ready (${p.pod})`);
      this.broadcast({ type: "endpoints", endpoints: this.endpoints() });
    } else if (m.type === "crash") {
      p.crashError = String(m.error ?? "crashed");
    }
  }

  onExit(svc, child, code, signal) {
    // Ctrl+C reaches every process in the console at once: give our own shutdown a moment to start, so a pod
    // that exits because of it is not reported as a crash.
    setTimeout(() => this.handleExit(svc, child, code, signal), 300);
  }

  handleExit(svc, child, code, signal) {
    const p = this.pods.get(svc);
    if (p.child !== child) return; // an old pod we replaced on purpose
    p.child = null;
    if (this.stopping) return;
    p.ready = false;
    p.healthySince = null;
    p.restarts += 1;
    const exitCode = code ?? (signal ? 137 : 1);
    p.notReady = { name: p.pod, reason: "CrashLoopBackOff", last_termination: "Error" };
    this.log("kubelet", "warning", `Back-off restarting failed container ${svc} in pod ${p.pod} (CrashLoopBackOff); last state: Terminated, reason: Error, exit code ${exitCode}`);
    const why = p.crashError ?? (p.stderrTail.filter((l) => /error|exception|cannot|failed/i.test(l)).slice(-1)[0] || p.stderrTail.slice(-1)[0]) ?? `exited with code ${exitCode}`;
    this.log(svc, "error", `container ${svc} in pod ${p.pod} terminated: ${why}`);
    this.onEvent(`${svc}: crashed (exit ${exitCode}): ${why}; restarting in ${p.backoffMs / 1000}s`);
    this.broadcast({ type: "endpoints", endpoints: this.endpoints() });
    const wait = p.backoffMs;
    p.backoffMs = Math.min(BACKOFF_MAX, p.backoffMs * 2);
    p.restartTimer = setTimeout(() => this.spawn(svc), wait);
  }

  /** The mesh state changed: push it to every pod. */
  onMesh(mesh) {
    this.broadcast({ type: "mesh", mesh });
  }

  /** services/<svc>.mjs changed: a new "image". */
  onCode(svc, version) {
    const p = this.pods.get(svc);
    if (!p || this.stopping) return;
    p.version = version;
    p.pod = podName(svc, version);
    p.restarts = 0;
    p.notReady = null;
    p.backoffMs = BACKOFF_START;
    if (p.child && p.ready) {
      this.sendTo(p.child, { type: "reload", version, pod: p.pod });
      this.onEvent(`${svc}: rolling out new code (${p.pod})`);
    } else {
      // Crashlooping or still starting: replace the pod now with the new code.
      const old = p.child;
      p.child = null;
      p.ready = false;
      if (old) old.kill();
      this.onEvent(`${svc}: new code while not ready; starting ${p.pod} now`);
      this.spawn(svc);
    }
    this.broadcast({ type: "endpoints", endpoints: this.endpoints() });
  }

  allReady() {
    return [...this.pods.values()].every((p) => p.ready);
  }

  /** The context.pods block of a snapshot. */
  podsContext() {
    const out = {};
    for (const [svc, p] of this.pods) {
      out[svc] = {
        desired: 1,
        ready: p.ready ? 1 : 0,
        restarts: p.restarts,
        names: [p.pod],
        ...(p.notReady ? { not_ready: [p.notReady] } : {}),
      };
    }
    return out;
  }

  notReady() {
    return [...this.pods.values()].filter((p) => !p.ready).map((p) => p.svc);
  }

  podOf(svc) {
    return this.pods.get(svc)?.pod ?? svc;
  }

  stop() {
    this.stopping = true;
    clearInterval(this.timer);
    const waits = [];
    for (const p of this.pods.values()) {
      clearTimeout(p.restartTimer);
      const c = p.child;
      if (!c || c.exitCode !== null) continue;
      waits.push(
        new Promise((resolve) => {
          c.once("exit", resolve);
          setTimeout(resolve, 3000);
        }),
      );
      try {
        c.kill();
      } catch {
        /* already gone */
      }
    }
    return Promise.all(waits);
  }
}
