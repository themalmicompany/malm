# Evaluation fixtures

Synthetic evaluation inputs for the evaluation tests and for local server runs.

- `pass/` prints `ok`, so its `fixture-output` requirement passes. `fail/` prints `FAILED`, so it
  fails. Both use one Codex agent and feed the tests only; the tests run `project/index.js`
  directly.
- `claude-pass/` and `claude-fail/` use a static Linux executable and one Claude Code agent for a
  local server run on a connected Claude plan.
- `semver-pass/` installs npm `semver` 7.8.6; one Claude Code trial checks that `semver 1.2.3`
  exits 0 and prints `1.2.3`. It is the fixture for
  [`linux-clean-clone.sh`](../../.github/scripts/linux-clean-clone.sh).

Change `model` in an `eval.json` to a model your credential can use; the
[local server reference](../../docs/site/reference/local-server.mdx) lists the gateway's models.

To run the Claude fixtures on a local k3d server, build their executables with Docker, copy both
folders to scratch space so the relative paths still resolve, then set up and submit each one:

```bash
bash fixtures/local-eval-run/build-claude-fixtures.sh
fixture_dir=$(mktemp -d)
cp -R fixtures/local-eval-run/claude-pass fixtures/local-eval-run/claude-fail "$fixture_dir/"
malm --profile local eval setup --config "$fixture_dir/claude-pass/eval.json"
malm --profile local eval execute <evaluation_id> --claude-plan
malm --profile local eval watch --evaluation <evaluation_id> --execution <execution_id>
```

`claude-pass` should pass `fixture-output` and `claude-fail` should fail it. The built binaries
are ignored by Git.
