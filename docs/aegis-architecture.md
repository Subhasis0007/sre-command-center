# Aegis — SLO-Driven Self-Healing Kubernetes Platform

> Design doc. The pitch in one line: **services emit RED metrics →
> Prometheus recording rules compute multi-window burn rate → alert →
> controller evaluates policy (blast radius, error budget, freeze
> windows, flap damping) → automated action (reset / restart /
> rollback) → verification probe → audit log + postmortem timeline.**

## 1. System overview

```
            ┌────────────┐   /api/*    ┌──────────┐
 clients ──▶│  gateway   │────────────▶│  orders  │──┐
            │ SLO engine │             ├──────────┤  │ /metrics
            │ /status    │────────────▶│ payments │──┤ (RED)
            │ /alerts    │             ├──────────┤  │
            └─────┬──────┘             │inventory │──┘
                  │ budget             └────┬─────┘
                  ▼                         │ /health + chaos state
            ┌────────────┐            ┌─────▼──────┐
            │ Prometheus │◀── scrape ─│ controller │ policy engine
            │ recording  │            │ audit log  │ reset/restart/
            │ rules      │            └────────────┘ rollback + verify
            └─────┬──────┘
                  ▼
            Alertmanager ──▶ page / ticket        Grafana (RED/SLO)
            Argo Rollouts AnalysisTemplate ──▶ canary abort on burn
```

Components (all real, zero-dependency Node services):

| Component | Responsibility |
|---|---|
| orders / payments / inventory | Business APIs; `/health`, `/ready`, Prometheus `/metrics` (RED), chaos endpoints |
| gateway | Routing, aggregate health, SLO/error-budget engine polling real `/metrics`, `/alerts`, chaos proxy, live dashboard |
| controller | Policy-gated remediation, verification probes, incidents, audit log, postmortems |
| Prometheus | Recording rules (error ratio + burn rate 5m/30m/1h/6h), multi-window alerts |
| Alertmanager | Page vs ticket routing, inhibition (down suppresses burn) |
| Grafana | Provisioned RED/SLO/burn/budget dashboard |
| Argo Rollouts | Canary steps gated by AnalysisTemplate on burn rate |

## 2. The core loop, precisely

1. **Emit**: every business request increments
   `http_requests_total{service,route,status}` and duration sums.
   Chaos faults (latency/error injection, process kill) are first-class
   endpoints so drills exercise the identical path as real faults.
2. **Compute**: recording rules derive error ratio and burn rate
   (`error_ratio / 0.001` for a 99.9% target) over 5m/30m/1h/6h.
   The gateway SLO engine computes the same quantities dependency-free
   for local runs and exposes budget remaining as a gauge.
3. **Alert**: multi-window, multi-burn-rate (Google SRE workbook):
   page at 14.4x (1h+5m), ticket at 6x (6h+30m), with a traffic floor
   so low-volume noise cannot page.
4. **Decide**: controller policy (pure, unit-tested):
   - *Blast radius*: max concurrent remediations + max % of fleet;
     beyond cap → page human, do not act.
   - *Freeze windows*: non-critical actions deferred; down-service
     restart still allowed (availability > freeze discipline).
   - *Error budget*: budget <10% escalates reset → rollback.
   - *Flap damping*: ≥5 actions/hour/service → page human.
5. **Act**: reset fault (config rollback), restart (Docker API in
   Compose; liveness probe in k8s), rollback (reset+restart locally;
   Argo Rollouts abort in k8s).
6. **Verify**: health green **and** chaos cleared, polled up to 30s;
   incident only resolves on verified recovery.
7. **Record**: every decision/action/resolution in the audit log
   (JSONL + `/audit`); per-incident postmortem markdown generated
   from the timeline (`/incidents/:id/postmortem`). Transient
   outages that self-recover are still recorded.

## 3. Design tradeoffs

- **Zero-dependency services** vs framework: no npm supply chain,
  identical behavior local/Compose/k8s, tiny images. Cost: hand-rolled
  routing/metrics — acceptable at this scale, would adopt
  prom-client + Fastify past ~10 services.
- **Pull-based metrics (Prometheus)** vs push: pull gives free
  liveness (`up`), backpressure, and service discovery via k8s SD.
  Cost: short-lived jobs need Pushgateway — none here.
- **Controller polling health** vs operator/CRD watch: polling is
  simple, environment-agnostic (Compose has no API server), and the
  1s interval is fine for minute-scale SLOs. Cost: no event-driven
  reaction, O(n) polls. At scale this becomes a k8s operator with
  informers (see §5); the policy engine carries over unchanged.
- **Single-replica controller** (Recreate strategy): one remediation
  brain avoids split-brain double actions without leader election.
  Cost: controller downtime = no automation (alerts still fire;
  liveness probes still restart). Production: leader-elected
  replicas with lease, or shard by namespace.
- **Docker socket in Compose**: enables real container restart
  locally. It is root-equivalent — demo-only, documented in the
  compose file. In k8s this is replaced by probes + RBAC-scoped API.
- **In-memory state** (orders/payments/stock, incidents, audit):
  keeps the demo honest and runnable anywhere. Production: Postgres
  for business data, audit to append-only storage (S3/Object Lock),
  incidents to the paging system of record.
- **Chaos endpoints in the service** vs external fault injection
  (Litmus/Chaos Mesh): in-process chaos is deterministic and testable
  in CI without cluster privileges. Production drills should also run
  node/AZ-level chaos externally; the detection/remediation path is
  the same.

## 4. Failure modes

| Failure | Detection | Automated response | Residual risk |
|---|---|---|---|
| Bad deploy (error spike) | Fast-burn alert; canary analysis | Rollouts abort; controller rollback if budget critical | Errors during detection window burn budget |
| Process crash / kill | `up==0`, health poll | Restart policy / liveness; controller verifies; transient incident audited | CrashLoop if root cause persists → flap damping pages human |
| Latency fault (slow dep) | Chaos gauge; duration metrics; burn via timeouts | Reset fault; HPA scales gateway | p95 SLO not yet alerted separately — add latency burn |
| Controller down | `aegis_up{controller}` absent; open-incident alert stale | Liveness restarts it; alerts still page humans | No automation until back; single replica |
| Prometheus down | Scrape gaps; gateway SLO engine still computes locally | Alertmanager dead-man's switch (add Watchdog alert) | Burn alerts blind; controller health path still works |
| Alert storm (fleet-wide fault) | Many firing alerts | Inhibition rules; blast-radius cap stops automation cascade | Human must declare incident; automation intentionally stands down |
| Clock skew / freeze misconfig | Policy reason in audit log | Freeze never blocks down-service restart | Wrong freeze window defers resets — audit makes it visible |
| Metrics cardinality explosion | Prometheus head series growth | Route labels are templated (`/orders/:id`), never raw IDs | New route with raw IDs would blow up series — lint in CI |

## 5. Scaling limits — what breaks at 1,000 services

1. **Polling controller**: 1,000 services × 1s health polls = 1,000
   req/s of pure overhead and a thundering herd on recovery.
   → Shard controllers by namespace/team; move to k8s informers
   (watch, not poll) + workqueue with rate limiting and jitter.
2. **Prometheus single instance**: 1,000 services × ~50 series =
   50k+ series per replica set, recording-rule evaluation over 6h
   windows gets expensive. → Thanos/Cortex/Mimir with recording
   rules at the query layer, federation per cluster, downsampling.
3. **Burn-rate alert cardinality**: per-service multi-window alerts
   = 1,000s of alert instances; Alertmanager grouping/inhibition
   must be hierarchical (team → service) or on-call drowns.
   → SLOs defined per user journey, not per microservice; services
   inherit journey SLOs.
4. **Policy blast radius**: a global cap of 1 is absurd at 1,000
   services; caps must be per-domain with a global circuit breaker
   (e.g. >5% fleet unhealthy = stop all automation, declare major
   incident — correlated failure means automation assumptions break).
5. **Audit/incident storage**: in-memory + JSONL dies. → Append-only
   event store, incident API backed by DB, retention + legal hold.
6. **Gateway as choke point**: single gateway tier becomes the
   availability ceiling. → Per-domain gateways / service mesh
   (Envoy) with SLO telemetry at the mesh layer.
7. **Chaos blast radius in prod**: in-process chaos endpoints must be
   auth-gated, audited, and disabled by default outside drills;
   external chaos (Chaos Mesh) with namespace-scoped RBAC.
8. **Config sprawl**: freeze windows, budgets, thresholds per service
   need a config service with versioning + review, not env vars.

## 6. What is real vs template (honest labels)

- **Real and tested locally**: services, gateway, SLO engine, chaos,
  controller policy + remediation + verification, audit/postmortem,
  load generators, local integration test, policy unit tests.
- **Real, validated by tooling, exercised in CI**: Docker Compose
  stack (incl. Prometheus/Alertmanager/Grafana provisioning),
  Helm chart (lint/template), k8s manifests (client dry-run),
  kind end-to-end job, recording/alert rules (promtool-style YAML +
  live query in compose CI).
- **Template / needs a real cluster**: Argo Rollouts canary +
  AnalysisTemplate (requires Rollouts controller + in-cluster
  Prometheus), Terraform Azure/AWS (fmt/validate; not applied),
  Grafana dashboard (provisioned; visual check needs running stack).

## 7. Interview talking points

- Why multi-window burn rate beats static error-rate thresholds
  (detection time vs false positives, budget math).
- Why automation needs policy gates (blast radius, freeze, flap
  damping) — the 2021-era lesson that auto-remediation without
  guardrails turns incidents into outages.
- Verification probes: "action taken" ≠ "recovered"; incidents close
  on evidence.
- Audit-first automation: every automated decision reconstructable.


## Automation storm protection

A single-flight control poll prevents overlapping asynchronous decisions.
The remediation slot is reserved synchronously before admission I/O.
The controller reserves a per-service cooldown using the existing shared
state adapter's SET NX/TTL semantics (`ACTION_COOLDOWN_MS`, default 30000);
when Redis is configured but unavailable or degraded, automatic mutations
are deferred instead of falling back to isolated in-memory admission.
A deferred cooldown does not claim an idempotency key or consume an
action budget. The health sample is refreshed before writing. Each
admitted attempt has a distinct incident+attempt+action idempotency key.

Verification performs only reads and requires two consecutive healthy
observations. A failed verification moves to `verification_failed`,
sets a local retry cooldown, and sends any subsequent action through
the policy gate, consuming the hourly action budget
(`MAX_ACTIONS_PER_HOUR`, default 5). A failed HTTP reset is recorded.
Docker restart requests have a bounded timeout.

A frozen or human-escalated service that recovers independently
resolves the original incident without new mutations. New telemetry:
`aegis_controller_skipped_ticks_total`, `aegis_active_remediations`,
`aegis_verification_failures_total`. The action counter and hourly
budget no longer depend on the bounded audit display. The shared
cooldown survives controller restarts if Redis is available; the total
hourly budget, incident state, and fleet-wide slot limit are still
process-local. Distributed leader fencing and durable hourly budgets are
separate production-hardening work. Verification checks health and
injected-fault state, not independent business transactions.

The HTTP fixture tests real authenticated reset POSTs, slow SLO lookup
relative to the poll frequency, simultaneous faults and a persistently
failing service. They check that actual reset requests match audited
attempts, the flap cap holds, only one slot is used, and blocked incidents
resolve after independent recovery.
