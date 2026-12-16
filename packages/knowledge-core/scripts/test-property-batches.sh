#!/bin/sh
# Full-volume side-index property test, split into parallel batches of disjoint seeds.
#   SIDE_SEEDS  total random histories (default 300)
#   BATCHES     parallel processes (default: CPU cores - 1, at most SIDE_SEEDS)
#   SIDE_SEED_BASE  first seed (default: random, printed for replay)
# Batch 0 also runs the mutation check; the others skip it. Exits non-zero if any batch fails.
# Run after `npm run build` (uses dist/).
set -u
cd "$(dirname "$0")/.."
TOTAL=${SIDE_SEEDS:-300}
CORES=$(node -e 'console.log(Math.max(1, require("os").availableParallelism() - 1))')
N=${BATCHES:-$CORES}; [ "$N" -gt "$TOTAL" ] && N=$TOTAL
BASE=${SIDE_SEED_BASE:-$(node -e 'console.log(require("crypto").randomBytes(3).readUIntBE(0,3)*1000)')}
PER=$(( (TOTAL + N - 1) / N ))
echo "side-index property: $TOTAL histories as $N batches of up to $PER, seeds $BASE..$((BASE + TOTAL - 1))"
LOGS=$(mktemp -d); PIDS=""; i=0
while [ $i -lt $N ]; do
  START=$((BASE + i * PER)); COUNT=$PER
  [ $((i * PER + COUNT)) -gt "$TOTAL" ] && COUNT=$((TOTAL - i * PER))
  [ "$COUNT" -le 0 ] && break
  SKIP=1; [ $i -eq 0 ] && SKIP=0
  SIDE_SEED_BASE=$START SIDE_SEEDS=$COUNT SIDE_SKIP_MUTANTS=$SKIP \
    node --test dist/__tests__/side-index-property.test.js > "$LOGS/batch-$i.log" 2>&1 &
  PIDS="$PIDS $!"; i=$((i + 1))
done
FAIL=0; i=0
for p in $PIDS; do
  if wait "$p"; then echo "batch $i: pass"; else echo "batch $i: FAIL (log: $LOGS/batch-$i.log)"; FAIL=1; fi
  i=$((i + 1))
done
[ $FAIL -eq 0 ] && echo "all batches passed" || echo "some batches failed; replay a seed with SIDE_SEED=<n> (see the batch log)"
exit $FAIL
