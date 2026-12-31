#!/usr/bin/env bash
set -uo pipefail
read -r ARM START COUNT < repro14931/arm.txt || ARM=A
bash repro14931/run-longhorn.sh "${ARM:-A}" "${START:-0}" "${COUNT:-48}"
rc=$?
echo "::warning title=LH14931::SCRIPT_EXIT=$rc arm=${ARM:-A} start=${START:-0} count=${COUNT:-48}"
exit $rc
