#!/usr/bin/env bash
set -uo pipefail
ARM=$(cat repro14931/arm.txt 2>/dev/null || echo A)
bash repro14931/run-longhorn.sh "$ARM"
rc=$?
# node --test masks child exit codes as 1; surface the real script exit
# (0=hang reproduced/clean-B, 1=no hang, 3=sanity fail, 4=kubeconfig fail, 5=longhorn fail)
echo "::warning title=LH14931::SCRIPT_EXIT=$rc arm=$ARM"
exit $rc
