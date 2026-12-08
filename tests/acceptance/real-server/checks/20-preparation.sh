# Run one real execution per distinct interface kind, source kind and plugin format, and per agent
# kind not yet covered (preparation builds a runtime per agent). Wait until its preparation has
# finished (the trials then reach for a model), and cancel it.
kinds=$(node -e '
const fs = require("fs"), dir = process.argv[1], seen = new Set(), picked = [];
const configs = fs.readdirSync(dir).sort().filter((name) => fs.statSync(`${dir}/${name}`).isDirectory())
  .map((name) => [name, JSON.parse(fs.readFileSync(`${dir}/${name}/eval.json`, "utf8"))]);
const pick = (key, name, config) => {
  if (seen.has(key)) return;
  if (!picked.includes(name)) picked.push(name);
  [[config.interface.kind, config.source?.kind, config.interface.format].join(":"),
    ...config.agents.map((agent) => `agent:${agent.kind}`)].forEach((covered) => seen.add(covered));
};
for (const [name, config] of configs) pick([config.interface.kind, config.source?.kind, config.interface.format].join(":"), name, config);
for (const [name, config] of configs) for (const agent of config.agents) pick(`agent:${agent.kind}`, name, config);
console.log(picked.join("\n"));' "$EVALS") && [ -n "$kinds" ] || row "preparation kinds" listed unreadable bad

execution_stage() { # execution_stage <evaluation> <execution>: stage, then the preparation failure
  # A preparation that failed without a recorded cause never requests a trial, so no request time
  # counts as a failure too.
  MA execution watch --evaluation "$1" --execution "$2" --once 2>/dev/null |
    jv 'const k = d.data.execution.kubernetes_status; [k?.stage ?? d.data.execution.status, k && !k.preparation_failure && !k.timings.requested_at ? "no-trial-requested" : JSON.stringify(k?.preparation_failure ?? null)].join(" ")'
}

for name in $kinds; do
  id=${EVAL_IDS[$name]:-}
  [ -z "$id" ] && { row "preparation $name" ready "no evaluation" bad; continue; }
  x=$(MA eval execute --evaluation "$id" 2>"$WORK/log/$name-execute.err" | jv 'd.data.execution.execution_id')
  [ -z "$x" ] && { row "preparation $name" ready "execute failed" bad; continue; }
  actual=timeout
  for _ in $(seq $((PREPARATION_TIMEOUT / 10))); do
    seen=$(execution_stage "$id" "$x")
    stage=${seen%% *}
    case $stage in
      # The trials were requested or started, so preparation finished. A trial may already have
      # failed on the fake model's reply; only a recorded preparation failure counts against us.
      requested | running | stopping | finalizing | completed | failed)
        if [ "${seen#* }" = null ]; then actual=ready; else actual="$seen"; fi
        break ;;
      cancelled | unknown) actual="$seen"; break ;;
    esac
    sleep 10
  done
  check "preparation $name" ready "$actual"
  MA execution cancel --evaluation "$id" --execution "$x" >/dev/null 2>&1
  MA execution watch --evaluation "$id" --execution "$x" --timeout 300 --interval 5 >/dev/null 2>&1
  final=$(execution_stage "$id" "$x")
  case ${final%% *} in cancelled | failed | completed) final=ended ;; esac
  check "cancel $name" ended "$final"
done
