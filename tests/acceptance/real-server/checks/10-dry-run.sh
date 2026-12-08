# Set up every canary eval and dry-run it: the interface, source and agent kinds must all be accepted
# with no blocker. EVAL_IDS maps an eval name to its evaluation ID for later checks.
declare -A EVAL_IDS=()
for dir in "$EVALS"/*/; do
  name=$(basename "$dir")
  id=$(cd "$dir" && MA eval setup --config ./eval.json 2>"$WORK/log/$name-setup.err" | jv 'd.data.evaluation_id')
  if [ -z "$id" ]; then row "setup $name" ok failed bad; continue; fi
  EVAL_IDS[$name]=$id
  MA eval execute --evaluation "$id" --dry-run >"$WORK/log/$name-dry-run.json" 2>"$WORK/log/$name-dry-run.err"
  check "dry run $name" 0 "$(jv 'd.data.blockers.length' <"$WORK/log/$name-dry-run.json")"
done
