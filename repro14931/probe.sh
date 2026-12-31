#!/usr/bin/env bash
set -uo pipefail
ARM=$(cat repro14931/arm.txt 2>/dev/null || echo A)
bash repro14931/run-longhorn.sh "$ARM"
