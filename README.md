# Aegis — SLO-Driven Self-Healing Kubernetes Platform

**The problem, in plain words:** it is 2 AM and the payment service
starts failing. Normally a human gets paged, wakes up, hunts the bad
change, and rolls it back — 30–60 minutes of failed payments.

**What Aegis does:** it fixes that automatically in about a minute.
It watches real error rates (Prometheus), and when payments burn
their error budget too fast, a controller checks safety policy
(blast radius, freeze windows), rolls back / restarts the service,
verifies payments work again, and writes the incident report.
Detect → decide → fix → verify. No human paged for a known fault.

**Core loop (real, tested):** services emit RED metrics → Prometheus
recording rules compute multi-window burn rate → alert → controller
evaluates policy (blast radius, error budget, freeze windows, flap
damping) → automated action (reset fault / restart / rollback) →
verification probe → audit log + postmortem timeline.

## Run a payments recovery drill

From the repository root, use Node.js 20+ to run five local services on
loopback ports 28080–28084. No Docker, cloud account or package install
is needed.

```bash
node services/test/e2e-local.mjs
```

The test injects payment errors, waits for an alert and a resolved
incident, then checks that a new payment succeeds. It also kills and
restarts the local payments process under a test supervisor. Look for
`ALL E2E ASSERTIONS PASSED` and exit code 0. The test stops its services
on exit.

<details>
<summary>Inspect the drill with Docker Compose, Prometheus and Grafana</summary>

Use a disposable local checkout with Docker Compose v2, Bash, curl,
Node.js 20+ and Python 3. Run the blocks in the same shell. Compose
publishes service ports, so use an isolated development machine.

```bash
export AEGIS_ADMIN_TOKEN="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
docker compose up --build -d
```

Open the [dashboard](http://localhost:8080/dashboard),
[Prometheus](http://localhost:9090) or [Grafana](http://localhost:3000).
The following drill records existing incidents, injects a fault with
the local admin token, then sends traffic **while the fault is active**.
Some payment requests should fail during this step.

```bash
(
  set -e
  gateway=http://127.0.0.1:8080
  before=$(mktemp)
  trap 'rm -f "$before"' EXIT
  curl -fsS --retry 10 --retry-connrefused --retry-delay 2 "$gateway/health"
  node tools/loadgen.mjs --url "$gateway" --rps 20 --seconds 8
  curl -fsS "$gateway/incidents" > "$before"
  printf 'Authorization: Bearer %s\n' "${AEGIS_ADMIN_TOKEN:?Start the stack in this shell first}" |
    curl -fsS -H @- -H 'Content-Type: application/json' -d '{"errorRate":1}' "$gateway/chaos/payments"
  node tools/loadgen.mjs --url "$gateway" --rps 30 --seconds 6
  for i in {1..30}; do
    if curl -fsS "$gateway/incidents" | python3 tools/check-fresh-recovery.py "$before"; then
      curl -fsS -H 'Content-Type: application/json' -d '{"amount":100}' "$gateway/api/payments"
      exit 0
    fi
    sleep 2
  done
  echo "No new resolved payments incident. Check /alerts and /incidents." >&2
  exit 1
)
```

Look for `New payments fault resolved` followed by a successful payment.
The check ignores incidents that predate this run. If the fault request
returns HTTP 401, check that the shell and Compose services use the same
token. Leave authentication enabled. Stop the local stack when finished.

```bash
docker compose down
unset AEGIS_ADMIN_TOKEN
```

</details>

The optional [Aegis service sandbox](docs/live-sandbox.md) includes a
bounded incident drill and a Render deployment configuration. Hosted
availability is separate from local and CI verification.

Kubernetes: `helm install aegis deploy/helm/aegisops-live -n aegisops --create-namespace`
(canary + automated rollback: `deploy/rollouts/`).
Design doc: [docs/aegis-architecture.md](docs/aegis-architecture.md) ·
Runbooks: [docs/runbooks-live.md](docs/runbooks-live.md) ·
CI: `.github/workflows/e2e.yml` (compose e2e + kind e2e).

**Honest labels:** services/gateway/SLO engine/chaos/controller are
real and integration-tested. Compose/Helm/k8s are validated with
helm/kubectl and exercised in CI (compose + kind). Argo Rollouts and
Terraform Azure/AWS are deployable templates needing a real cluster /
cloud account; they are not currently provisioned. The browser
simulation below (AegisAI) is a separate, labelled simulation layer.

---

# AegisAI — Autonomous Multi-Agent SRE Platform

An extremely complex, end-to-end DevOps/SRE platform you can actually run:
a live interactive simulation of a production microservices platform with
an **AI layer** — a five-agent incident loop (Planner, Investigator,
Remediator, Critic, Communicator) with guardrails, TF-IDF runbook RAG
with citations, anomaly detection, forecasting and log mining — plus a
FastAPI backend, an MCP-style tool server, a Kubernetes operator template,
Terraform for **Azure and AWS**, Bicep, Helm + Argo CD GitOps,
policy-as-code, chaos engineering, Prometheus/Grafana observability,
dual CI/CD (GitHub Actions **and** Azure DevOps), ADRs, runbooks and a threat
model — built by **Subhasis Nanda**, Multi-Cloud DevOps Engineer (Azure + AWS)
/ SRE, AZ-400 certified, Bengaluru. (Originally AegisOps; rebranded AegisAI
with the AI upgrade.)

**Live demo:** https://subhasis0007.github.io/sre-command-center/

> **Honesty note:** the live UI is hosted free on GitHub Pages and every
> simulation runs locally in your browser with deterministic, unit-tested
> logic. The AI is **simulated/local**: deterministic agent scenarios,
> TF-IDF retrieval (not embeddings), classical statistics (z-score/EWMA,
> Holt-Winters, Drain-style log mining) — no LLM is called and no live
> telemetry is touched unless you bring your own API key. The
> Terraform/Bicep/Helm/Argo CD/operator files are complete, deployable
> templates for provisioning the same platform on AKS/EKS — they are **not**
> currently provisioned in a paid cloud account. Cost figures are labelled
> estimates from documented unit-price constants, not live cloud quotes.
> See [docs/ai-architecture.md](docs/ai-architecture.md) for the full
> design and limitations.

## Interactive modules (live UI)

| # | Module | What it does |
|---|--------|--------------|
| 1 | SLO & Error Budget | Allowed downtime, budget burn, achieved SLO, MTTR, SRE Workbook multi-window burn-rate alerts |
| 2 | Kubernetes Rightsizing | Requests vs allocatable, headroom, recommended requests/nodes, cost impact, warnings |
| 3 | CI/CD Pipeline Visualizer | Toggle stages → diagram + generated **GitHub Actions** and **Azure DevOps** YAML |
| 4 | Incident Runbook Generator | Severity + symptoms → structured runbook, copy/download Markdown |
| 5 | Topology & Cascading Failure | 8 services (api-gateway, orders, payments, inventory, auth, notifications, search, worker), dependency graph, tick simulation, blast radius |
| 6 | Chaos Engineering Lab | Pod kill, AZ failure, latency, packet loss, DB failover, noisy neighbor → detection/mitigation/recovery timeline, SLO budget impact |
| 7 | HPA Autoscaling Simulator | Traffic curve → replica timeline with scale-down stabilization window, CPU, cost, scale events |
| 8 | GitOps Reconciliation | Desired vs live drift (Argo CD style), sync waves, health/sync status, generated Argo CD Application YAML |
| 9 | Policy-as-Code Engine | 13 OPA/Kyverno-style rules over a deployment spec → weighted score, remediation, generated Kyverno ClusterPolicy |
| 10 | Multi-Cloud Cost Optimizer | Azure (AKS/APIM/ACR/Log Analytics) vs AWS (EKS/ALB/ECR/CloudWatch) line items, recommendation, savings levers |
| 11 | Incident Commander | Alert storm → dedupe/grouping, probable-root-cause ranking, escalation policy, generated postmortem |

All logic lives in pure functions (`calculators.js`, `platform.js`) shared by
the UI and the test suite — no DOM code in the engine, no CDN, no tracking,
works from `file://`.

## AI modules (AegisAI layer)

Seven AI modules in the live UI, mirrored by stdlib-only Python in
`backend/agents.py` — same scenarios, same guardrails, unit-tested on
both sides:

| # | AI module | What it does |
|---|-----------|--------------|
| 1 | Multi-Agent Incident Commander | Planner → Investigator → Remediator → Critic → Communicator loop over 5 scenarios (DB connection exhaustion, bad deploy, AZ outage, memory leak, cert expiry), tool registry, full trace |
| 2 | Runbook RAG Copilot | TF-IDF retrieval over 24 runbooks (14 in the Python mirror) with citations on every claim |
| 3 | Anomaly Detection | Z-score + EWMA baselines, isolation-style scoring over metric series |
| 4 | Capacity & SLO Forecasting | Holt-Winters-lite (level + trend + seasonality) forecasts |
| 5 | Log Intelligence | Drain-style template mining: group log lines, surface new/rare error templates |
| 6 | Blast Radius & Critical Path | Dependency-graph impact analysis grounding agent remediation decisions |
| 7 | Guardrails, Evaluation & BYO-Key LLM | Autonomy levels (observe/suggest/supervised/autonomous), unsafe-action blocking, confidence gates, deterministic evaluation, optional bring-your-own-key LLM |

Plus two non-UI AI surfaces:

- **MCP-style server** (`backend/mcp_server.py`) — JSON-RPC 2.0 over stdio
  following the Model Context Protocol shape (`initialize`, `tools/list`,
  `tools/call`, `ping`) exposing `slo_error_budget`, `topology_health`,
  `policy_evaluate`, `incident_run`, `runbook_search`, `anomaly_detect`.
  Stdlib-only, written from scratch (not an official SDK), simulated data.
- **Kubernetes operator template** (`operator/`) — kopf-style reconciler
  for an `AegisPolicy` CRD with `Ready`/`Degraded` conditions, events and
  least-privilege RBAC. Code-complete template, not running in a live
  cluster.

Design, guardrails, RAG/ML methods, evaluation and privacy:
[docs/ai-architecture.md](docs/ai-architecture.md).

## Live Digital Twin & War Room (`wow-engine.js`)

Six showpiece modules on simulated telemetry (deterministic, seeded):

| Module | What it does |
|--------|--------------|
| War Room | One-click synchronized incident replay: agent/chaos/log/trace/metric/comms streams, scrubber, health gauge |
| Digital Twin | Animated canvas topology — traffic particles, health pulses, fault injection, graph-diffusion cascade, click any service for metrics |
| Self-Healing Loop | Detect → diagnose → remediate → verify with verify-fail replan and guardrail-blocked actions |
| Predictive Autoscaling | Forecast-driven pre-scaling vs reactive HPA: violations, replica-minutes, cost compared |
| Attack Graph | 25 computed paths internet → crown-jewel DB, blast-radius explorer, greedy cut-set recommendations |
| Carbon + Cost Optimizer | Azure/AWS region cost vs CO₂ Pareto frontier (carbon intensity figures are labelled estimates) |

## Platform depth in this repo

- **`backend/`** — FastAPI service (`/healthz`, `/readyz`, topology, SLO,
  policy evaluation, chaos estimate, metrics summary), multi-stage non-root
  Dockerfile with healthcheck, pytest suite; plus `agents.py` (multi-agent
  orchestration, TF-IDF RAG, anomaly/forecast — stdlib only) and
  `mcp_server.py` (MCP-style JSON-RPC tool server over stdio).
- **`operator/`** — kopf-style Kubernetes operator template: `AegisPolicy`
  CRD, least-privilege RBAC, hardened Deployment, pure-Python reconcile core.
- **`infra/terraform/azure/`** — AKS (system + autoscaling user pools, 3 AZs,
  Azure CNI, workload identity, Container Insights), ACR, Key Vault,
  Log Analytics, APIM, `AcrPull` role assignment.
- **`infra/terraform/aws/`** — VPC (public/private, 2 AZs), EKS + managed node
  group, ECR (immutable, scan-on-push), KMS secrets encryption, CloudWatch.
- **`infra/bicep/`** — the Azure stack as Bicep + parameters file.
- **`deploy/helm/aegisops/`** — hardened chart: non-root, read-only rootfs,
  drop ALL capabilities, seccomp, probes, HPA (autoscaling/v2), ingress,
  default-deny NetworkPolicy, topology spread.
- **`deploy/argocd/` + `deploy/k8s/`** — Argo CD Application (automated sync,
  prune, self-heal, retry/backoff) and namespace guardrails (PSS, quota).
- **`pipelines/azure-pipelines.yml`** — Test → Build/push ACR → Trivy scan →
  Helm deploy behind environment approval.
- **`.github/workflows/`** — `ci.yml` (JS + Python tests, YAML/JSON lint,
  Docker build + smoke test, Helm lint/template) and `deploy.yml`
  (tests → GitHub Pages).
- **`observability/`** — Prometheus burn-rate recording/alert rules,
  Grafana dashboard JSON (10 panels).
- **`docs/`** — architecture (Mermaid), AI architecture (agents, RAG, ML,
  MCP, operator, guardrails, evaluation), 5 runbooks mapped to alerts,
  3 ADRs (GitOps, multi-cloud, policy-as-code), STRIDE threat model,
  chaos game-day plan with abort criteria.

## Architecture

```
Developers ──► GitHub Actions / Azure DevOps ──► ACR / ECR ──► Argo CD ──► AKS / EKS
     (lint · test · SAST · Trivy scan)              (GitOps sync, waves, self-heal)
Users ──► APIM / ALB (auth, rate limits, TLS) ──► api-gateway ──► orders ──► payments
                                                              ├─► inventory ──► search
                                                              └─► notifications / worker
Key Vault / KMS (secrets) · Prometheus + Grafana (SLO/burn rate) · Log Analytics / CloudWatch
Kyverno policy gate · HPA autoscaling · NetworkPolicy default-deny
```

```mermaid
flowchart LR
    subgraph AI["AegisAI layer - simulated/local"]
        PL[Planner] --> IN[Investigator<br/>tools + TF-IDF RAG]
        IN --> RE[Remediator] --> CR{Critic<br/>guardrails}
        CR -->|allowed| EX[Execute - simulated]
        CR -->|blocked / approval| HU[Human]
        EX --> CO[Communicator<br/>status + postmortem]
    end
    subgraph Platform["SRE platform"]
        GW[APIM / ALB] --> SVC[api-gateway / orders / payments]
        SVC --> DB[(postgres-primary)]
        ARGO[Argo CD GitOps] --> AKS[AKS / EKS]
        PROM[Prometheus + Grafana] -.-> SVC
        KY[Kyverno policy gate] -.-> AKS
        OP[AegisPolicy operator<br/>template] -.-> AKS
    end
    MCP[MCP-style server<br/>tools over stdio] --> IN
    IN -.->|read-only tools| PROM
    CR -.->|policy rules| KY
```

See [docs/architecture.md](docs/architecture.md) for the full diagram,
data flow, scaling model and failure-mode table.
AI design: [docs/ai-architecture.md](docs/ai-architecture.md).

## Run locally

```bash
git clone https://github.com/Subhasis0007/sre-command-center.git
cd sre-command-center

# Static UI (no build step)
python3 -m http.server 8000        # http://localhost:8000

# Unit tests — JS suites (Node 18+): calculators, platform, AI modules
node --test tests/*.test.mjs

# Backend API + Python suites (API, agents, MCP)
cd backend && pip install -r requirements.txt
uvicorn main:app --reload          # http://localhost:8000/docs
pip install pytest httpx           # test-only deps
pytest -q                          # backend/tests/: test_api, test_agents, test_mcp

# MCP-style server (JSON-RPC 2.0 over stdio; one request per line)
python3 mcp_server.py
# {"jsonrpc":"2.0","id":1,"method":"tools/list"}
# {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"incident_run","arguments":{"scenario_id":"bad-deploy"}}}

# Kubernetes operator template (pure-Python demo, no cluster needed)
cd ../operator && python3 aegis_operator.py
# Real run: pip install kopf kubernetes && kubectl apply -f crd-aegispolicy.yaml -f rbac.yaml
#           kopf run aegis_operator.py --namespace aegisai

# Backend in Docker
docker build -t aegisops-api backend/
docker run -p 8000:8000 aegisops-api
```

## Deploy the platform (templates)

```bash
# Azure
cd infra/terraform/azure && terraform init && terraform plan
# AWS
cd infra/terraform/aws && terraform init && terraform plan
# Kubernetes (either cloud)
helm upgrade --install aegisops deploy/helm/aegisops -n aegisops --create-namespace
kubectl apply -f deploy/argocd/application.yaml   # GitOps takes over
```

Review variables, SKUs and costs first — APIM Developer and NAT gateways are
the usual surprise line items; both are called out in the module READMEs.

## CI/CD

- **GitHub Actions `ci.yml`** — JS tests, Python compile + pytest, YAML/JSON
  lint, Docker build with live `/healthz` smoke test, Helm lint + template.
- **GitHub Actions `deploy.yml`** — tests, then GitHub Pages publish
  (Settings → Pages → Source: GitHub Actions).
- **Azure DevOps `pipelines/azure-pipelines.yml`** — the same delivery flow
  for Azure: test, build/push to ACR, Trivy gate, approved Helm deploy to AKS.

## Repo map

```
sre-command-center/
├── index.html · styles.css          # AegisAI UI shell + theme
├── calculators.js · app.js          # SLO / rightsizing / pipeline / runbook
├── platform.js · platform-ui.js     # topology, chaos, HPA, GitOps, policy,
│                                    #   multi-cloud cost, incident commander
├── tests/                           # Node test suites (calculators,
│                                    #   platform, AI modules)
├── backend/                         # FastAPI + agents.py (multi-agent/
│                                    #   RAG/ML) + mcp_server.py + pytest
├── operator/                        # kopf-style AegisPolicy operator
│                                    #   template (CRD, RBAC, Deployment)
├── infra/terraform/{azure,aws}/     # AKS/APIM/ACR/KV · EKS/ECR/VPC
├── infra/bicep/                     # Azure stack as Bicep
├── deploy/helm/aegisops/            # hardened Helm chart
├── deploy/argocd/ · deploy/k8s/     # GitOps app + namespace guardrails
├── pipelines/azure-pipelines.yml    # Azure DevOps delivery pipeline
├── .github/workflows/{ci,deploy}.yml
├── observability/                   # Prometheus rules + Grafana dashboard
└── docs/                            # architecture, ai-architecture,
                                     #   runbooks, ADRs, threat model,
                                     #   chaos game days
```

## Author

- **Subhasis Nanda** — Multi-Cloud DevOps (Azure + AWS) · SRE · AZ-400
- GitHub: https://github.com/Subhasis0007
- LinkedIn: https://www.linkedin.com/in/subhasis-n-278524190

## License

MIT — see [LICENSE](LICENSE).
