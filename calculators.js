/*
 * SRE Command Center — pure calculation logic.
 * No DOM access here: every function takes plain inputs and returns plain
 * outputs, so the same code runs in the browser and under `node --test`.
 */
(function (global) {
  'use strict';

  function num(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : (fallback || 0);
  }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
  function round(n, places) {
    var f = Math.pow(10, places || 0);
    return Math.round(n * f) / f;
  }

  /* ------------------------------------------------------------------ */
  /* 1. SLO & error budget                                               */
  /* ------------------------------------------------------------------ */

  // Multi-window burn-rate alerts, following the Google SRE Workbook
  // recommended alerting strategy (page on fast burn, ticket on slow burn).
  var BURN_ALERTS = [
    { name: 'Fast burn — page', burnRate: 14.4, longWindow: '1h', shortWindow: '5m', budgetConsumedPct: 2 },
    { name: 'Slow burn — page', burnRate: 6, longWindow: '6h', shortWindow: '30m', budgetConsumedPct: 5 },
    { name: 'Slow burn — ticket', burnRate: 3, longWindow: '24h', shortWindow: '2h', budgetConsumedPct: 10 },
    { name: 'Very slow burn — ticket', burnRate: 1, longWindow: '72h', shortWindow: '6h', budgetConsumedPct: 10 }
  ];

  function sloCalculator(input) {
    input = input || {};
    var target = clamp(num(input.target, 99.9), 0, 99.999);
    var windowDays = Math.max(1, num(input.windowDays, 30));
    var downtimeMinutes = Math.max(0, num(input.downtimeMinutes, 0));
    var incidents = Math.max(0, Math.round(num(input.incidents, 0)));

    var windowMinutes = windowDays * 24 * 60;
    var allowedDowntimeMinutes = (1 - target / 100) * windowMinutes;
    var remainingMinutes = allowedDowntimeMinutes - downtimeMinutes;
    var consumedPct = allowedDowntimeMinutes > 0
      ? (downtimeMinutes / allowedDowntimeMinutes) * 100 : 100;
    var achievedSlo = clamp(100 - (downtimeMinutes / windowMinutes) * 100, 0, 100);
    // Burn rate: how fast the budget is being spent vs. the rate that
    // would exactly exhaust it over the window. 1x = sustainable.
    var burnRate = allowedDowntimeMinutes > 0
      ? downtimeMinutes / allowedDowntimeMinutes : 0;
    var mttrMinutes = incidents > 0 ? downtimeMinutes / incidents : null;

    var alerts = BURN_ALERTS.map(function (a) {
      return {
        name: a.name,
        burnRate: a.burnRate,
        longWindow: a.longWindow,
        shortWindow: a.shortWindow,
        budgetConsumedPct: a.budgetConsumedPct,
        // Minutes of full outage that would consume that share of budget.
        downtimeMinutesToTrigger: round(allowedDowntimeMinutes * a.budgetConsumedPct / 100, 1),
        // At this burn rate, the whole budget is gone in this many hours.
        hoursToExhaustBudget: round((windowDays * 24) / a.burnRate, 1)
      };
    });

    var verdict, verdictLevel;
    if (consumedPct >= 100) {
      verdictLevel = 'breached';
      verdict = 'Error budget exhausted. Freeze non-essential releases, ' +
        'prioritise reliability work, and review the SLO with stakeholders.';
    } else if (consumedPct >= 75) {
      verdictLevel = 'critical';
      verdict = 'Budget nearly exhausted. Slow feature rollouts, add extra ' +
        'change review, and staff on-call for the next incident.';
    } else if (consumedPct >= 40) {
      verdictLevel = 'warning';
      verdict = 'Burning faster than ideal. Watch burn-rate alerts and ' +
        'schedule reliability work before the budget runs out.';
    } else {
      verdictLevel = 'healthy';
      verdict = 'Healthy budget. You have room to ship features and run ' +
        'controlled experiments such as canary releases and chaos tests.';
    }

    return {
      target: target,
      windowDays: windowDays,
      windowMinutes: windowMinutes,
      allowedDowntimeMinutes: round(allowedDowntimeMinutes, 1),
      downtimeMinutes: downtimeMinutes,
      remainingMinutes: round(remainingMinutes, 1),
      consumedPct: round(consumedPct, 1),
      remainingPct: round(100 - consumedPct, 1),
      achievedSlo: round(achievedSlo, 3),
      burnRate: round(burnRate, 2),
      incidents: incidents,
      mttrMinutes: mttrMinutes === null ? null : round(mttrMinutes, 1),
      alerts: alerts,
      verdict: verdict,
      verdictLevel: verdictLevel
    };
  }

  /* ------------------------------------------------------------------ */
  /* 2. Kubernetes rightsizing                                           */
  /* ------------------------------------------------------------------ */

  // Share of a node left for kubelet/system daemons, so requests are
  // compared against allocatable capacity, not raw node size.
  var NODE_RESERVE = 0.10;
  var TARGET_PACKING = 0.70; // aim to pack recommended requests to 70%

  function ceilTo(n, step) { return Math.ceil(n / step) * step; }

  function k8sRightsizing(input) {
    input = input || {};
    var replicas = Math.max(1, Math.round(num(input.replicas, 3)));
    var cpuReq = Math.max(0, num(input.cpuRequestMilli, 250));
    var cpuLimit = Math.max(0, num(input.cpuLimitMilli, 500));
    var memReq = Math.max(0, num(input.memoryRequestMi, 256));
    var memLimit = Math.max(0, num(input.memoryLimitMi, 512));
    var nodeCpu = Math.max(1, num(input.nodeCpuMilli, 4000));
    var nodeMem = Math.max(1, num(input.nodeMemoryMi, 16384));
    var nodeCount = Math.max(1, Math.round(num(input.nodeCount, 3)));
    var cpuUtil = clamp(num(input.cpuUtilizationPct, 50), 0, 200);
    var memUtil = clamp(num(input.memoryUtilizationPct, 50), 0, 200);
    var nodeCost = Math.max(0, num(input.nodeCostMonthly, 0));

    var allocatableCpu = nodeCount * nodeCpu * (1 - NODE_RESERVE);
    var allocatableMem = nodeCount * nodeMem * (1 - NODE_RESERVE);
    var totalCpuReq = replicas * cpuReq;
    var totalMemReq = replicas * memReq;
    var cpuHeadroomPct = allocatableCpu > 0
      ? (1 - totalCpuReq / allocatableCpu) * 100 : 0;
    var memHeadroomPct = allocatableMem > 0
      ? (1 - totalMemReq / allocatableMem) * 100 : 0;

    // Actual usage per replica, derived from utilisation of the request.
    var cpuUsedPerReplica = cpuReq * cpuUtil / 100;
    var memUsedPerReplica = memReq * memUtil / 100;
    // Recommend request = observed usage + 25% safety margin, rounded up
    // to scheduler-friendly steps.
    var recommendedCpuReq = Math.max(10, ceilTo(cpuUsedPerReplica * 1.25, 10));
    var recommendedMemReq = Math.max(16, ceilTo(memUsedPerReplica * 1.25, 16));
    var recommendedCpuLimit = ceilTo(recommendedCpuReq * 2, 10);
    var recommendedMemLimit = ceilTo(recommendedMemReq * 1.5, 16);

    var recTotalCpu = replicas * recommendedCpuReq;
    var recTotalMem = replicas * recommendedMemReq;
    var nodesForCpu = Math.ceil(recTotalCpu / (nodeCpu * (1 - NODE_RESERVE) * TARGET_PACKING));
    var nodesForMem = Math.ceil(recTotalMem / (nodeMem * (1 - NODE_RESERVE) * TARGET_PACKING));
    var recommendedNodes = Math.max(1, nodesForCpu, nodesForMem);

    var warnings = [];
    if (cpuLimit > 0 && cpuLimit < cpuReq) warnings.push('CPU limit is below the CPU request — the pod can be throttled immediately. Raise the limit or drop it.');
    if (memLimit > 0 && memLimit < memReq) warnings.push('Memory limit is below the memory request — high OOMKill risk. Raise the limit.');
    if (totalCpuReq > allocatableCpu) warnings.push('Total CPU requests exceed allocatable CPU — pods will stay Pending. Add nodes or reduce requests.');
    if (totalMemReq > allocatableMem) warnings.push('Total memory requests exceed allocatable memory — pods will stay Pending. Add nodes or reduce requests.');
    if (cpuUtil < 40 && cpuReq > 0) warnings.push('CPU is over-provisioned: utilisation under 40% of request wastes schedulable capacity.');
    if (memUtil < 40 && memReq > 0) warnings.push('Memory is over-provisioned: utilisation under 40% of request wastes schedulable capacity.');
    if (cpuUtil > 85) warnings.push('CPU is under-provisioned: utilisation above 85% of request risks throttling and latency spikes.');
    if (memUtil > 85) warnings.push('Memory is under-provisioned: utilisation above 85% of request risks OOMKill under load.');
    if (cpuHeadroomPct >= 0 && cpuHeadroomPct < 20) warnings.push('CPU headroom under 20% — a node failure or rolling update may not reschedule cleanly.');
    if (memHeadroomPct >= 0 && memHeadroomPct < 20) warnings.push('Memory headroom under 20% — a node failure or rolling update may not reschedule cleanly.');
    if (warnings.length === 0) warnings.push('Requests, limits and headroom look balanced for the observed utilisation.');

    return {
      replicas: replicas,
      allocatableCpuMilli: Math.round(allocatableCpu),
      allocatableMemoryMi: Math.round(allocatableMem),
      totalCpuRequestMilli: totalCpuReq,
      totalMemoryRequestMi: totalMemReq,
      cpuHeadroomPct: round(cpuHeadroomPct, 1),
      memoryHeadroomPct: round(memHeadroomPct, 1),
      cpuUsedPerReplicaMilli: Math.round(cpuUsedPerReplica),
      memoryUsedPerReplicaMi: Math.round(memUsedPerReplica),
      recommended: {
        cpuRequestMilli: recommendedCpuReq,
        cpuLimitMilli: recommendedCpuLimit,
        memoryRequestMi: recommendedMemReq,
        memoryLimitMi: recommendedMemLimit,
        nodes: recommendedNodes
      },
      currentMonthlyCost: round(nodeCount * nodeCost, 2),
      recommendedMonthlyCost: round(recommendedNodes * nodeCost, 2),
      monthlySaving: round((nodeCount - recommendedNodes) * nodeCost, 2),
      warnings: warnings
    };
  }

  /* ------------------------------------------------------------------ */
  /* 3. CI/CD pipeline visualizer + YAML generation                      */
  /* ------------------------------------------------------------------ */

  var PIPELINE_STAGES = [
    { id: 'lint', label: 'Lint', minutes: 2, gha: 'npm run lint', ado: 'npm run lint' },
    { id: 'test', label: 'Unit tests', minutes: 6, gha: 'npm test', ado: 'npm test' },
    { id: 'sast', label: 'SAST scan', minutes: 4, gha: 'github/codeql-action/analyze@v3', ado: 'npm run sast' },
    { id: 'build', label: 'Build image', minutes: 5, gha: 'docker build -t $IMAGE:${{ github.sha }} .', ado: 'docker build -t $(image):$(Build.SourceVersion) .' },
    { id: 'scan', label: 'Image scan', minutes: 3, gha: 'aquasecurity/trivy-action@0.24.0', ado: 'trivy image $(image):$(Build.SourceVersion)' },
    { id: 'push', label: 'Push to registry', minutes: 2, gha: 'docker push $IMAGE:${{ github.sha }}', ado: 'docker push $(image):$(Build.SourceVersion)' },
    { id: 'staging', label: 'Deploy staging', minutes: 4, gha: 'kubectl set image deployment/app app=$IMAGE:${{ github.sha }} -n staging', ado: 'kubectl set image deployment/app app=$(image):$(Build.SourceVersion) -n staging' },
    { id: 'smoke', label: 'Smoke tests', minutes: 3, gha: 'npm run test:smoke', ado: 'npm run test:smoke' },
    { id: 'approval', label: 'Manual approval', minutes: 0, gha: 'environment: production', ado: 'ManualValidation@0' },
    { id: 'canary', label: 'Canary 10%', minutes: 10, gha: 'kubectl argo rollouts set image app app=$IMAGE:${{ github.sha }} -n prod', ado: 'kubectl argo rollouts set image app app=$(image):$(Build.SourceVersion) -n prod' },
    { id: 'prod', label: 'Deploy production', minutes: 5, gha: 'kubectl argo rollouts promote app -n prod', ado: 'kubectl argo rollouts promote app -n prod' }
  ];

  function selectStages(ids) {
    var wanted = {};
    (ids || []).forEach(function (id) { wanted[id] = true; });
    return PIPELINE_STAGES.filter(function (s) { return wanted[s.id]; });
  }

  function pipelineSummary(ids) {
    var stages = selectStages(ids);
    var total = stages.reduce(function (sum, s) { return sum + s.minutes; }, 0);
    return { stages: stages, totalMinutes: total, stageCount: stages.length };
  }

  function githubActionsYaml(ids) {
    var stages = selectStages(ids);
    var lines = [
      'name: CI/CD',
      '',
      'on:',
      '  push:',
      '    branches: [main]',
      '  pull_request:',
      '',
      'env:',
      '  IMAGE: ghcr.io/subhasis0007/app',
      '',
      'jobs:',
      '  pipeline:',
      '    runs-on: ubuntu-latest',
      '    permissions:',
      '      contents: read',
      '      packages: write',
      '      security-events: write'
    ];
    if (stages.some(function (s) { return s.id === 'approval'; })) {
      lines.push('    environment: production  # requires reviewer approval');
    }
    lines.push('    steps:', '      - uses: actions/checkout@v4');
    stages.forEach(function (s) {
      if (s.id === 'approval') return; // handled by environment protection
      lines.push('      - name: ' + s.label);
      if (s.gha.indexOf('/') > -1 && s.gha.indexOf(' ') === -1) {
        lines.push('        uses: ' + s.gha);
      } else {
        lines.push('        run: ' + s.gha);
      }
    });
    return lines.join('\n') + '\n';
  }

  function azureDevOpsYaml(ids) {
    var stages = selectStages(ids);
    var lines = [
      'trigger:',
      '  branches:',
      '    include: [main]',
      '',
      'pr:',
      '  branches:',
      '    include: [main]',
      '',
      'variables:',
      '  image: subhasis0007.azurecr.io/app',
      '',
      'pool:',
      '  vmImage: ubuntu-latest',
      '',
      'stages:',
      '  - stage: Pipeline',
      '    jobs:',
      '      - job: BuildAndDeploy',
      '        steps:',
      '          - checkout: self'
    ];
    stages.forEach(function (s) {
      if (s.id === 'approval') {
        lines.push(
          '          - task: ManualValidation@0',
          '            displayName: Manual approval',
          '            inputs:',
          '              instructions: Approve production deployment'
        );
      } else {
        lines.push(
          '          - script: ' + s.ado,
          '            displayName: ' + s.label
        );
      }
    });
    return lines.join('\n') + '\n';
  }

  /* ------------------------------------------------------------------ */
  /* 4. Incident runbook generator                                       */
  /* ------------------------------------------------------------------ */

  var SEVERITIES = {
    SEV1: { label: 'SEV1 — Critical', response: 'Page on-call immediately; engage incident commander; updates every 30 minutes.' },
    SEV2: { label: 'SEV2 — Major', response: 'Page on-call; updates every 60 minutes until mitigated.' },
    SEV3: { label: 'SEV3 — Minor', response: 'Handle in business hours; update the ticket as status changes.' },
    SEV4: { label: 'SEV4 — Low', response: 'Queue as planned work; no paging.' }
  };

  var SYMPTOM_CHECKS = {
    'high-latency': [
      'Check p95/p99 latency dashboards and compare against the SLO threshold.',
      'Look for downstream dependency slowness (database, cache, third-party API).',
      'Check CPU throttling and pod restarts: `kubectl top pods`, `kubectl describe pod`.'
    ],
    'error-spike': [
      'Break 5xx errors down by endpoint, status code and release version.',
      'Correlate the spike start with the last deployment or config change.',
      'Inspect application logs for the top exception types.'
    ],
    'pod-crashloop': [
      'Run `kubectl get pods` and `kubectl describe pod` for exit codes (OOMKilled = 137).',
      'Read previous container logs: `kubectl logs --previous`.',
      'Verify probes, resource limits, secrets and config maps.'
    ],
    'db-saturation': [
      'Check active connections, slow queries and lock waits on the database.',
      'Verify connection pool settings in the application.',
      'Consider read-replica offload or temporary connection limit increase.'
    ],
    'traffic-surge': [
      'Compare request rate against baseline and check for a single noisy client.',
      'Verify HPA scaling and node autoscaling headroom.',
      'Enable rate limiting / WAF rules if traffic looks abusive.'
    ],
    'cert-expiry': [
      'Check certificate expiry dates for the affected endpoints.',
      'Renew via the automated issuer (cert-manager / Key Vault) and verify the chain.',
      'Add an expiry alert at 30/14/7 days if one does not exist.'
    ]
  };

  function generateRunbook(input) {
    input = input || {};
    var severity = SEVERITIES[input.severity] ? input.severity : 'SEV2';
    var serviceName = String(input.serviceName || 'service').trim() || 'service';
    var serviceType = String(input.serviceType || 'API service');
    var symptoms = (input.symptoms || []).filter(function (s) {
      return Object.prototype.hasOwnProperty.call(SYMPTOM_CHECKS, s);
    });

    var lines = [];
    lines.push('# Incident Runbook — ' + serviceName + ' (' + SEVERITIES[severity].label + ')');
    lines.push('');
    lines.push('- **Service:** ' + serviceName + ' (' + serviceType + ')');
    lines.push('- **Severity:** ' + SEVERITIES[severity].label);
    lines.push('- **Response:** ' + SEVERITIES[severity].response);
    lines.push('');
    lines.push('## 1. Detect & confirm');
    lines.push('- Confirm the alert is real: check the SLO dashboard and error budget burn rate.');
    lines.push('- Note the start time and the first symptom; open the incident channel/ticket.');
    lines.push('- Assign roles: incident commander, communications lead, technical lead.');
    lines.push('');
    lines.push('## 2. Triage');
    if (symptoms.length === 0) {
      lines.push('- Identify the dominant symptom (latency, errors, saturation) from dashboards.');
    }
    symptoms.forEach(function (s) {
      SYMPTOM_CHECKS[s].forEach(function (check) { lines.push('- ' + check); });
    });
    lines.push('- Ask "what changed?" — deployments, config, feature flags, traffic, dependencies.');
    lines.push('');
    lines.push('## 3. Mitigate (stop the bleeding first)');
    lines.push('- Prefer rollback of the last change over debugging forward during impact.');
    lines.push('- Use feature flags / traffic shifting / scaling to reduce blast radius.');
    lines.push('- If a dependency is failing, enable graceful degradation or cached responses.');
    lines.push('- Verify recovery on dashboards: error rate, latency and saturation back to baseline.');
    lines.push('');
    lines.push('## 4. Communicate');
    lines.push('- Post status updates at the cadence for ' + severity + ', even if only "still investigating".');
    lines.push('- State user impact plainly; avoid internal jargon in external updates.');
    lines.push('- Announce mitigation and monitoring period before declaring resolution.');
    lines.push('');
    lines.push('## 5. Postmortem checklist');
    lines.push('- [ ] Timeline with detection, escalation, mitigation and resolution times');
    lines.push('- [ ] Root cause and contributing factors (blameless)');
    lines.push('- [ ] Error budget consumed and SLO impact');
    lines.push('- [ ] What went well / what went poorly / where we got lucky');
    lines.push('- [ ] Action items with owners and due dates (alerts, automation, capacity, docs)');
    lines.push('- [ ] Update this runbook with anything learned');
    lines.push('');
    lines.push('---');
    lines.push('Generated with SRE Command Center by Subhasis Nanda — ' +
      'https://github.com/Subhasis0007');
    return lines.join('\n') + '\n';
  }

  // M/M/1: Wq = service * lambda / (mu - lambda), W = service + Wq.
  // Rates are per second. Keep full precision until display.
  function queueLatency(input) {
    var rate = input.arrivalRate, service = input.serviceMs, budget = input.budgetMs;
    if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(service) || service <= 0 ||
        !Number.isFinite(budget) || budget <= 0) return null;

    var capacity = 1000 / service;
    // Compute spare milliseconds per second before division. Subtracting
    // the rate from a rounded capacity can put an exact budget over its limit.
    var busyMs = rate * service;
    var spareMs = 1000 - busyMs;
    var utilization = busyMs / 1000;
    if (!Number.isFinite(capacity) || !Number.isFinite(utilization)) return null;
    var waitMs = rate < capacity && spareMs > 0 ? service * busyMs / spareMs : null;
    var responseMs = waitMs === null ? null : service + waitMs;
    if (responseMs !== null && !Number.isFinite(responseMs)) return null;
    return {
      capacity: capacity,
      utilization: utilization,
      responseMs: responseMs,
      waitMs: waitMs,
      withinBudget: responseMs !== null && responseMs <= budget
    };
  }

  var api = {
    BURN_ALERTS: BURN_ALERTS,
    PIPELINE_STAGES: PIPELINE_STAGES,
    SEVERITIES: SEVERITIES,
    SYMPTOM_CHECKS: SYMPTOM_CHECKS,
    sloCalculator: sloCalculator,
    queueLatency: queueLatency,
    k8sRightsizing: k8sRightsizing,
    pipelineSummary: pipelineSummary,
    githubActionsYaml: githubActionsYaml,
    azureDevOpsYaml: azureDevOpsYaml,
    generateRunbook: generateRunbook
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.SRECalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
