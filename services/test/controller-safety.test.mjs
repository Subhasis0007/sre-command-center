import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}
const url = (server) => `http://127.0.0.1:${server.address().port}`;
async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}
async function waitFor(label, fn, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch {}
    await sleep(40);
  }
  throw new Error(`timeout: ${label}`);
}

async function harness(overrides = {}) {
  const token = randomUUID();
  const services = {};
  const servers = [];
  let activeWrites = 0, maxWrites = 0;
  for (const name of ["orders", "payments", "inventory"]) {
    const state = { bad: false, persistent: false, resets: 0 };
    const server = await listen(async (req, res) => {
      if (req.url === "/health") {
        return send(res, 200, { service: name, status: "ok",
          chaos: { active: state.bad, errorRate: state.bad ? 1 : 0, latencyMs: 0 } });
      }
      if (req.url === "/chaos/reset" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, {});
        state.resets++;
        activeWrites++;
        maxWrites = Math.max(maxWrites, activeWrites);
        await sleep(100);
        if (!state.persistent) state.bad = false;
        activeWrites--;
        return send(res, 200, { active: state.bad });
      }
      return send(res, 404, {});
    });
    services[name] = { ...state, state, url: url(server) };
    servers.push(server);
  }
  const gateway = await listen(async (req, res) => {
    // Slower than poll interval: the old setInterval(tick) could overlap.
    await sleep(180);
    send(res, 200, { services: Object.keys(services).map((service) => ({ service, budgetRemainingPct: 80 })) });
  });
  servers.push(gateway);
  const portProbe = await listen((req, res) => send(res, 200, {}));
  const port = portProbe.address().port;
  await close(portProbe);
  const child = spawn(process.execPath, [path.join(ROOT,"services/controller/server.js")], {
    env: { ...process.env, PORT: String(port), POLL_MS: "30", REMEDIATE_DELAY_MS: "1",
      VERIFY_INTERVAL_MS: "50", VERIFY_TIMEOUT_MS: "350", ACTION_COOLDOWN_MS: "150",
      MAX_CONCURRENT_REMEDIATIONS: "1", MAX_ACTIONS_PER_HOUR: "2", FREEZE_WINDOWS: "",
      DOCKER_SOCKET: "", AUDIT_LOG: "", REDIS_URL: "", AEGIS_ADMIN_TOKEN: token, GATEWAY_URL: url(gateway),
      ORDERS_URL: services.orders.url, PAYMENTS_URL: services.payments.url,
      INVENTORY_URL: services.inventory.url, ...overrides },
    stdio: ["ignore","pipe","pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const json = async (route) => (await fetch(base + route, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000) })).json();
  const cleanup = async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await Promise.all(servers.map(close));
  };
  try {
    await waitFor("controller ready", async () => (await json("/health")).status === "ok");
    return { services, json, metrics: async () => (await fetch(base+"/metrics")).text(),
      maxWrites: () => maxWrites, logs: () => log.slice(-8000), cleanup };
  } catch (error) {
    await cleanup();
    throw new Error(`${error.message}\n${log}`);
  }
}
const events = (report, type, service) => report.audit.filter((a) => a.type === type && (!service || a.service === service));

test("simultaneous incidents: non-overlapping policy ticks and one active remediation slot", { timeout: 60000 }, async () => {
  const h = await harness();
  try {
    h.services.orders.state.bad = true;
    h.services.payments.state.bad = true;
    await waitFor("both resolved", async () => {
      const { incidents } = await h.json("/incidents");
      return ["orders","payments"].every((name) => incidents.some((i) => i.service === name && i.state === "resolved"));
    });
    const report = await h.json("/audit");
    const writes = events(report, "action");
    assert.equal(writes.length, 2);
    assert.equal(h.services.orders.state.resets, 1);
    assert.equal(h.services.payments.state.resets, 1);
    assert.equal(h.maxWrites(), 1);
    const first = writes[0];
    const firstResolved = report.audit.findIndex((a) => a.type === "resolved" && a.service === first.service);
    const secondAction = report.audit.findIndex((a) => a.type === "action" && a.service !== first.service);
    assert(firstResolved >= 0 && firstResolved < secondAction, "second remediation started before first verified recovery");
    const metrics = await h.metrics();
    assert.match(metrics, /aegis_controller_skipped_ticks_total [1-9]\d*/);
  } catch (error) { console.error(h.logs()); throw error; } finally { await h.cleanup(); }
});

test("persistent fault: verification performs zero hidden writes, flap cap holds, paged incident self-resolves", { timeout: 60000 }, async () => {
  const h = await harness();
  try {
    const service = h.services.inventory.state;
    service.persistent = true;
    service.bad = true;
    const paged = await waitFor("flap damping pages human", async () => {
      const { incidents } = await h.json("/incidents");
      return incidents.find((i) => i.service === "inventory" && i.state === "paged_human");
    });
    await sleep(600);
    const report = await h.json("/audit");
    assert.equal(events(report, "action", "inventory").length, 2);
    assert.equal(events(report, "verification_failed", "inventory").length, 2);
    assert.equal(service.resets, 2, "verification must not send extra reset mutations");
    assert(events(report, "policy", "inventory").some((a) => /flap damping/.test(a.reason)));
    service.bad = false; // independent operator recovery, not another automated action
    await waitFor("same incident resolved", async () => (await h.json("/incidents")).incidents
      .some((i) => i.id === paged.id && i.state === "resolved"));
    assert.equal(service.resets, 2);
    const metrics = await h.metrics();
    assert.match(metrics, /aegis_remediation_actions_total 2\n/);
    assert.match(metrics, /aegis_verification_failures_total 2\n/);
  } catch (error) { console.error(h.logs()); throw error; } finally { await h.cleanup(); }
});

test("freeze defer: no mutation and same incident resolves when service recovers", { timeout: 60000 }, async () => {
  const hhmm = (d) => `${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`;
  const now = Date.now();
  const freeze = `${hhmm(new Date(now-3600000))}-${hhmm(new Date(now+3600000))}`;
  const h = await harness({ FREEZE_WINDOWS: freeze });
  try {
    const service = h.services.payments.state;
    service.bad = true;
    const deferred = await waitFor("freeze deferred incident", async () => (await h.json("/incidents")).incidents
      .find((i) => i.service === "payments" && i.state === "deferred_freeze"));
    assert.equal(service.resets, 0);
    service.bad = false;
    await waitFor("same freeze incident resolved", async () => (await h.json("/incidents")).incidents
      .some((i) => i.id === deferred.id && i.state === "resolved"));
    assert.equal(events(await h.json("/audit"), "action", "payments").length, 0);
    assert.equal(service.resets, 0);
  } catch (error) { console.error(h.logs()); throw error; } finally { await h.cleanup(); }
});

test("a denied shared cooldown does not consume the next incident's action key", { timeout: 60000 }, async () => {
  const h = await harness({ ACTION_COOLDOWN_MS: "5000" });
  try {
    const service = h.services.orders.state;
    service.bad = true;
    const first = await waitFor("initial incident resolved", async () =>
      (await h.json("/incidents")).incidents.find((i) => i.service === "orders" && i.state === "resolved"));
    assert.equal(service.resets, 1);
    service.bad = true;
    const second = await waitFor("cooldown deferral", async () =>
      (await h.json("/incidents")).incidents.find((i) => i.id !== first.id && i.service === "orders" && i.state === "deferred_cooldown"));
    assert.equal(service.resets, 1);
    await waitFor("new attempt after cooldown", async () =>
      (await h.json("/incidents")).incidents.some((i) => i.id === second.id && i.state === "resolved"));
    assert.equal(service.resets, 2);
    assert.equal(events(await h.json("/audit"), "action", "orders").length, 2);
  } catch (error) { console.error(h.logs()); throw error; } finally { await h.cleanup(); }
});

test("configured shared-state outage defers mutation instead of accepting memory fallback", { timeout: 60000 }, async () => {
  const unavailable = await listen((req,res) => send(res,200,{}));
  const redis = `redis://127.0.0.1:${unavailable.address().port}`;
  await close(unavailable);
  const h = await harness({ REDIS_URL: redis });
  try {
    const service = h.services.inventory.state;
    service.bad = true;
    const deferred = await waitFor("shared state unavailable", async () =>
      (await h.json("/incidents")).incidents.find((i) => i.service === "inventory" && i.state === "deferred_state"));
    assert.equal(service.resets, 0);
    assert.equal(events(await h.json("/audit"), "action", "inventory").length, 0);
    service.bad = false;
    await waitFor("same incident resolves", async () =>
      (await h.json("/incidents")).incidents.some((i) => i.id === deferred.id && i.state === "resolved"));
    assert.equal(service.resets, 0);
  } catch (error) { console.error(h.logs()); throw error; } finally { await h.cleanup(); }
});
