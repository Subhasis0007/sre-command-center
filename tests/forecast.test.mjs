import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../forecast.js');

// 99.9% / 30d budget = 43.2 min. Day 10, 18 min used => pace 1.8/day,
// sustainable 1.44/day, burn (18/43.2)/(10/30) = 1.25x.
test('forecast: pace, burn rate and projection at current pace', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18
  });
  assert.equal(r.allowedDowntimeMinutes, 43.2);
  assert.equal(r.pacePerDay, 1.8);
  assert.equal(r.sustainablePerDay, 1.44);
  assert.equal(r.burnRate, 1.25);
  assert.equal(r.projectedTotalMinutes, 54); // 18 + 1.8*20
  assert.equal(r.projectedConsumedPct, 125);
  assert.equal(r.exhaustsWithinWindow, true);
  assert.equal(r.daysUntilExhaustion, 14); // 25.2 left / 1.8
  assert.equal(r.exhaustionDay, 24);
  assert.equal(r.verdictLevel, 'critical');
});

test('forecast: max pace to finish inside budget + required reduction', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18
  });
  assert.equal(r.maxDowntimePerDayRemaining, 1.26); // 25.2 / 20
  assert.equal(r.requiredReductionPct, 30); // 1 - 1.26/1.8
});

test('forecast: what-if pace override and one-off incident', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18,
    futureDowntimePerDay: 0.5, oneOffIncidentMinutes: 10
  });
  assert.equal(r.projectedTotalMinutes, 38); // 18 + 10 + 0.5*20
  assert.equal(r.exhaustsWithinWindow, false);
  assert.equal(r.daysUntilExhaustion, 30.4); // (25.2-10)/0.5, after window
});

test('forecast: zero future downtime never exhausts; healthy verdict', () => {
  const r = F.errorBudgetForecast({
    target: 99.95, windowDays: 30, elapsedDays: 15, downtimeMinutes: 5,
    futureDowntimePerDay: 0
  });
  assert.equal(r.daysUntilExhaustion, null);
  assert.equal(r.projectedConsumedPct, 23.1); // 5/21.6
  assert.equal(r.verdictLevel, 'healthy');
});

test('forecast: already breached', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 20, downtimeMinutes: 60
  });
  assert.equal(r.verdictLevel, 'breached');
  assert.equal(r.daysUntilExhaustion, 0);
  assert.equal(r.maxDowntimePerDayRemaining, 0);
});

test('forecast: scenarios are ordered and monotone in pace', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18,
    futureDowntimePerDay: 1
  });
  assert.equal(r.scenarios.length, 5);
  const pcts = r.scenarios.slice(0, 4).map((s) => s.projectedConsumedPct);
  assert.deepEqual(pcts, [...pcts].sort((a, b) => a - b));
  assert.equal(r.scenarios[4].name, 'Your what-if pace');
  assert.equal(r.scenarios[4].downtimePerDay, 1);
});

test('forecast: chart series spans window and crosses 100% when breaching', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18
  });
  assert.equal(r.series[0].day, 0);
  assert.equal(r.series[r.series.length - 1].day, 30);
  assert.equal(r.series[r.series.length - 1].consumedPct, 125);
  const atElapsed = r.series.reduce((best, p) =>
    Math.abs(p.day - 10) < Math.abs(best.day - 10) ? p : best);
  assert.ok(Math.abs(atElapsed.consumedPct - 41.7) < 1);
});

test('forecast: invalid inputs return null', () => {
  const base = { target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18 };
  for (const change of [
    { target: 100 }, { target: 0 }, { windowDays: 0 },
    { elapsedDays: 31 }, { elapsedDays: -1 }, { downtimeMinutes: -1 },
    { futureDowntimePerDay: -1 }, { oneOffIncidentMinutes: NaN },
    { target: 'x' }
  ]) {
    assert.equal(F.errorBudgetForecast({ ...base, ...change }), null, JSON.stringify(change));
  }
});

test('share state: encode/decode round-trips, ignores junk', () => {
  const input = {
    target: 99.95, windowDays: 90, elapsedDays: 30, downtimeMinutes: 40,
    futureDowntimePerDay: 1.5, oneOffIncidentMinutes: 0
  };
  assert.deepEqual(F.decodeState('?' + F.encodeState(input)), input);
  assert.deepEqual(F.decodeState('?f_target=99.9&evil=1&f_window=abc'), { target: 99.9 });
  assert.equal(F.encodeState({ target: 'x' }), '');
});

test('report: markdown contains verdict, scenarios and exhaustion', () => {
  const r = F.errorBudgetForecast({
    target: 99.9, windowDays: 30, elapsedDays: 10, downtimeMinutes: 18
  });
  const md = F.forecastReport(r);
  assert.match(md, /# Error Budget Forecast — 99\.9% SLO \/ 30 days/);
  assert.match(md, /burn rate 1\.25x/);
  assert.match(md, /INSIDE this window/);
  assert.match(md, /\| Current pace \| 1\.8 \| 125% \| day 24/);
  assert.equal(F.forecastReport(null), '');
});
