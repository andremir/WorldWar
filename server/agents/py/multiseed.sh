#!/bin/bash
# Evidence harness: train N independent DQN seeds, run each through the
# deterministic championship, and print the cross-seed aggregate. One seed
# is an anecdote; five seeds with a CI is evidence.
set -u
cd "$(dirname "$0")"
# Refuse to double-launch: concurrent harnesses interleave brain writes.
if pgrep -f train_dqn > /dev/null; then
  echo "train_dqn already running — kill strays first (pkill -f train_dqn)"; exit 1
fi
SEEDS=(11 22 33 44 55)
EPISODES="${EPISODES:-300}"
ARENA_EPISODES="${ARENA_EPISODES:-30}"

echo "=== training ${#SEEDS[@]} seeds (${EPISODES} eps each, 2 concurrent) ==="
for ((i = 0; i < ${#SEEDS[@]}; i += 2)); do
  batch=("${SEEDS[@]:i:2}")
  pids=()
  for s in "${batch[@]}"; do
    python3 train_dqn.py --episodes "$EPISODES" --steps 60 --eval 5 --seed "$s" \
      --out "../results/dqn-seed$s.json" > "../results/train-seed$s.log" 2>&1 &
    pids+=($!)
    echo "  seed $s training (pid $!)"
  done
  for p in "${pids[@]}"; do wait "$p"; done
done

echo "=== championships (one per seed, ${ARENA_EPISODES} eps, deterministic) ==="
cd ../..
for s in "${SEEDS[@]}"; do
  MLFLOW_TRACKING_URI="${MLFLOW_TRACKING_URI:-}" npx tsx agents/arena.ts \
    --lineup persona:farmer,persona:warlord,persona:trader,persona:turtle,goals:ladder \
    --brain "agents/results/dqn-seed$s.json" --episodes "$ARENA_EPISODES" --steps 40 \
    > "agents/results/arena-seed$s.log" 2>&1
  grep -E "dqn:trained" "agents/results/arena-seed$s.log" | head -1
done

echo "=== cross-seed aggregate ==="
python3 - <<'EOF'
import json, re, glob, statistics as st
rows = []
for f in sorted(glob.glob('agents/results/arena-seed*.log')):
    seed = re.search(r'seed(\d+)', f).group(1)
    txt = open(f).read()
    m = re.search(r'dqn:trained\s+Elo (\d+) · ([\d.]+) ±([\d.]+) · ([\d.]+)/(\d+) wins', txt)
    rank = None
    for line in txt.splitlines():
        r = re.match(r'\s+(\d)\. dqn:trained', line)
        if r: rank = int(r.group(1))
    if m:
        rows.append({'seed': seed, 'rank': rank, 'elo': int(m.group(1)),
                     'mean': float(m.group(2)), 'wins': float(m.group(4))})
print(json.dumps(rows, indent=2))
if len(rows) >= 2:
    elos = [r['elo'] for r in rows]; means = [r['mean'] for r in rows]; ranks=[r['rank'] for r in rows]
    n = len(elos)
    ci = lambda xs: 2.78 * st.stdev(xs) / (n ** 0.5) if n > 1 else 0  # t(df=4)≈2.78
    print(f"\nDQN across {n} independent seeds:")
    print(f"  Elo   {st.mean(elos):.0f} ± {ci(elos):.0f} (95% CI)")
    print(f"  score {st.mean(means):.1f} ± {ci(means):.1f}")
    print(f"  ranks {sorted(ranks)}")
    json.dump({'seeds': rows, 'elo_mean': st.mean(elos), 'elo_ci95': ci(elos),
               'score_mean': st.mean(means), 'score_ci95': ci(means)},
              open('agents/results/multiseed-summary.json', 'w'), indent=2)
    print("summary → agents/results/multiseed-summary.json")
EOF
echo "MULTISEED HARNESS DONE"
