# Run one real execution per distinct interface kind, source kind and plugin format, wait until its
# preparation has finished (the trials then reach for a model), and cancel it. Preparation does not
# depend on the agent, so the first eval of each kind stands in for the other agents.
kinds=$(node -e '
const fs = require("fs"), dir = process.argv[1], seen = new Set();
for (const name of fs.readdirSync(dir).sort()) {
  const config = JSON.parse(fs.readFileSync(`${dir}/${name}/eval.json`, "utf8"));
  const kind = [config.interface.kind, config.source?.kind, config.interface.format].join(":");
  if (!seen.has(kind)) { seen.add(kind); console.log(name); }
}' "$EVALS")

execution_stage() { # execution_stage <evaluation> <execution>: stage, then the preparation failure
  MA execution watch --evaluation "$1" --execution "$2" --once 2>/dev/null |
    jv '[d.data.execution.kubernetes_status?.stage ?? d.data.execution.status, JSON.stringify(d.data.execution.kubernetes_status?.preparation_failure ?? null)].join(" ")'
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
