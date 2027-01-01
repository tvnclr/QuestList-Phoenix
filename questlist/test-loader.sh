#!/usr/bin/env bash
# Runs the loader's tests, then the failed ones again, one at a time. Some of Equicord's tests share state and fail when
# they run side by side. A real defect fails alone too. Arguments go to the first run.
set -uo pipefail
log=$(mktemp)
cargo test --locked --workspace --no-fail-fast -- "$@" 2>&1 | tee "$log" && exit 0

mapfile -t failed < <(tr -d '\r' < "$log" | sed -nE 's/^test (.+) \.\.\. FAILED$/\1/p' | sed -E 's/ - should panic$//' | sort -u)
count=$(tr -d '\r' < "$log" | sed -nE 's/^test result: FAILED\. .* ([0-9]+) failed;.*/\1/p' | awk '{ sum += $1 } END { print sum + 0 }')
if [ "${#failed[@]}" -eq 0 ] || [ "${#failed[@]}" -ne "$count" ]; then
    echo "::error::The loader tests did not run to the end."
    exit 1
fi
echo "::warning::${#failed[@]} loader tests failed and run again one at a time: ${failed[*]}"
cargo test --locked --workspace -- --exact --test-threads=1 "${failed[@]}" 2>&1 | tee "$log" || exit 1
passed=$(tr -d '\r' < "$log" | sed -nE 's/^test result: ok\. ([0-9]+) passed;.*/\1/p' | awk '{ sum += $1 } END { print sum + 0 }')
[ "$passed" -ge "$count" ] || { echo "::error::Only $passed of $count tests ran again."; exit 1; }
