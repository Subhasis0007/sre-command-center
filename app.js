/* SRE Command Center — UI wiring. All maths lives in calculators.js. */
(function () {
  'use strict';
  var C = window.SRECalc;
  function $(id) { return document.getElementById(id); }
  function val(id) { return Number($(id).value); }
  function fmt(n, unit) { return n.toLocaleString('en-IN') + (unit ? ' ' + unit : ''); }

  var toastTimer;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }

  function copyText(text, label) {
    function done() { toast(label + ' copied to clipboard'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallback(); });
    } else { fallback(); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); }
      catch (e) { toast('Copy failed — select the text manually'); }
      document.body.removeChild(ta);
    }
  }

  /* ---------- 1. SLO ---------- */
  function renderSlo() {
    var r = C.sloCalculator({
      target: val('slo-target'), windowDays: val('slo-window'),
      downtimeMinutes: val('slo-downtime'), incidents: val('slo-incidents')
    });
    var meter = $('slo-meter');
    meter.style.width = Math.min(100, Math.max(0, r.consumedPct)) + '%';
    meter.className = 'meter-fill' + (r.consumedPct >= 75 ? ' danger' : r.consumedPct >= 40 ? ' warn' : '');
    var rows = [
      ['Allowed downtime (error budget)', fmt(r.allowedDowntimeMinutes, 'min')],
      ['Downtime observed', fmt(r.downtimeMinutes, 'min')],
      ['Budget remaining', fmt(r.remainingMinutes, 'min') + ' (' + r.remainingPct + '%)'],
      ['Budget consumed', r.consumedPct + '%'],
      ['Achieved SLO', r.achievedSlo + '%'],
      ['Burn rate (1x = sustainable)', r.burnRate + 'x']
    ];
    if (r.mttrMinutes !== null) rows.push(['Mean time to restore', fmt(r.mttrMinutes, 'min/incident')]);
    $('slo-results').innerHTML = rows.map(function (row) {
      return '<dt>' + row[0] + '</dt><dd>' + row[1] + '</dd>';
    }).join('');
    var verdict = $('slo-verdict');
    verdict.textContent = r.verdict;
    verdict.className = 'verdict ' + r.verdictLevel;

    document.querySelector('#slo-alerts tbody').innerHTML = r.alerts.map(function (a) {
      return '<tr><td>' + a.name + '</td><td>' + a.burnRate + 'x</td><td>' +
        a.longWindow + ' / ' + a.shortWindow + '</td><td>' + a.budgetConsumedPct +
        '%</td><td>' + a.downtimeMinutesToTrigger + ' min</td><td>' +
        a.hoursToExhaustBudget + ' h</td></tr>';
    }).join('');
  }

  /* ---------- 2. Kubernetes ---------- */
  function renderK8s() {
    var r = C.k8sRightsizing({
      replicas: val('k8s-replicas'),
      cpuRequestMilli: val('k8s-cpu-req'), cpuLimitMilli: val('k8s-cpu-limit'),
      memoryRequestMi: val('k8s-mem-req'), memoryLimitMi: val('k8s-mem-limit'),
      nodeCpuMilli: val('k8s-node-cpu'), nodeMemoryMi: val('k8s-node-mem'),
      nodeCount: val('k8s-nodes'),
      cpuUtilizationPct: val('k8s-cpu-util'), memoryUtilizationPct: val('k8s-mem-util'),
      nodeCostMonthly: val('k8s-cost')
    });
    var rec = r.recommended;
    var rows = [
      ['Total CPU requested', fmt(r.totalCpuRequestMilli, 'm') + ' of ' + fmt(r.allocatableCpuMilli, 'm allocatable')],
      ['Total memory requested', fmt(r.totalMemoryRequestMi, 'Mi') + ' of ' + fmt(r.allocatableMemoryMi, 'Mi allocatable')],
      ['CPU headroom', r.cpuHeadroomPct + '%'],
      ['Memory headroom', r.memoryHeadroomPct + '%'],
      ['Actual use / pod', fmt(r.cpuUsedPerReplicaMilli, 'm CPU') + ' · ' + fmt(r.memoryUsedPerReplicaMi, 'Mi')],
      ['Recommended CPU req / limit', rec.cpuRequestMilli + 'm / ' + rec.cpuLimitMilli + 'm'],
      ['Recommended memory req / limit', rec.memoryRequestMi + 'Mi / ' + rec.memoryLimitMi + 'Mi'],
      ['Recommended node count', String(rec.nodes)],
      ['Monthly cost now → recommended', fmt(r.currentMonthlyCost) + ' → ' + fmt(r.recommendedMonthlyCost)],
      ['Monthly saving', fmt(r.monthlySaving)]
    ];
    $('k8s-results').innerHTML = rows.map(function (row) {
      return '<dt>' + row[0] + '</dt><dd>' + row[1] + '</dd>';
    }).join('');
    $('k8s-warnings').innerHTML = r.warnings.map(function (w) {
      return '<li>' + w + '</li>';
    }).join('');
  }

  /* ---------- 3. Pipeline ---------- */
  var DEFAULT_STAGES = ['lint', 'test', 'sast', 'build', 'scan', 'push',
    'staging', 'smoke', 'approval', 'canary', 'prod'];

  function buildStageOptions() {
    $('stage-options').innerHTML = C.PIPELINE_STAGES.map(function (s) {
      var checked = DEFAULT_STAGES.indexOf(s.id) > -1 ? ' checked' : '';
      return '<label><input type="checkbox" name="stage" value="' + s.id + '"' +
        checked + '> ' + s.label + '</label>';
    }).join('');
  }

  function selectedStages() {
    return Array.prototype.map.call(
      document.querySelectorAll('input[name="stage"]:checked'),
      function (el) { return el.value; }
    );
  }

  function renderPipeline() {
    var ids = selectedStages();
    var summary = C.pipelineSummary(ids);
    var diagram = $('pipeline-diagram');
    if (summary.stages.length === 0) {
      diagram.innerHTML = '<p>Select at least one stage to build your pipeline.</p>';
    } else {
      diagram.innerHTML = summary.stages.map(function (s, i) {
        var arrow = i > 0 ? '<span class="pipe-arrow" aria-hidden="true">→</span>' : '';
        var mins = s.minutes > 0 ? '~' + s.minutes + ' min' : 'gate';
        return arrow + '<div class="pipe-stage"><strong>' + s.label +
          '</strong><span>' + mins + '</span></div>';
      }).join('');
    }
    $('pipeline-meta').textContent = summary.stageCount + ' stages · estimated sequential duration ~' +
      summary.totalMinutes + ' minutes (approval wait not included)';
    $('yaml-gha').textContent = C.githubActionsYaml(ids);
    $('yaml-ado').textContent = C.azureDevOpsYaml(ids);
  }

  /* ---------- 4. Runbook ---------- */
  function renderRunbook() {
    var symptoms = Array.prototype.map.call(
      document.querySelectorAll('input[name="symptom"]:checked'),
      function (el) { return el.value; }
    );
    $('runbook-output').textContent = C.generateRunbook({
      severity: $('rb-severity').value,
      serviceName: $('rb-service').value,
      serviceType: $('rb-type').value,
      symptoms: symptoms
    });
  }

  function downloadRunbook() {
    var name = ($('rb-service').value || 'service').trim().replace(/\s+/g, '-').toLowerCase();
    var blob = new Blob([$('runbook-output').textContent], { type: 'text/markdown' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'runbook-' + name + '-' + $('rb-severity').value.toLowerCase() + '.md';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
    toast('Runbook downloaded');
  }

  /* ---------- Queue latency ---------- */
  function renderQueue() {
    var r = C.queueLatency({
      arrivalRate: $('queue-rate').valueAsNumber,
      serviceMs: $('queue-service').valueAsNumber,
      budgetMs: $('queue-budget').valueAsNumber
    });
    var results = $('queue-results');
    var verdict = $('queue-verdict');
    if (!r) {
      results.textContent = '';
      verdict.textContent = 'Enter a non-negative arrival rate and positive service time and budget.';
      verdict.className = 'verdict warning';
      return;
    }

    var rows = [
      ['Service capacity', fmt(r.capacity, 'req/s')],
      ['Offered load', fmt(r.utilization * 100) + '% of capacity']
    ];
    if (r.responseMs === null) {
      verdict.textContent = 'At or above capacity. The queue has no finite steady-state mean wait.';
      verdict.className = 'verdict breached';
    } else {
      rows.push(['Mean queue wait', fmt(r.waitMs, 'ms')]);
      rows.push(['Mean response time', fmt(r.responseMs, 'ms')]);
      verdict.textContent = r.withinBudget ? 'Mean response fits the budget.' : 'Mean response exceeds the budget.';
      verdict.className = 'verdict ' + (r.withinBudget ? 'healthy' : 'breached');
    }
    results.innerHTML = rows.map(function (row) {
      return '<dt>' + row[0] + '</dt><dd>' + row[1] + '</dd>';
    }).join('');
  }

  /* ---------- wiring ---------- */
  ['slo-form', 'k8s-form', 'runbook-form'].forEach(function (id) {
    $(id).addEventListener('input', function () {
      renderSlo(); renderK8s(); renderRunbook();
    });
    $(id).addEventListener('submit', function (e) { e.preventDefault(); });
  });
  $('queue-form').addEventListener('input', renderQueue);
  $('queue-form').addEventListener('submit', function (e) { e.preventDefault(); });
  renderQueue();
  buildStageOptions();
  $('stage-options').addEventListener('change', renderPipeline);
  $('runbook-download').addEventListener('click', downloadRunbook);
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      copyText($(btn.getAttribute('data-copy')).textContent, 'Content');
    });
  });

  renderSlo();
  renderK8s();
  renderPipeline();
  renderRunbook();
})();
