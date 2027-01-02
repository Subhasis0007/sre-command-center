/* SRE Command Center — Error Budget Forecast UI wiring. Maths in forecast.js. */
(function () {
  'use strict';
  var F = window.SREForecast;
  if (!F) return;
  function $(id) { return document.getElementById(id); }
  if (!$('forecast-form')) return;

  var FIELDS = {
    target: 'fc-target', windowDays: 'fc-window', elapsedDays: 'fc-elapsed',
    downtimeMinutes: 'fc-downtime', futureDowntimePerDay: 'fc-future',
    oneOffIncidentMinutes: 'fc-oneoff'
  };

  // Shareable link: restore state from URL params on load.
  var fromUrl = F.decodeState(window.location.search);
  Object.keys(fromUrl).forEach(function (key) {
    if (FIELDS[key] && $(FIELDS[key])) $(FIELDS[key]).value = fromUrl[key];
  });

  function readInput() {
    var input = {};
    Object.keys(FIELDS).forEach(function (key) {
      var raw = $(FIELDS[key]).value;
      if (raw !== '') input[key] = Number(raw);
    });
    return input;
  }

  function chartSvg(r) {
    var W = 560, H = 200, padL = 44, padB = 24, padT = 10, padR = 8;
    var maxPct = Math.max(110, Math.ceil(r.projectedConsumedPct / 25) * 25);
    function x(day) { return padL + (day / r.windowDays) * (W - padL - padR); }
    function y(pct) { return padT + (1 - pct / maxPct) * (H - padT - padB); }
    var pts = r.series.map(function (p) {
      return x(p.day).toFixed(1) + ',' + y(Math.min(p.consumedPct, maxPct)).toFixed(1);
    }).join(' ');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" ' +
      'aria-label="Projected error budget consumption over the window" ' +
      'class="forecast-chart">' +
      '<line x1="' + padL + '" y1="' + y(100) + '" x2="' + (W - padR) +
      '" y2="' + y(100) + '" class="fc-budget-line"/>' +
      '<text x="4" y="' + (y(100) + 4) + '" class="fc-axis">100%</text>' +
      '<line x1="' + x(r.elapsedDays) + '" y1="' + padT + '" x2="' +
      x(r.elapsedDays) + '" y2="' + (H - padB) + '" class="fc-today-line"/>' +
      '<text x="' + (x(r.elapsedDays) + 3) + '" y="' + (padT + 10) +
      '" class="fc-axis">today</text>' +
      '<polyline points="' + pts + '" class="fc-series"/>' +
      '<text x="' + padL + '" y="' + (H - 6) + '" class="fc-axis">day 0</text>' +
      '<text x="' + (W - padR - 44) + '" y="' + (H - 6) + '" class="fc-axis">day ' +
      r.windowDays + '</text></svg>';
  }

  var lastReport = '';
  function render() {
    var input = readInput();
    var r = F.errorBudgetForecast(input);
    var verdict = $('fc-verdict');
    if (!r) {
      verdict.textContent = 'Enter a target below 100%, elapsed days within ' +
        'the window, and non-negative downtime values.';
      verdict.className = 'verdict warning';
      $('fc-results').innerHTML = '';
      $('fc-chart').innerHTML = '';
      document.querySelector('#fc-scenarios tbody').innerHTML = '';
      lastReport = '';
      return;
    }
    lastReport = F.forecastReport(r);
    var rows = [
      ['Budget remaining', r.remainingMinutes + ' min (' + r.remainingDays + ' days left)'],
      ['Pace so far / sustainable', r.pacePerDay + ' / ' + r.sustainablePerDay + ' min/day'],
      ['Burn rate (1x = on track)', r.burnRate + 'x'],
      ['Projected end of window', r.projectedTotalMinutes + ' min (' +
        r.projectedConsumedPct + '% of budget, SLO ' + r.projectedAchievedSlo + '%)'],
      ['Budget runs out', r.daysUntilExhaustion === null ? 'never at this pace'
        : 'in ' + r.daysUntilExhaustion + ' days (day ' + r.exhaustionDay + ')' +
          (r.exhaustsWithinWindow ? ' — inside this window' : ' — after this window')],
      ['Max downtime/day to stay in budget', r.maxDowntimePerDayRemaining + ' min/day' +
        (r.requiredReductionPct > 0
          ? ' (' + r.requiredReductionPct + '% below current pace)' : '')]
    ];
    $('fc-results').innerHTML = rows.map(function (row) {
      return '<dt>' + row[0] + '</dt><dd>' + row[1] + '</dd>';
    }).join('');
    verdict.textContent = r.verdict;
    verdict.className = 'verdict ' + r.verdictLevel;
    $('fc-chart').innerHTML = chartSvg(r);
    document.querySelector('#fc-scenarios tbody').innerHTML = r.scenarios.map(function (s) {
      return '<tr><td>' + s.name + '</td><td>' + s.downtimePerDay + '</td><td>' +
        s.projectedConsumedPct + '%</td><td>' + s.projectedAchievedSlo + '%</td><td>' +
        (s.daysUntilExhaustion === null ? 'never'
          : 'day ' + s.exhaustionDay + (s.exhaustsWithinWindow ? ' ⚠️' : '')) +
        '</td></tr>';
    }).join('');
  }

  $('forecast-form').addEventListener('input', render);
  $('forecast-form').addEventListener('submit', function (e) { e.preventDefault(); });

  $('fc-share').addEventListener('click', function () {
    var url = window.location.origin + window.location.pathname +
      '?' + F.encodeState(readInput()) + '#forecast';
    function done() { $('fc-share').textContent = 'Link copied ✓'; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, function () {
        window.prompt('Copy your shareable forecast link:', url);
      });
    } else { window.prompt('Copy your shareable forecast link:', url); }
  });

  $('fc-download').addEventListener('click', function () {
    if (!lastReport) return;
    var blob = new Blob([lastReport], { type: 'text/markdown' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'error-budget-forecast.md';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
  });

  render();
})();
