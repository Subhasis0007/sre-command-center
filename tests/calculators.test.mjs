import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const calc = require('../calculators.js');

test('SLO: 99.9% over 30 days allows 43.2 minutes of downtime', () => {
  const r = calc.sloCalculator({ target: 99.9, windowDays: 30, downtimeMinutes: 0 });
  assert.equal(r.allowedDowntimeMinutes, 43.2);
  assert.equal(r.consumedPct, 0);
  assert.equal(r.verdictLevel, 'healthy');
});

test('SLO: 99.95% over 30 days allows 21.6 minutes', () => {
  const r = calc.sloCalculator({ target: 99.95, windowDays: 30, downtimeMinutes: 10.8 });
  assert.equal(r.allowedDowntimeMinutes, 21.6);
  assert.equal(r.consumedPct, 50);
  assert.equal(r.remainingMinutes, 10.8);
  assert.equal(r.burnRate, 0.5);
});

test('SLO: budget breach is detected and MTTR computed', () => {
  const r = calc.sloCalculator({ target: 99.9, windowDays: 30, downtimeMinutes: 60, incidents: 3 });
  assert.ok(r.consumedPct > 100);
  assert.equal(r.verdictLevel, 'breached');
  assert.equal(r.mttrMinutes, 20);
  assert.ok(r.achievedSlo < 99.9);
});

test('SLO: burn-rate alerts follow SRE workbook thresholds', () => {
  const r = calc.sloCalculator({ target: 99.9, windowDays: 30, downtimeMinutes: 0 });
  assert.equal(r.alerts.length, 4);
  assert.equal(r.alerts[0].burnRate, 14.4);
  assert.equal(r.alerts[1].burnRate, 6);
  // 2% of a 43.2 minute budget = 0.9 minutes (rounded to 1 decimal)
  assert.equal(r.alerts[0].downtimeMinutesToTrigger, 0.9);
});

test('M/M/1: 8 arrivals/s at 10 services/s spend 400 ms waiting and 100 ms in service', () => {
  const r = calc.queueLatency({ arrivalRate: 8, serviceMs: 100, budgetMs: 500 });
  assert.equal(r.utilization, 0.8);
  assert.equal(r.capacity, 10);
  assert.equal(r.waitMs, 400);
  assert.equal(r.responseMs, 500);
  assert.equal(r.withinBudget, true);
});

test('M/M/1: a busy worker meets an exact 12 ms response budget', () => {
  const input = { arrivalRate: 250, serviceMs: 3, budgetMs: 12 };
  const r = calc.queueLatency(input);
  assert.equal(r.utilization, 0.75);
  assert.equal(r.waitMs, 9);
  assert.equal(r.responseMs, 12);
  assert.equal(r.withinBudget, true);
  assert.equal(calc.queueLatency({ ...input, budgetMs: 11.999 }).withinBudget, false);
});

test('M/M/1: an idle worker still needs service time', () => {
  const r = calc.queueLatency({ arrivalRate: 0, serviceMs: 20, budgetMs: 15 });
  assert.equal(r.waitMs, 0);
  assert.equal(r.responseMs, 20);
  assert.equal(r.withinBudget, false);

  const atBudget = calc.queueLatency({ arrivalRate: 0, serviceMs: 61, budgetMs: 61 });
  assert.equal(atBudget.responseMs, 61);
  assert.equal(atBudget.withinBudget, true);
});

test('M/M/1: capacity and overload have no finite steady-state latency', () => {
  for (const arrivalRate of [10, 11]) {
    const r = calc.queueLatency({ arrivalRate, serviceMs: 100, budgetMs: 500 });
    assert.ok(r.utilization >= 1);
    assert.equal(r.waitMs, null);
    assert.equal(r.responseMs, null);
    assert.equal(r.withinBudget, false);
  }
});

test('M/M/1: reject invalid rates, service times and budgets', () => {
  const input = { arrivalRate: 8, serviceMs: 100, budgetMs: 500 };
  for (const change of [
    { arrivalRate: -1 }, { arrivalRate: NaN }, { serviceMs: 0 }, { serviceMs: -10 },
    { serviceMs: Infinity }, { budgetMs: 0 }, { budgetMs: -1 }, { budgetMs: NaN }
  ]) {
    assert.equal(calc.queueLatency({ ...input, ...change }), null);
  }
});

test('K8s: totals, headroom and allocatable reserve', () => {
  const r = calc.k8sRightsizing({
    replicas: 3, cpuRequestMilli: 250, cpuLimitMilli: 500,
    memoryRequestMi: 256, memoryLimitMi: 512,
    nodeCpuMilli: 4000, nodeMemoryMi: 16384, nodeCount: 3,
    cpuUtilizationPct: 50, memoryUtilizationPct: 50, nodeCostMonthly: 100
  });
  assert.equal(r.totalCpuRequestMilli, 750);
  assert.equal(r.allocatableCpuMilli, 10800); // 3 * 4000 * 0.9
  assert.ok(r.cpuHeadroomPct > 90);
  assert.equal(r.currentMonthlyCost, 300);
});

test('K8s: over-provisioned workload gets smaller recommendations', () => {
  const r = calc.k8sRightsizing({
    replicas: 10, cpuRequestMilli: 1000, cpuLimitMilli: 2000,
    memoryRequestMi: 1024, memoryLimitMi: 2048,
    nodeCpuMilli: 4000, nodeMemoryMi: 16384, nodeCount: 5,
    cpuUtilizationPct: 20, memoryUtilizationPct: 25, nodeCostMonthly: 120
  });
  // 1000m * 20% * 1.25 = 250m recommended
  assert.equal(r.recommended.cpuRequestMilli, 250);
  assert.ok(r.warnings.some((w) => w.includes('over-provisioned')));
  assert.ok(r.recommended.nodes < 5);
  assert.ok(r.monthlySaving > 0);
});

test('K8s: limit below request and pending-pod risks are flagged', () => {
  const r = calc.k8sRightsizing({
    replicas: 20, cpuRequestMilli: 1000, cpuLimitMilli: 500,
    memoryRequestMi: 4096, memoryLimitMi: 2048,
    nodeCpuMilli: 2000, nodeMemoryMi: 8192, nodeCount: 2,
    cpuUtilizationPct: 95, memoryUtilizationPct: 95, nodeCostMonthly: 80
  });
  assert.ok(r.warnings.some((w) => w.includes('CPU limit is below')));
  assert.ok(r.warnings.some((w) => w.includes('Pending')));
  assert.ok(r.warnings.some((w) => w.includes('under-provisioned')));
});

test('Pipeline: summary keeps canonical order and sums durations', () => {
  const r = calc.pipelineSummary(['prod', 'lint', 'test', 'approval']);
  assert.deepEqual(r.stages.map((s) => s.id), ['lint', 'test', 'approval', 'prod']);
  assert.equal(r.totalMinutes, 2 + 6 + 0 + 5);
});

test('Pipeline: GitHub Actions YAML includes selected stages and approval gate', () => {
  const yaml = calc.githubActionsYaml(['lint', 'test', 'build', 'approval', 'prod']);
  assert.match(yaml, /name: CI\/CD/);
  assert.match(yaml, /actions\/checkout@v4/);
  assert.match(yaml, /environment: production/);
  assert.match(yaml, /docker build/);
  assert.doesNotMatch(yaml, /trivy/);
});

test('Pipeline: Azure DevOps YAML includes trigger, variables and manual validation', () => {
  const yaml = calc.azureDevOpsYaml(['test', 'scan', 'approval']);
  assert.match(yaml, /trigger:/);
  assert.match(yaml, /azurecr\.io/);
  assert.match(yaml, /ManualValidation@0/);
  assert.match(yaml, /trivy image/);
});

test('Runbook: contains all sections, symptom checks and postmortem checklist', () => {
  const md = calc.generateRunbook({
    severity: 'SEV1', serviceName: 'orders-api', serviceType: 'AKS microservice',
    symptoms: ['error-spike', 'pod-crashloop']
  });
  assert.match(md, /# Incident Runbook — orders-api \(SEV1/);
  assert.match(md, /## 1\. Detect & confirm/);
  assert.match(md, /## 3\. Mitigate/);
  assert.match(md, /kubectl logs --previous/);
  assert.match(md, /- \[ \] Root cause/);
  assert.match(md, /github\.com\/Subhasis0007/);
});

test('Runbook: unknown severity/symptoms fall back safely', () => {
  const md = calc.generateRunbook({ severity: 'SEV9', symptoms: ['nope'] });
  assert.match(md, /SEV2 — Major/);
  assert.match(md, /Identify the dominant symptom/);
});
