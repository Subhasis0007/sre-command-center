"use strict";
/**
 * Aegis remediation controller (port 8084).
 *
 * Core loop: RED metrics -> SLO burn alert -> POLICY evaluation
 * (blast radius, freeze windows, error budget, flap damping) ->
 * automated action (reset fault / restart / rollback) ->
 * verification probe -> audit log + postmortem timeline.
 *
 * Actions are real in every environment:
 *  - reset_fault: POST /chaos/reset on the service (config rollback)
 *  - restart: Docker API restart when a socket is mounted (Compose);
 *    otherwise Compose restart policy / k8s liveness probe revives
 *    the process and the controller verifies.
 *  - rollback: reset + restart; in Kubernetes with Argo Rollouts the
 *    AnalysisTemplate aborts the canary automatically on burn-rate
 *    breach (deploy/rollouts/), controller records + verifies.
 * Transient outages that recover before the remediation delay are
 * still recorded as resolved incidents (audit completeness).
 *
 * Endpoints: /health /metrics /incidents /incidents/:id/postmortem
 *            /audit /status
 * Env: *_URL per service, GATEWAY_URL (SLO budget source),
 * POLL_MS, REMEDIATE_DELAY_MS, FREEZE_WINDOWS="22:00-06:00",
 * VERIFY_INTERVAL_MS, VERIFY_TIMEOUT_MS, ACTION_COOLDOWN_MS,
 * MAX_ACTIONS_PER_HOUR, MAX_CONCURRENT_REMEDIATIONS, DOCKER_SOCKET, AUDIT_LOG (JSONL path).
 */
const http = require("node:http");
const fs = require("node:fs");
const { sendJson } = require("../shared/service");
const { evaluatePolicy, parseFreezeWindows } = require("./policy");
const { log: slog, requestId, tokenOk, authHeaders, RateLimiter,
        IdempotencyStore, validateConfig, rules, AuditWriter,
        gracefulShutdown } = require("../shared/hardening");
const { createState } = require("../shared/state");

const SERVICES = {
  orders: process.env.ORDERS_URL || "http://localhost:8081",
  payments: process.env.PAYMENTS_URL || "http://localhost:8082",
  inventory: process.env.INVENTORY_URL || "http://localhost:8083",
};
const GATEWAY_URL = process.env.GATEWAY_URL || "http://localhost:8080";
const PORT = Number(process.env.PORT) || 8084;
function boundedInt(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}
const POLL_MS = boundedInt("POLL_MS", 1000, 10, 60000);
const REMEDIATE_DELAY_MS = boundedInt("REMEDIATE_DELAY_MS", 3000, 1, 3600000);
const VERIFY_INTERVAL_MS = boundedInt("VERIFY_INTERVAL_MS", 1000, 10, 60000);
const VERIFY_TIMEOUT_MS = boundedInt("VERIFY_TIMEOUT_MS", 30000, VERIFY_INTERVAL_MS, 300000);
const ACTION_COOLDOWN_MS = boundedInt("ACTION_COOLDOWN_MS", 30000, 0, 3600000);
const VERIFY_SUCCESS_SAMPLES = 2;
const DOCKER_SOCKET = process.env.DOCKER_SOCKET || "";
const AUDIT_LOG = process.env.AUDIT_LOG || "";
const POLICY_CONFIG = {
  maxConcurrent: boundedInt("MAX_CONCURRENT_REMEDIATIONS", 1, 1, 100),
  maxActionsPerHour: boundedInt("MAX_ACTIONS_PER_HOUR", 5, 1, 100),
  freezeWindows: parseFreezeWindows(process.env.FREEZE_WINDOWS || ""),
};
validateConfig("controller", [["PORT", PORT, rules.port],
  ["POLL_MS", POLL_MS, rules.positive],
  ["REMEDIATE_DELAY_MS", REMEDIATE_DELAY_MS, rules.positive],
  ["GATEWAY_URL", GATEWAY_URL, rules.url],
  ["AEGIS_ADMIN_TOKEN", process.env.AEGIS_ADMIN_TOKEN || "", rules.token]]);
const adminToken = process.env.AEGIS_ADMIN_TOKEN || "";
if (!adminToken) slog("error", "controller", "AEGIS_ADMIN_TOKEN unset: admin endpoints UNAUTHENTICATED (local dev only)");
const limiter = new RateLimiter({ capacity: 600, refillPerSec: 100 });
const stateStore = createState();
const idempotency = new IdempotencyStore();
const auditWriter = new AuditWriter(AUDIT_LOG,
  { maxBytes: Number(process.env.AUDIT_MAX_BYTES || 5 * 1024 * 1024) });
let draining = false;
const startedAt = Date.now();

const incidents = [];
const audit = [];
let incidentSeq = 0;
const state = new Map();
const actionTimes = new Map(); // independent from bounded audit display history
let tickRunning = false;
let skippedTicks = 0;
let totalActions = 0;
let verificationFailures = 0;

function auditLog(event) {
  const entry = { ts: new Date().toISOString(), ...event };
  audit.push(entry);
  if (audit.length > 500) audit.shift();
  auditWriter.write(entry); // JSONL + size rotation, mode 0600
  return entry;
}

function log(incident, msg) {
  incident.timeline.push({ ts: new Date().toISOString(), msg });
  slog("info", "controller", msg, { service: incident.service, incident: incident.id });
}

async function getHealth(base) {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { up: false };
    return { up: true, ...(await res.json()) };
  } catch { return { up: false }; }
}

async function budgetFor(name) {
  try {
    const res = await fetch(`${GATEWAY_URL}/slo`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const report = await res.json();
    const svc = report.services.find((s) => s.service === name);
    return svc ? svc.budgetRemainingPct : null;
  } catch { return null; }
}

function dockerRestart(container) {
  return new Promise((resolve) => {
    if (!DOCKER_SOCKET || !fs.existsSync(DOCKER_SOCKET)) return resolve(false);
    const req = http.request(
      { socketPath: DOCKER_SOCKET, path: `/containers/${container}/restart?t=2`, method: "POST" },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode < 300)); },
    );
    req.on("error", () => resolve(false));
    req.setTimeout(5000, () => req.destroy());
    req.end();
  });
}

function actionsLastHour(name) {
  const cutoff = Date.now() - 3600_000;
  const recent = (actionTimes.get(name) || []).filter((ts) => ts > cutoff);
  actionTimes.set(name, recent);
  return recent.length;
}
function recordAction(name, incident, decision) {
  actionsLastHour(name);
  actionTimes.get(name).push(Date.now());
  totalActions++;
  auditLog({ type: "action", service: name, incident: incident.id,
             action: decision.action, reason: decision.reason });
}
function activeRemediations() {
  return [...state.values()].filter((s) => s.remediating).length;
}

function harmfulHealth(health) {
  return !health.up || !!(health.chaos &&
    (health.chaos.errorRate >= 0.2 || health.chaos.latencyMs >= 1000));
}
function recoveredHealth(health) {
  return health.up && !health.chaos?.active;
}
function resolveIncident(name, incident, explanation, extra = {}) {
  if (incident.state === "resolved") return;
  incident.state = "resolved";
  incident.resolvedTs = new Date().toISOString();
  log(incident, explanation);
  auditLog({ type: "resolved", service: name, incident: incident.id, ...extra });
}
function clearState(st) {
  st.badSince = null;
  st.incident = null;
  st.wasBad = false;
  st.badReason = null;
  st.healthySamples = 0;
  st.retryAfter = 0;
}

async function verifyRecovery(name, base, incident) {
  // Verification is observation-only. Any new mutation is a new action
  // and must return to the policy gate (including flap and freeze checks).
  const deadline = performance.now() + VERIFY_TIMEOUT_MS;
  let consecutive = 0;
  while (performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(VERIFY_INTERVAL_MS, deadline - performance.now())));
    const h = await getHealth(base);
    consecutive = recoveredHealth(h) ? consecutive + 1 : 0;
    if (consecutive >= VERIFY_SUCCESS_SAMPLES) {
      resolveIncident(name, incident, "verification passed (two consecutive healthy probes, chaos cleared) — incident resolved");
      return true;
    }
  }
  return false;
}

function deferAttempt(st, incident, stateName, reason) {
  incident.state = stateName;
  st.retryAfter = Date.now() + Math.max(100, Math.min(ACTION_COOLDOWN_MS, 1000));
  if (incident.lastPolicyDecision !== stateName) {
    incident.lastPolicyDecision = stateName;
    log(incident, reason);
    auditLog({ type: "policy", service: incident.service, incident: incident.id,
               action: stateName, reason });
  }
}

async function remediate(name, base, incident, decision) {
  const st = state.get(name);
  st.remediating = true; // reserve slot BEFORE shared-state or network awaits
  st.healthySamples = 0;
  let idemKey = null;
  let actionStarted = false;
  try {
    // Shared-state adapter normally falls back to memory on Redis errors.
    // Fail closed for mutation coordination instead of double-dispatching
    // from isolated fallback maps. The normal local lab uses MemoryState.
    if (stateStore.kind === "redis" && !(await stateStore.healthy())) {
      deferAttempt(st, incident, "deferred_state", "shared cooldown state unavailable; no automated mutation");
      return;
    }
    if (ACTION_COOLDOWN_MS > 0) {
      // Atomic per-service cooldown reservation; includes restart actions.
      // A denied cooldown does not consume the idempotency key/action budget.
      const admitted = await stateStore.set(`aegis:cooldown:${name}`, Date.now(),
        { ttlMs: ACTION_COOLDOWN_MS, nx: true });
      if (stateStore.kind === "redis" && stateStore.degraded) {
        deferAttempt(st, incident, "deferred_state", "shared cooldown state degraded; no automated mutation");
        return;
      }
      if (!admitted) {
        deferAttempt(st, incident, "deferred_cooldown", "shared action cooldown active; deferring without mutation");
        return;
      }
    }
    // Health can change while acquiring the cooldown. Re-check before I/O;
    // if the fault changed category, return to policy instead of using a stale action.
    const health = await getHealth(base);
    if (!harmfulHealth(health) || (decision.action === "restart") !== !health.up || draining) {
      deferAttempt(st, incident, "deferred_recheck", "health or shutdown state changed; re-evaluate before mutation");
      return;
    }
    const attempt = (incident.attempts || 0) + 1;
    idemKey = `aegis:action:${incident.id}:${attempt}:${decision.action}`;
    if (!idempotency.claim(idemKey).fresh) {
      deferAttempt(st, incident, "deferred_duplicate", "duplicate attempt suppressed");
      return;
    }
    incident.attempts = attempt;
    incident.lastPolicyDecision = null;
    incident.state = "remediating";
    recordAction(name, incident, decision);
    actionStarted = true;
    log(incident, `policy decision: ${decision.action} — ${decision.reason}`);
    if (decision.action === "reset_fault" || decision.action === "rollback") {
      try {
        const response = await fetch(`${base}/chaos/reset`, { method: "POST", headers: authHeaders(adminToken), signal: AbortSignal.timeout(2000) });
        log(incident, response.ok ? "fault reset sent (config rollback)" : `fault reset rejected (HTTP ${response.status})`);
      } catch { log(incident, "fault reset failed; verification is read-only"); }
    }
    if (decision.action === "restart" || decision.action === "rollback") {
      const container = process.env[`CONTAINER_${name.toUpperCase()}`] || `aegisops-${name}`;
      const restarted = await dockerRestart(container);
      log(incident, restarted
        ? `docker restart issued for container ${container}`
        : "no docker socket; relying on compose restart policy / k8s liveness probe");
    }
    if (await verifyRecovery(name, base, incident)) {
      idempotency.complete(idemKey, "resolved");
      clearState(st);
    } else {
      incident.state = "verification_failed";
      verificationFailures++;
      st.retryAfter = Date.now() + ACTION_COOLDOWN_MS;
      idempotency.complete(idemKey, "verification_failed");
      log(incident, "verification timed out; no extra mutation, any retry requires a new policy decision");
      auditLog({ type: "verification_failed", service: name, incident: incident.id });
    }
  } catch {
    if (!actionStarted) {
      deferAttempt(st, incident, "deferred_state", "coordination failed; no automated mutation");
    } else {
      incident.state = "verification_failed";
      verificationFailures++;
      st.retryAfter = Date.now() + ACTION_COOLDOWN_MS;
      if (idemKey) idempotency.complete(idemKey, "verification_failed");
      log(incident, "remediation failed; retry requires a new policy decision");
      auditLog({ type: "verification_failed", service: name, incident: incident.id });
    }
  } finally { st.remediating = false; }
}

function openIncident(name, reason) {
  const incident = {
    id: `inc-${++incidentSeq}`, service: name, state: "remediating",
    openedTs: new Date().toISOString(), reason, timeline: [],
  };
  incidents.push(incident);
  auditLog({ type: "opened", service: name, incident: incident.id, reason });
  log(incident, `incident opened (${reason})`);
  return incident;
}

function observeHealthy(name, st, health) {
  if (st.remediating) return; // verification owns the active incident
  if (!st.wasBad && !st.incident) return;
  if (!recoveredHealth(health)) {
    st.healthySamples = 0;
    return;
  }
  st.healthySamples++;
  if (st.healthySamples < VERIFY_SUCCESS_SAMPLES) return;
  if (!st.incident && st.wasBad) {
    st.incident = openIncident(name, `${st.badReason || "service_down"}_transient`);
  }
  if (st.incident && st.incident.state !== "resolved") {
    resolveIncident(name, st.incident, "recovered without another automated action (two healthy probes)",
                    { selfRecovered: true });
  }
  clearState(st);
}

async function runTick() {
  for (const [name, base] of Object.entries(SERVICES)) {
    if (!state.has(name)) state.set(name, {
      badSince: null, incident: null, remediating: false, wasBad: false,
      healthySamples: 0, retryAfter: 0, badReason: null,
    });
    const st = state.get(name);
    // Do not compete with an ongoing action or close its incident from a poll.
    if (st.remediating) continue;
    let health = await getHealth(base);
    if (!harmfulHealth(health)) {
      observeHealthy(name, st, health);
      continue;
    }
    st.healthySamples = 0;
    if (!st.wasBad) st.badReason = health.up ? "harmful_fault" : "service_down";
    st.wasBad = true;
    if (!st.badSince) st.badSince = Date.now();
    if (Date.now() - st.badSince < REMEDIATE_DELAY_MS || Date.now() < st.retryAfter) continue;
    const budget = await budgetFor(name);
    // Budget lookup can be slow; never act on a stale health sample.
    health = await getHealth(base);
    if (!harmfulHealth(health)) {
      observeHealthy(name, st, health);
      continue;
    }
    const decision = evaluatePolicy({
      up: health.up, chaos: health.chaos,
      budgetRemainingPct: budget,
      activeRemediations: activeRemediations(),
      fleetSize: Object.keys(SERVICES).length,
      actionsLastHour: actionsLastHour(name),
      now: new Date(), config: POLICY_CONFIG,
    });

    if (decision.action === "none") continue;
    if (decision.action === "defer_freeze" || decision.action === "page_human") {
      if (!st.incident || st.incident.state === "resolved") {
        st.incident = openIncident(name, health.up ? "harmful_fault" : "service_down");
      }
      const policyKey = `${decision.action}:${decision.reason}`;
      st.incident.state = decision.action === "page_human" ? "paged_human" : "deferred_freeze";
      if (st.incident.lastPolicyDecision !== policyKey) {
        st.incident.lastPolicyDecision = policyKey;
        log(st.incident, `policy decision: ${decision.action} — ${decision.reason}`);
        auditLog({ type: "policy", service: name, incident: st.incident.id,
                   action: decision.action, reason: decision.reason });
      }
      continue;
    }

    if (!st.incident || st.incident.state === "resolved") {
      st.incident = openIncident(name, health.up ? "harmful_fault" : "service_down");
    }
    // Slot is reserved synchronously by remediate before it awaits I/O.
    void remediate(name, base, st.incident, decision);
  }
}

async function tick() {
  if (draining) return false;
  if (tickRunning) { skippedTicks++; return false; }
  tickRunning = true;
  try {
    await runTick();
    return true;
  } catch {
    auditLog({ type: "controller_error", reason: "poll failed; next tick will retry" });
    return false;
  } finally {
    tickRunning = false;
  }
}

function postmortem(incident) {
  const lines = [
    `# Postmortem ${incident.id} — ${incident.service}`,
    ``,
    `- Reason: ${incident.reason}`,
    `- Opened: ${incident.openedTs}`,
    `- Resolved: ${incident.resolvedTs || "open"}`,
    `- State: ${incident.state}`,
    ``, `## Timeline`,
    ...incident.timeline.map((t) => `- ${t.ts} — ${t.msg}`),
    ``, `## Detection / remediation`,
    `Detected by controller health + chaos polling and SLO burn-rate`,
    `alerting; remediated under policy (blast radius, freeze windows,`,
    `error budget, flap damping); recovery verified by consecutive healthy probes; verification is read-only.`,
    ``, `## Follow-ups`,
    `- [ ] Confirm root cause (chaos drill vs real fault)`,
    `- [ ] Check error budget impact for ${incident.service}`,
    `- [ ] Tune alert thresholds if detection was slow/noisy`,
  ];
  return lines.join("\n") + "\n";
}

const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://localhost").pathname;
  const rid = requestId(req);
  res.setHeader("x-request-id", rid);
  const rl = limiter.allow(req.socket.remoteAddress || "unknown");
  if (!rl.ok) { res.setHeader("retry-after", String(rl.retryAfterSec));
    return sendJson(res, 429, { error: "rate_limited", requestId: rid }); }
  if (p === "/live") return sendJson(res, 200, { status: "ok", service: "controller", requestId: rid });
  if (p === "/ready") return sendJson(res, draining ? 503 : 200,
    { status: draining ? "draining" : "ok", service: "controller",
      stateBackend: stateStore.kind, requestId: rid });
  if (p === "/health") {
    return sendJson(res, 200, {
      status: "ok", service: "controller",
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      watching: Object.keys(SERVICES),
      openIncidents: incidents.filter((i) => i.state !== "resolved").length,
    });
  }
  if (p === "/metrics") {
    const open = incidents.filter((i) => i.state !== "resolved").length;
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    return res.end(
      `aegis_up{service="controller"} 1\n` +
      `# HELP aegis_open_incidents Currently open remediation incidents.\n` +
      `# TYPE aegis_open_incidents gauge\naegis_open_incidents ${open}\n` +
      `# HELP aegis_incidents_total Total incidents handled.\n` +
      `# TYPE aegis_incidents_total counter\naegis_incidents_total ${incidents.length}\n` +
      `# HELP aegis_remediation_actions_total Automated actions taken.\n` +
      `# TYPE aegis_remediation_actions_total counter\n` +
      `aegis_remediation_actions_total ${totalActions}\n` +
      `# TYPE aegis_controller_skipped_ticks_total counter\naegis_controller_skipped_ticks_total ${skippedTicks}\n` +
      `# TYPE aegis_verification_failures_total counter\naegis_verification_failures_total ${verificationFailures}\n` +
      `# TYPE aegis_active_remediations gauge\naegis_active_remediations ${activeRemediations()}\n`);
  }
  if (p === "/incidents") { if (!tokenOk(req, adminToken)) return sendJson(res, 401, { error: "unauthorized", requestId: rid }); return sendJson(res, 200, { incidents: incidents.slice(-50) }); }
  const pm = p.match(/^\/incidents\/([\w-]+)\/postmortem$/);
  if (pm) {
    const incident = incidents.find((i) => i.id === pm[1]);
    if (!incident) return sendJson(res, 404, { error: "incident_not_found" });
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return res.end(postmortem(incident));
  }
  if (p === "/audit") { if (!tokenOk(req, adminToken)) return sendJson(res, 401, { error: "unauthorized", requestId: rid }); return sendJson(res, 200, { audit: audit.slice(-200) }); }
  if (p === "/status") {
    if (!tokenOk(req, adminToken)) return sendJson(res, 401, { error: "unauthorized", requestId: rid });
    return sendJson(res, 200, {
      policy: POLICY_CONFIG,
      services: Object.fromEntries([...state.entries()].map(([n, s]) => [n, {
        badSince: s.badSince, remediating: s.remediating,
        retryAfter: s.retryAfter || null,
        incident: s.incident ? s.incident.id : null,
      }])),
    });
  }
  return sendJson(res, 404, { error: "not_found", path: p });
});

const drain = gracefulShutdown(server, { service: "controller",
  onShutdown: () => { draining = true; } });
if (require.main === module) {
  server.listen(PORT, () => slog("info", "controller", "listening",
    { port: PORT, watching: Object.keys(SERVICES), auth: Boolean(adminToken),
      stateBackend: stateStore.kind }));
  setInterval(() => { void tick(); }, POLL_MS);
}
module.exports = { server, incidents, audit, tick, stateStore, shutdown: drain.shutdown };
