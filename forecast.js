/*
 * SRE Command Center — Error Budget Forecast & What-If Simulator.
 * Pure logic, no DOM: same code runs in browser and under `node --test`.
 * Answers the question the static SLO calculator cannot: at the current
 * (or a hypothetical) burn pace, WHEN does the budget run out, and how
 * much must downtime/day drop to finish the window inside budget?
 */
(function (global) {
  'use strict';

  function round(n, places) {
    var f = Math.pow(10, places || 0);
    return Math.round(n * f) / f;
  }
  function finite(n) { return typeof n === 'number' && Number.isFinite(n); }

  // input: { target, windowDays, elapsedDays, downtimeMinutes,
  //          futureDowntimePerDay (optional what-if; default = pace so far),
  //          oneOffIncidentMinutes (optional extra incident tomorrow) }
  // Returns null on invalid input instead of guessing.
  function errorBudgetForecast(input) {
    input = input || {};
    var target = Number(input.target);
    var windowDays = Number(input.windowDays);
    var elapsedDays = Number(input.elapsedDays);
    var downtime = Number(input.downtimeMinutes);
    var oneOff = input.oneOffIncidentMinutes === undefined
      ? 0 : Number(input.oneOffIncidentMinutes);
    if (![target, windowDays, elapsedDays, downtime, oneOff].every(finite)) return null;
    if (target <= 0 || target >= 100) return null;
    if (windowDays <= 0 || elapsedDays < 0 || elapsedDays > windowDays) return null;
    if (downtime < 0 || oneOff < 0) return null;

    var windowMinutes = windowDays * 24 * 60;
    var allowed = (1 - target / 100) * windowMinutes;
    var remainingDays = windowDays - elapsedDays;
    var remaining = allowed - downtime;
    var consumedPct = allowed > 0 ? (downtime / allowed) * 100 : 100;

    // Pace so far vs the sustainable pace (allowed spread over the window).
    var pacePerDay = elapsedDays > 0 ? downtime / elapsedDays : 0;
    var sustainablePerDay = allowed / windowDays;
    // Burn rate proper: consumed share vs elapsed share of window. 1x = on track.
    var burnRate = elapsedDays > 0 && allowed > 0
      ? (downtime / allowed) / (elapsedDays / windowDays) : 0;

    var futurePerDay = input.futureDowntimePerDay === undefined ||
      input.futureDowntimePerDay === null || input.futureDowntimePerDay === ''
      ? pacePerDay : Number(input.futureDowntimePerDay);
    if (!finite(futurePerDay) || futurePerDay < 0) return null;

    function project(perDay, extra) {
      var projectedTotal = downtime + extra + perDay * remainingDays;
      var daysToExhaust = null; // null = never within any horizon at this pace
      if (remaining - extra <= 0) daysToExhaust = 0;
      else if (perDay > 0) daysToExhaust = (remaining - extra) / perDay;
      return {
        downtimePerDay: round(perDay, 2),
        projectedTotalMinutes: round(projectedTotal, 1),
        projectedConsumedPct: round(allowed > 0 ? (projectedTotal / allowed) * 100 : 100, 1),
        projectedAchievedSlo: round(100 - (projectedTotal / windowMinutes) * 100, 4),
        daysUntilExhaustion: daysToExhaust === null ? null : round(daysToExhaust, 1),
        exhaustsWithinWindow: daysToExhaust !== null && daysToExhaust <= remainingDays,
        exhaustionDay: daysToExhaust === null ? null
          : round(elapsedDays + Math.min(daysToExhaust, remainingDays), 1)
      };
    }

    var main = project(futurePerDay, oneOff);
    // What pace finishes exactly on budget from here?
    var maxPerDayRemaining = remainingDays > 0
      ? Math.max(0, (remaining - oneOff) / remainingDays) : 0;
    var requiredReductionPct = pacePerDay > 0
      ? Math.max(0, (1 - maxPerDayRemaining / pacePerDay) * 100) : 0;

    var scenarios = [
      { name: 'No more downtime', p: project(0, oneOff) },
      { name: 'Half current pace', p: project(pacePerDay / 2, oneOff) },
      { name: 'Current pace', p: project(pacePerDay, oneOff) },
      { name: 'Double current pace', p: project(pacePerDay * 2, oneOff) },
      { name: 'Your what-if pace', p: main }
    ].map(function (s) {
      return Object.assign({ name: s.name }, s.p);
    });

    // Daily cumulative-consumed series for charting: actual pace to today,
    // then what-if pace to window end. Points: {day, consumedPct}.
    var series = [];
    var steps = Math.max(2, Math.min(60, Math.round(windowDays)));
    for (var i = 0; i <= steps; i++) {
      var day = (windowDays * i) / steps;
      var cum = day <= elapsedDays
        ? pacePerDay * day
        : downtime + oneOff + futurePerDay * (day - elapsedDays);
      series.push({
        day: round(day, 2),
        consumedPct: round(allowed > 0 ? (cum / allowed) * 100 : 100, 1)
      });
    }

    var verdict, verdictLevel;
    if (consumedPct >= 100) {
      verdictLevel = 'breached';
      verdict = 'Budget already exhausted. Freeze non-essential releases and ' +
        'agree a recovery plan / SLO review with stakeholders.';
    } else if (main.exhaustsWithinWindow) {
      verdictLevel = 'critical';
      verdict = 'At this pace the budget runs out on day ' + main.exhaustionDay +
        ' of ' + windowDays + ' — before the window ends. Cut downtime to at most ' +
        round(maxPerDayRemaining, 2) + ' min/day to finish inside budget.';
    } else if (main.projectedConsumedPct >= 75) {
      verdictLevel = 'warning';
      verdict = 'Finishes inside budget but with little headroom (' +
        main.projectedConsumedPct + '% consumed). One bad incident changes this.';
    } else {
      verdictLevel = 'healthy';
      verdict = 'On track: projected ' + main.projectedConsumedPct +
        '% of budget consumed by window end at this pace.';
    }

    return {
      target: target, windowDays: windowDays, elapsedDays: elapsedDays,
      remainingDays: round(remainingDays, 2),
      allowedDowntimeMinutes: round(allowed, 1),
      downtimeMinutes: downtime,
      remainingMinutes: round(remaining, 1),
      consumedPct: round(consumedPct, 1),
      pacePerDay: round(pacePerDay, 2),
      sustainablePerDay: round(sustainablePerDay, 2),
      burnRate: round(burnRate, 2),
      futureDowntimePerDay: round(futurePerDay, 2),
      oneOffIncidentMinutes: oneOff,
      projectedTotalMinutes: main.projectedTotalMinutes,
      projectedConsumedPct: main.projectedConsumedPct,
      projectedAchievedSlo: main.projectedAchievedSlo,
      daysUntilExhaustion: main.daysUntilExhaustion,
      exhaustsWithinWindow: main.exhaustsWithinWindow,
      exhaustionDay: main.exhaustionDay,
      maxDowntimePerDayRemaining: round(maxPerDayRemaining, 2),
      requiredReductionPct: round(requiredReductionPct, 1),
      scenarios: scenarios,
      series: series,
      verdict: verdict, verdictLevel: verdictLevel
    };
  }

  // Shareable state: encode forecast inputs as URL query params.
  var PARAMS = {
    target: 'f_target', windowDays: 'f_window', elapsedDays: 'f_elapsed',
    downtimeMinutes: 'f_downtime', futureDowntimePerDay: 'f_future',
    oneOffIncidentMinutes: 'f_oneoff'
  };
  function encodeState(input) {
    var parts = [];
    Object.keys(PARAMS).forEach(function (key) {
      var v = input ? input[key] : undefined;
      if (v !== undefined && v !== null && v !== '' && finite(Number(v))) {
        parts.push(PARAMS[key] + '=' + encodeURIComponent(Number(v)));
      }
    });
    return parts.join('&');
  }
  function decodeState(query) {
    var out = {};
    String(query || '').replace(/^\?/, '').split('&').forEach(function (pair) {
      if (!pair) return;
      var eq = pair.indexOf('=');
      if (eq < 0) return;
      var key = decodeURIComponent(pair.slice(0, eq));
      var value = Number(decodeURIComponent(pair.slice(eq + 1)));
      Object.keys(PARAMS).forEach(function (name) {
        if (PARAMS[name] === key && finite(value)) out[name] = value;
      });
    });
    return out;
  }

  // Exportable Markdown report for incident reviews / stakeholder updates.
  function forecastReport(r) {
    if (!r) return '';
    var lines = [
      '# Error Budget Forecast — ' + r.target + '% SLO / ' + r.windowDays + ' days',
      '',
      '- Day ' + r.elapsedDays + ' of ' + r.windowDays +
        ' (' + r.remainingDays + ' days left)',
      '- Budget: ' + r.allowedDowntimeMinutes + ' min allowed, ' +
        r.downtimeMinutes + ' min used (' + r.consumedPct + '%), ' +
        r.remainingMinutes + ' min left',
      '- Pace so far: ' + r.pacePerDay + ' min/day (sustainable ' +
        r.sustainablePerDay + ' min/day, burn rate ' + r.burnRate + 'x)',
      '- What-if pace: ' + r.futureDowntimePerDay + ' min/day' +
        (r.oneOffIncidentMinutes ? ' + one-off ' + r.oneOffIncidentMinutes + ' min incident' : ''),
      '- Projected end: ' + r.projectedTotalMinutes + ' min (' +
        r.projectedConsumedPct + '% of budget, achieved SLO ' +
        r.projectedAchievedSlo + '%)',
      '- Budget exhaustion: ' + (r.daysUntilExhaustion === null
        ? 'never at this pace'
        : 'in ' + r.daysUntilExhaustion + ' days (day ' + r.exhaustionDay + ')' +
          (r.exhaustsWithinWindow ? ' — INSIDE this window' : ' — after this window')),
      '- Max downtime to finish inside budget: ' +
        r.maxDowntimePerDayRemaining + ' min/day' +
        (r.requiredReductionPct > 0
          ? ' (' + r.requiredReductionPct + '% below current pace)' : ''),
      '',
      'Verdict: ' + r.verdict,
      '',
      '| Scenario | min/day | Projected consumed | Exhausts |',
      '|---|---:|---:|---|'
    ];
    r.scenarios.forEach(function (s) {
      lines.push('| ' + s.name + ' | ' + s.downtimePerDay + ' | ' +
        s.projectedConsumedPct + '% | ' +
        (s.daysUntilExhaustion === null ? 'never'
          : 'day ' + s.exhaustionDay + (s.exhaustsWithinWindow ? ' ⚠️' : '')) + ' |');
    });
    lines.push('', 'Generated with SRE Command Center — ' +
      'https://subhasis0007.github.io/sre-command-center/');
    return lines.join('\n');
  }

  var api = {
    errorBudgetForecast: errorBudgetForecast,
    encodeState: encodeState,
    decodeState: decodeState,
    forecastReport: forecastReport
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SREForecast = api;
})(typeof window !== 'undefined' ? window : globalThis);
