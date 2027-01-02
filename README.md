# SRE Command Center

**Free SRE tools that run in your browser — no signup, no backend, no tracking.**
SLO & error-budget calculator with forecast/what-if simulator, Kubernetes rightsizing, CI/CD pipeline YAML generator
(GitHub Actions + Azure DevOps), incident runbook generator, and interactive
chaos / HPA / GitOps / policy simulators. Plus a tested self-healing payments drill
you can run locally.

[![CI](https://github.com/Subhasis0007/sre-command-center/actions/workflows/ci.yml/badge.svg)](https://github.com/Subhasis0007/sre-command-center/actions/workflows/ci.yml)
[![Deploy](https://github.com/Subhasis0007/sre-command-center/actions/workflows/deploy.yml/badge.svg)](https://github.com/Subhasis0007/sre-command-center/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Live demo](https://img.shields.io/badge/live%20demo-GitHub%20Pages-brightgreen.svg)](https://subhasis0007.github.io/sre-command-center/)

### ▶ [Try it live — subhasis0007.github.io/sre-command-center](https://subhasis0007.github.io/sre-command-center/)

[![SRE Command Center SLO and error budget calculator](docs/screenshot.png)](https://subhasis0007.github.io/sre-command-center/)

If a tool here saves you a spreadsheet or a YAML-writing session, a ⭐ helps other
SREs find it.

## The tools (live UI)

| Tool | What it does |
|---|---|
| **SLO & Error Budget** | Allowed downtime, budget burn, achieved SLO, MTTR, SRE Workbook multi-window burn-rate alerts |
| **Error Budget Forecast & What-If** | When the budget runs out at current/what-if pace, scenario table + chart, shareable link, Markdown report export |
| **Queueing & Latency Budget** | Single-worker M/M/1 estimate of capacity, load, mean queue wait and response time against a budget |
| **Kubernetes Rightsizing** | Requests vs allocatable, headroom, recommended requests/nodes, cost impact, warnings |
| **CI/CD Pipeline Generator** | Toggle stages → diagram + generated **GitHub Actions** and **Azure DevOps** YAML |
| **Incident Runbook Generator** | Severity + symptoms → structured runbook, copy/download Markdown |
| **Topology & Cascading Failure** | 8 services, dependency graph, tick simulation, blast radius |
| **Chaos Engineering Lab** | Pod kill, AZ failure, latency, packet loss, DB failover → detection/mitigation/recovery timeline, SLO impact |
| **HPA Autoscaling Simulator** | Traffic curve → replica timeline with scale-down stabilization, CPU, cost, scale events |
| **GitOps Reconciliation** | Desired vs live drift (Argo CD style), sync waves, generated Argo CD Application YAML |
| **Policy-as-Code Engine** | 13 OPA/Kyverno-style rules over a deployment spec → weighted score, remediation, generated Kyverno ClusterPolicy |
| **Multi-Cloud Cost Optimizer** | Azure (AKS/APIM/ACR/Log Analytics) vs AWS (EKS/ALB/ECR/CloudWatch) line items and savings levers |
| **Incident Commander** | Alert storm → dedupe/grouping, probable-root-cause ranking, escalation policy, generated postmortem |

All logic is in pure functions (`calculators.js`, `platform.js`) shared by the UI and
the test suite — no DOM code in the engine, no CDN, no tracking, works from `file://`.

## Quickstart (30 seconds)

```bash
git clone https://github.com/Subhasis0007/sre-command-center.git
cd sre-command-center
python3 -m http.server 8000   # open http://localhost:8000 — no build step

node --test tests/*.test.mjs  # JS unit tests (Node 18+)
```

## Also in this repo: Aegis self-healing drill

It's 2 AM and the payment service starts failing. Normally a human gets paged and
spends 30–60 minutes hunting the bad change. Aegis watches real error rates
(Prometheus), and when payments burn their error budget too fast, a controller checks
safety policy (blast radius, freeze windows), rolls back / restarts the service,
verifies payments work again, and writes the incident report.
Detect → decide → fix → verify.

```bash
# Five local services on loopback ports 28080–28084. Node 20+, no Docker,
# no cloud account, no package install.
node services/test/e2e-local.mjs   # look for: ALL E2E ASSERTIONS PASSED
```

Or inspect it with Docker Compose + Prometheus + Grafana (`docker compose up --build -d`,
admin token required — see `docs/runbooks-live.md`), and on Kubernetes:
`helm install aegis deploy/helm/aegisops-live -n aegisops --create-namespace`.
Design: [`docs/aegis-architecture.md`](docs/aegis-architecture.md) ·
CI: `.github/workflows/e2e.yml` (compose e2e + kind e2e).

## AI layer (AegisAI) — simulated, labelled

Seven modules in the live UI, mirrored by stdlib-only Python in `backend/agents.py`:
multi-agent incident loop (Planner → Investigator → Remediator → Critic →
Communicator) over 5 scenarios, TF-IDF runbook RAG with citations, anomaly detection
(z-score/EWMA), Holt-Winters-lite forecasting, Drain-style log mining, blast-radius
analysis, and guardrails/evaluation with optional bring-your-own-key LLM. Plus an
MCP-style JSON-RPC tool server (`backend/mcp_server.py`, stdlib-only, written from
scratch) and a kopf-style Kubernetes operator template (`operator/`).
Design and limitations: [`docs/ai-architecture.md`](docs/ai-architecture.md).

## Architecture

```mermaid
flowchart LR
  subgraph UI["Live UI — GitHub Pages, runs in your browser"]
    T[SLO · Rightsizing · Pipeline YAML<br/>Runbooks · Chaos · HPA · GitOps · Policy]
    AI[AegisAI layer — simulated/local]
  end
  subgraph Drill["Aegis drill — real, integration-tested"]
    S[services + gateway] --> P[Prometheus burn-rate rules]
    P --> C[Controller: policy → rollback/restart]
    C --> V[Verification probe → audit log + postmortem]
  end
  subgraph Templates["Deploy templates — bring your own cluster"]
    TF[Terraform Azure/AWS · Bicep] --> K[AKS / EKS]
    H[Helm + Argo CD] --> K
  end
```

## Honest scope

- **Real and tested:** the browser tools (pure-function logic + unit tests), and the
  Aegis services/gateway/SLO engine/chaos/controller (integration-tested; compose +
  kind e2e in CI).
- **Simulated/local:** the AegisAI layer — deterministic agent scenarios, TF-IDF
  retrieval (not embeddings), classical statistics. No LLM is called and no live
  telemetry is touched unless you bring your own API key.
- **Templates:** Terraform/Bicep/Helm/Argo CD/operator files are complete and
  deployable to AKS/EKS, validated with helm/kubectl — not currently provisioned in a
  paid cloud account. Cost figures are labelled estimates from documented unit-price
  constants, not live cloud quotes.

## Repo map

```
index.html · styles.css        UI shell + theme
calculators.js · app.js        SLO / rightsizing / pipeline / runbook / queue latency
platform.js · platform-ui.js   topology, chaos, HPA, GitOps, policy, cost, incidents
ai-engine.js · ai-ui.js        AegisAI modules
tests/                         Node test suites
backend/                       FastAPI + agents.py + mcp_server.py + pytest
operator/                      kopf-style AegisPolicy operator template
infra/terraform/{azure,aws}/   AKS/APIM/ACR/KV · EKS/ECR/VPC (+ infra/bicep/)
deploy/helm/ · deploy/argocd/  hardened chart · GitOps app + guardrails
pipelines/azure-pipelines.yml  Azure DevOps delivery pipeline
observability/                 Prometheus rules + Grafana dashboard
docs/                          architecture, runbooks, ADRs, threat model, chaos plan
```

## Contributing

Bug reports, new calculators, and runbook scenarios are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md). Good first issues are labelled
[`good first issue`](https://github.com/Subhasis0007/sre-command-center/labels/good%20first%20issue).

## Author

**Subhasis Nanda** — Multi-Cloud DevOps (Azure + AWS) · SRE · AZ-400 · Bengaluru
· [GitHub](https://github.com/Subhasis0007) · [LinkedIn](https://www.linkedin.com/in/subhasis-n-278524190)

## License

MIT — see [LICENSE](LICENSE).


## Contributors

Thanks to [@chenhuaicy](https://github.com/chenhuaicy) and [@4onv](https://github.com/4onv) for their merged contributions, and to everyone who opens issues, reviews, or suggests improvements.

## Community

New here? Start with the pinned [Welcome discussion](https://github.com/Subhasis0007/sre-command-center/discussions/29). Questions and feedback are welcome in [Discussions](https://github.com/Subhasis0007/sre-command-center/discussions); to contribute code or docs, pick a [good first issue](https://github.com/Subhasis0007/sre-command-center/labels/good%20first%20issue), comment to claim it, and open a small PR.
