import { test } from 'node:test';
import { execSync } from 'node:child_process';
test('longhorn 14931 real iscsi probe', { timeout: 18000000 }, () => {
  execSync('bash repro14931/probe.sh', { stdio: 'inherit' });
});
