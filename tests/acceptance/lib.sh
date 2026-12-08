# Shared helpers for the acceptance drivers (canary/run.sh, real-server/run.sh). Source it after setting
# WORK, MALM_BIN, ORIGIN and ADMIN_EMAIL; it keeps the result rows in ROWS and FAILED.
declare -a ROWS=()
FAILED=0
row() { # row <name> <expected> <actual> <ok|bad|skip>
  ROWS+=("$(printf '%-34s %-10s %-34s %s' "$1" "$2" "$3" "$4")")
  [ "$4" = bad ] && FAILED=1
  printf '  %-34s %-10s %-34s %s\n' "$1" "$2" "$3" "$4"
  return 0
}
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then row "$1" "$2" "$3" ok; else row "$1" "$2" "$3" bad; fi
}
jv() { node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const d=JSON.parse(s);const v=('"$1"');console.log(v===undefined?"":v)}catch{console.log("")}})'; }

# Server commands take no API key; everything else uses the minted organization key.
M() { "$MALM_BIN" "$@"; }
MA() { MALM_API_KEY=$(<"$WORK/api-key") "$MALM_BIN" --api-origin "$ORIGIN" --allow-loopback-http "$@"; }
NOKEYS=(env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u DEEPSEEK_API_KEY)

# Sorted provider list in the cluster's model gateway secret: "none" when the secret is absent or
# lists no provider, "unreadable" when kubectl or the JSON fails, so a broken read never passes.
gateway_providers() {
  local raw
  docker exec k3d-malm-server-0 kubectl get namespace malm >/dev/null 2>&1 || { echo unreadable; return; }
  if ! raw=$(docker exec k3d-malm-server-0 kubectl get secret malm-model-config -n malm \
    -o jsonpath='{.data.gateway\.json}' 2>/dev/null); then echo none; return; fi
  [ -z "$raw" ] && { echo none; return; }
  local out
  out=$(printf '%s' "$raw" | base64 -d 2>/dev/null | jv '[...new Set(d.providers.map(p=>p.provider))].sort().join(",")')
  echo "${out:-unreadable}"
}

# Set the admin password from the one-time link `up` printed, then mint an organization API key the
# way the CLI device login does (a fresh MALM_HOME has no credential store).
bootstrap_auth() { # bootstrap_auth <up-output-file>
  umask 077
  openssl rand -hex 18 >"$WORK/password"
  UP_OUT="$WORK/$1" PW_FILE="$WORK/password" KEY_FILE="$WORK/api-key" ORIGIN="$ORIGIN" EMAIL="$ADMIN_EMAIL" node --input-type=module - <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const { UP_OUT, PW_FILE, KEY_FILE, ORIGIN, EMAIL } = process.env;
const password = readFileSync(PW_FILE, 'utf8').trim();
let cookies = [];
const call = async (path, body, headers = {}) => {
  const res = await fetch(ORIGIN + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: cookies.join('; '), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  cookies = [...cookies, ...res.headers.getSetCookie().map((c) => c.split(';')[0])];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const link = readFileSync(UP_OUT, 'utf8').match(/https?:\/\/[^\s"]+token=[^\s"]+/u)?.[0];
if (!link) throw new Error('no set-password link in the up output');
const url = new URL(link);
const token = url.searchParams.get('token') ?? new URLSearchParams(url.hash.slice(1)).get('token');
let r = await call('/api/auth/reset-password', { newPassword: password, token });
if (r.status !== 200) throw new Error(`reset-password ${r.status}`);
const start = (await call('/api/auth/device/code', { client_id: 'malm-cli' })).body;
await call('/api/auth/sign-in/email', { email: EMAIL, password });
const org = (await call('/api/auth/organization/list')).body[0].id;
r = await call('/api/auth/cli/device/approve', { userCode: start.user_code, organizationId: org });
if (r.status !== 200) throw new Error(`device approve ${r.status}`);
await new Promise((done) => setTimeout(done, ((start.interval ?? 5) + 1) * 1000));
const tok = (await call('/api/auth/cli/token', { device_code: start.device_code, client_id: 'malm-cli' })).body;
r = await call(`/v1/orgs/${org}/api-keys`, { name: 'canary' }, { authorization: `Bearer ${tok.access_token}`, 'malm-credential-type': 'oauth' });
if (r.status >= 300) throw new Error(`api-key ${r.status}`);
writeFileSync(KEY_FILE, r.body.key ?? r.body.api_key ?? r.body.secret, { mode: 0o600 });
JS
}

server_up() { # server_up <label> <env-prefix...> -- <up args...>; output kept private (set-password link)
  local label=$1; shift
  local -a prefix=()
  while [ "$1" != -- ]; do prefix+=("$1"); shift; done
  shift
  ( umask 077; "${prefix[@]}" "$MALM_BIN" server up --admin-email "$ADMIN_EMAIL" --admin-name "Canary Admin" \
      --admin-org "Canary Org" --admin-slug canary "$@" </dev/null >"$WORK/$label.out" 2>"$WORK/$label.err" )
  local rc=$?
  if [ $rc -eq 0 ]; then
    check "server up ($label)" ok ok
  else
    row "server up ($label)" ok "exit $rc: $(sed -n 's/.*"code":"\([A-Z_]*\)".*/\1/p' "$WORK/$label.out" | head -1)" bad
  fi
  return $rc
}

status_of() { # status_of <evaluation> <execution>
  MA execution watch --evaluation "$1" --execution "$2" --once 2>/dev/null | jv 'd.data.execution.status'
}

