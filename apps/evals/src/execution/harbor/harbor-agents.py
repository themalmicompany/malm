"""Reuse Harbor's OpenCode execution; preparation already installed its exact version."""
from harbor.agents.installed.opencode import OpenCode
from harbor.agents.installed.codex import Codex
from harbor.agents.installed.claude_code import ClaudeCode
import os
import shlex
import hashlib
import json
import re
import stat
import tempfile
from pathlib import Path
from harbor.models.trajectories.trajectory import Trajectory


PLAN_MODEL_ALIAS_ENV_NAMES = (
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
)


def plan_agent_binding(planned_agent, binding, environ=None):
    """Point a planned Claude plan agent at the gateway without saving its grant."""
    source = os.environ if environ is None else environ
    grant = source.get(binding['credential_env'], '')
    if not grant:
        raise RuntimeError('The Claude plan gateway grant is unavailable')
    agent = planned_agent.model_copy(deep=True)
    agent.env['ANTHROPIC_BASE_URL'] = binding['base_url']
    # Harbor saves AgentConfig.env to the trial's config.json, so only the grant's
    # env var name is saved; the agent builds the custom header at exec time.
    agent.kwargs['plan_grant_env'] = binding['credential_env']
    # _resolve_auth_env() returns {}, so Harbor's custom-base alias block never
    # runs; pin every tier to the trial's model or background/subagent calls
    # would use others and the gateway would reject them.
    for name in PLAN_MODEL_ALIAS_ENV_NAMES:
        agent.env[name] = agent.model_name
    return agent


def codex_plan_agent_binding(planned_agent, binding, environ=None):
    """Point a planned ChatGPT plan Codex agent at the gateway without saving its grant."""
    source = os.environ if environ is None else environ
    if not source.get(binding['credential_env'], ''):
        raise RuntimeError('The ChatGPT plan gateway grant is unavailable')
    agent = planned_agent.model_copy(deep=True)
    agent.env['OPENAI_BASE_URL'] = binding['base_url'].rstrip('/') + '/v1'
    # Only the grant's env var name is saved; the agent reads it at exec time.
    agent.kwargs['plan_grant_env'] = binding['credential_env']
    return agent


def with_mounted_codex_auth(path, command):
    """Link Codex's auth.json to the mounted plan file; its content never enters argv, env or stdin."""
    return (
        'if [ -d "$CODEX_HOME" ]; then ln -sf ' + shlex.quote(path) + ' "$CODEX_HOME/auth.json"; fi; '
        + command
    )


def direct_agent_environment(import_path, target, base_url):
    """The endpoint env a direct agent gets from its TypeScript-written binding.

    The assignment writer owns `credential_env` and `base_url`; this side maps
    the target to the CLI's provider variable and keeps OpenCode on its native
    provider config.
    """
    if import_path == 'malm_agents:PreinstalledOpenCode':
        return {}
    if target == 'ANTHROPIC_API_KEY':
        return {'ANTHROPIC_BASE_URL': base_url}
    return {'OPENAI_BASE_URL': base_url.rstrip('/') + '/v1'}


def with_mounted_oauth_token(path, command):
    """Read the plan token inside the pod; its value never enters argv, env or stdin."""
    return 'export CLAUDE_CODE_OAUTH_TOKEN="$(cat ' + shlex.quote(path) + ')"; ' + command


def plan_grant_header(grant):
    """The only place a plan run's gateway grant travels: this header, beside the token."""
    return 'x-malm-model-grant: ' + grant


def mcp_header_value(auth, reference):
    """The header value an agent expands from its own environment at connect time.

    The config file holds only the variable's name, never its value.
    """
    if re.search(r'[${}]', auth['prefix']):
        raise ValueError('An MCP header prefix cannot contain variable syntax.')
    return auth['prefix'] + reference.replace('NAME', auth['key_env'])


class DirectModelCredential:
    def __init__(self, *args, direct_credential=None, plugin=None, mcp_http_auth=None, **kwargs):
        self._direct_credential = direct_credential
        self._plugin = plugin
        # {header, key_env, prefix}: Kubernetes has no forwarder, so the agent sends the header.
        self._mcp_http_auth = mcp_http_auth
        super().__init__(*args, **kwargs)

    def _env_sources(self):
        # Direct runs must not inherit a host's proxy URL or alternative auth.
        return (self._extra_env,)

    async def _upload_config_text(self, environment, *, content, remote_path, filename):
        if environment.type() != 'malm-kubernetes':
            return await super()._upload_config_text(environment, content=content, remote_path=remote_path, filename=filename)
        with tempfile.TemporaryDirectory(prefix='malm-agent-config-') as directory:
            source = Path(directory) / filename
            source.write_text(content)
            source.chmod(0o600)
            await environment.upload_file(source, remote_path)
        result = await environment.exec(f'chmod 600 {shlex.quote(remote_path)}', user='1000')
        if result.return_code != 0:
            raise RuntimeError('Could not protect the prepared agent configuration.')

    async def _exec(self, environment, command, user=None, env=None, cwd=None, timeout_sec=None):
        # A plugin candidate needs its root even on a plan execution, which has no
        # direct credential and returns early below.
        if self._plugin and isinstance(self, ClaudeCode):
            env = {**(env or {}), 'CLAUDE_CODE_PLUGIN_DIRS': self._plugin['root']}
        if not self._direct_credential:
            return await super()._exec(environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec)
        credential = os.environ.get(self._direct_credential['source'])
        if not credential:
            raise RuntimeError('The selected direct model credential is unavailable.')
        env = {**(env or {}), self._direct_credential['target']: credential}
        # Harbor's trial scope overrides per-command env, including its placeholder.
        with environment.scoped_exec_env({self._direct_credential['target']: credential}):
            return await super()._exec(environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec)


class DirectClaudeCode(DirectModelCredential, ClaudeCode):
    def __init__(self, *args, mounted_oauth_token_path=None, plan_grant_env=None, **kwargs):
        self._mounted_oauth_token_path = mounted_oauth_token_path
        # Only the gateway grant's env var name is saved, never the grant itself.
        self._plan_grant_env = plan_grant_env
        self._workdir = None
        super().__init__(*args, **kwargs)

    async def run(self, instruction, environment, context):
        # The agent's `claude` runs in the task workdir; a nested `claude`
        # elsewhere adds a second session project directory.
        self._workdir = environment.task_env_config.workdir
        return await super().run(instruction, environment, context)

    def _get_session_dir(self):
        session_dirs = self._session_dirs(self.logs_dir)
        if len(session_dirs) > 1 and self._workdir:
            # Claude Code names a project directory after its cwd, as Harbor's handoff does.
            project = re.sub(r'[^A-Za-z0-9-]', '-', self._workdir)
            task_dir = self.logs_dir / 'sessions' / 'projects' / project
            if task_dir in session_dirs:
                return task_dir
        return super()._get_session_dir()

    def _should_force_oauth(self):
        # Harbor's native headless path moves the CLI from the API key to the
        # subscription token; Claude Code then reads CLAUDE_CODE_OAUTH_TOKEN.
        return self._mounted_oauth_token_path is not None

    def _get_env(self, key, *alternatives):
        if self._mounted_oauth_token_path is not None and key == 'CLAUDE_CODE_OAUTH_TOKEN':
            # The command reads the mounted file inside the trial container.
            return None
        return super()._get_env(key, *alternatives)

    def _resolve_auth_env(self):
        if self._mounted_oauth_token_path is not None:
            return {}
        return super()._resolve_auth_env()

    def acp_env(self):
        if self._mounted_oauth_token_path is not None:
            return {}
        return super().acp_env()

    async def _exec(self, environment, command, user=None, env=None, cwd=None, timeout_sec=None):
        environment_type = getattr(environment, 'type', None)
        if (
            self._mounted_oauth_token_path is not None
            and environment_type is not None
            and environment_type() == 'malm-kubernetes'
        ):
            # The token value must never enter exec argv or its stdin export
            # lines; the inner shell reads the mounted 0400 file instead.
            env = {
                key: value
                for key, value in (env or {}).items()
                if key != 'CLAUDE_CODE_OAUTH_TOKEN'
            }
            # Export (not a one-command prefix) so every later command in the
            # `;`-joined Harbor run shape, including the final pipe to `claude`,
            # inherits the token read from the mounted file.
            command = with_mounted_oauth_token(self._mounted_oauth_token_path, command)
        if self._plan_grant_env is not None:
            grant = os.environ.get(self._plan_grant_env)
            if not grant:
                raise RuntimeError('The Claude plan gateway grant is unavailable.')
            # Build the header here from the launcher process env so the grant
            # never enters the trial's saved AgentConfig.env.
            header = plan_grant_header(grant)
            env = {**(env or {}), 'ANTHROPIC_CUSTOM_HEADERS': header}
            with environment.scoped_exec_env({'ANTHROPIC_CUSTOM_HEADERS': header}):
                return await super()._exec(
                    environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec
                )
        return await super()._exec(
            environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec
        )

    def _build_register_mcp_servers_command(self):
        auth = self._mcp_http_auth
        if not auth:
            return super()._build_register_mcp_servers_command()
        servers = {
            server.name: {
                'type': 'http', 'url': server.url,
                'headers': {auth['header']: mcp_header_value(auth, '${NAME}')},
            }
            for server in self.mcp_servers
        }
        return f"echo {shlex.quote(json.dumps({'mcpServers': servers}, indent=2))} > $CLAUDE_CONFIG_DIR/.claude.json"

    async def setup(self, environment):
        if environment.type() != 'malm-kubernetes':
            return await super().setup(environment)
        (self.logs_dir / 'setup').mkdir(parents=True, exist_ok=True)
        if not await self._installed_claude_satisfies_version(environment):
            raise RuntimeError('Prepared Claude Code version differs from the requested version. Run malm eval setup again.')


PLAN_GRANT_ENV = 'MALM_MODEL_GRANT'


class PreparedCodex(DirectModelCredential, Codex):
    def __init__(self, *args, mcp_env_vars=None, mounted_auth_json_path=None, plan_grant_env=None, **kwargs):
        # A ChatGPT plan run reads the access-token-only auth.json mounted in the pod.
        self._mounted_auth_json_path = mounted_auth_json_path
        # Only the gateway grant's env var name is saved, never the grant itself.
        self._plan_grant_env = plan_grant_env
        super().__init__(*args, **kwargs)
        self.mcp_env_vars = mcp_env_vars or []

    async def _exec(self, environment, command, user=None, env=None, cwd=None, timeout_sec=None):
        if self._mounted_auth_json_path is None:
            return await super()._exec(environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec)
        # Harbor's API-key setup links a placeholder auth.json; every later command
        # relinks the mounted plan file first, so `codex exec` reads the plan login.
        command = with_mounted_codex_auth(self._mounted_auth_json_path, command)
        if self._plan_grant_env is None:
            return await super()._exec(environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec)
        grant = os.environ.get(self._plan_grant_env)
        if not grant:
            raise RuntimeError('The ChatGPT plan gateway grant is unavailable.')
        # Codex sends it as the x-malm-model-grant header (env_http_headers); it
        # never enters the trial's saved AgentConfig.env.
        env = {**(env or {}), PLAN_GRANT_ENV: grant}
        with environment.scoped_exec_env({PLAN_GRANT_ENV: grant}):
            return await super()._exec(environment, command, user=user, env=env, cwd=cwd, timeout_sec=timeout_sec)

    async def setup(self, environment):
        if environment.type() != 'malm-kubernetes':
            return await super().setup(environment)
        (self.logs_dir / 'setup').mkdir(parents=True, exist_ok=True)
        if not await self._installed_codex_satisfies_version(environment):
            raise RuntimeError('Prepared Codex version differs from the requested version. Run malm eval setup again.')

    def _resolve_auth_json_path(self):
        # Ignore ambient Codex login configuration on API-key runs.
        return None

    def _build_effective_config(self, openai_base_url=None):
        config = super()._build_effective_config(openai_base_url)
        if openai_base_url:
            # Pinned Codex ignores OPENAI_BASE_URL; use its native HTTP provider config.
            config.pop('openai_base_url', None)
            config['model_provider'] = 'malm'
            provider = {
                'name': 'Malm model gateway', 'base_url': openai_base_url,
                'wire_api': 'responses', 'supports_websockets': False,
                'request_max_retries': 0, 'stream_max_retries': 0,
            }
            if self._mounted_auth_json_path is None:
                provider['env_key'] = 'OPENAI_API_KEY'
            else:
                # The ChatGPT login sends its bearer and account header; the grant
                # travels beside them in its own header.
                provider['requires_openai_auth'] = True
                provider['env_http_headers'] = {'x-malm-model-grant': PLAN_GRANT_ENV}
            config.setdefault('model_providers', {})['malm'] = provider
        for server in self.mcp_servers:
            entry = config['mcp_servers'][server.name]
            entry['required'] = True
            if server.transport == 'stdio':
                entry['env_vars'] = self.mcp_env_vars
            elif self._mcp_http_auth:
                entry.update(self._http_auth_entry(self._mcp_http_auth))
        return config

    @staticmethod
    def _http_auth_entry(auth):
        # Codex reads the whole header value from the variable, so a prefix only
        # works for its native Bearer form.
        if auth['header'].lower() == 'authorization' and auth['prefix'] == 'Bearer ':
            return {'bearer_token_env_var': auth['key_env']}
        if auth['prefix'] == '':
            return {'env_http_headers': {auth['header']: auth['key_env']}}
        raise ValueError(
            'MCP_HEADER_AUTH_UNSUPPORTED: Codex can send an environment variable only as an '
            'Authorization Bearer token or as a header value without a prefix.'
        )

    async def _upload_effective_config(self, environment, config, remote_path):
        await super()._upload_effective_config(environment, config, remote_path)
        if self._plugin:
            selector = shlex.quote(self._plugin['name'] + '@malm-evaluation')
            result = await self.exec_as_agent(
                environment,
                command=f'codex plugin marketplace add /opt/malm && codex plugin add {selector} --json',
                env={'CODEX_HOME': str(self._REMOTE_CODEX_HOME)},
                timeout_sec=60,
            )
            if result.return_code != 0:
                raise RuntimeError('Codex could not install the prepared plugin through its native marketplace loader.')
        if not self.mcp_servers:
            return
        await environment.upload_file(
            Path(__file__).with_name('codex-mcp-readiness.mjs'),
            '/tmp/malm-codex-mcp-readiness.mjs',
        )
        result = await self.exec_as_agent(
            environment,
            command='node /tmp/malm-codex-mcp-readiness.mjs',
            env={'CODEX_HOME': str(self._REMOTE_CODEX_HOME)},
            timeout_sec=90,
        )
        if result.return_code != 0:
            raise RuntimeError(
                f'Codex MCP tool discovery failed before the task (Harbor exit {result.return_code}). '
                'Check codex-mcp-readiness.json if present, then check the server command, '
                'connection and forwarded environment variable names.'
            )


def read_interrupted_output(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid() or before.st_nlink != 1 or before.st_size > 1024 * 1024:
            raise ValueError('Interrupted OpenCode output is not a bounded owned regular file')
        body = source.read(1024 * 1024 + 1)
        after = os.fstat(source.fileno())
        if len(body) != before.st_size or (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise ValueError('Interrupted OpenCode output changed during capture')
        return body


def interrupted_opencode_trajectory(snapshot, session_id, model, version, source_sha256):
    if snapshot['info']['id'] != session_id:
        raise ValueError('Interrupted OpenCode export belongs to another session')
    steps, calls = [], set()
    for message in snapshot['messages']:
        info, parts = message['info'], message['parts']
        if info['sessionID'] != session_id or info['role'] not in ('user', 'assistant'):
            raise ValueError('Interrupted OpenCode message scope differs')
        if info['role'] == 'assistant' and f"{info['providerID']}/{info['modelID']}" != model:
            raise ValueError('Interrupted OpenCode model differs')
        text, tools, results = [], [], []
        for part in parts:
            if part['sessionID'] != session_id or part['messageID'] != info['id']:
                raise ValueError('Interrupted OpenCode part scope differs')
            if part['type'] == 'text':
                if not isinstance(part['text'], str):
                    raise ValueError('Interrupted OpenCode text is invalid')
                text.append(part['text'])
            elif part['type'] == 'tool':
                state, call_id = part['state'], part['callID']
                if info['role'] != 'assistant' or call_id in calls or state['status'] not in ('pending', 'running', 'completed', 'error'):
                    raise ValueError('Interrupted OpenCode tool state is invalid')
                calls.add(call_id)
                tools.append({'tool_call_id': call_id, 'function_name': part['tool'],
                              'arguments': state['input'], 'extra': {'native_status': state['status']}})
                if state['status'] in ('completed', 'error') and isinstance(state.get('output'), str):
                    results.append({'source_call_id': call_id, 'content': state['output']})
        if text or tools:
            steps.append({'step_id': len(steps) + 1, 'source': 'agent' if info['role'] == 'assistant' else 'user',
                          'message': '\n'.join(text), **({'tool_calls': tools} if tools else {}),
                          **({'observation': {'results': results}} if results else {}),
                          'extra': {'native_message_id': info['id']}})
    if not any(step['source'] == 'agent' for step in steps):
        raise ValueError('Interrupted OpenCode export has no recorded agent interaction')
    return Trajectory.model_validate({
        'schema_version': 'ATIF-v1.7', 'session_id': session_id,
        'agent': {'name': 'opencode', 'version': version, 'model_name': model}, 'steps': steps,
        'extra': {'interrupted': True, 'native_export': 'opencode-session.json', 'native_export_sha256': source_sha256},
    })


class PreinstalledOpenCode(DirectModelCredential, OpenCode):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        auth = self._mcp_http_auth
        if auth:
            headers = {auth['header']: mcp_header_value(auth, '{env:NAME}')}
            self._opencode_config = self._deep_merge(
                self._opencode_config,
                {'mcp': {server.name: {'headers': headers} for server in self.mcp_servers}},
            )

    async def setup(self, environment):
        if environment.type() != 'malm-kubernetes':
            return await super().setup(environment)
        # The image is prepared already; Harbor's root installation setup is unnecessary.
        (self.logs_dir / 'setup').mkdir(parents=True, exist_ok=True)
        await self.install(environment)
    async def capture_interrupted_context(self, environment):
        with tempfile.TemporaryDirectory(dir=self.logs_dir) as temporary:
            stream = Path(temporary) / 'stream.jsonl'
            await environment.download_file('/logs/agent/opencode.txt', stream)
            sessions = set()
            for line in read_interrupted_output(stream).splitlines():
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    continue
                if isinstance(event, dict) and event.get('sessionID'):
                    sessions.add(event['sessionID'])
            if len(sessions) != 1:
                raise ValueError('Interrupted OpenCode stream has no unique session')
            session_id = sessions.pop()
            if not isinstance(session_id, str) or not re.fullmatch(r'ses_[A-Za-z0-9]+', session_id):
                raise ValueError('Interrupted OpenCode session identity is invalid')
            result = await self.exec_as_agent(
                environment,
                command=f'opencode export {shlex.quote(session_id)} > /logs/agent/opencode-interrupted-export.json',
                env={'XDG_DATA_HOME': '/logs/agent/opencode/xdg-data',
                     'XDG_STATE_HOME': '/logs/agent/opencode/xdg-state', 'OPENCODE_DISABLE_MODELS_FETCH': '1'},
                timeout_sec=8,
            )
            if result.return_code != 0:
                raise RuntimeError('Interrupted OpenCode session export failed')
            snapshot = Path(temporary) / 'session.json'
            await environment.download_file('/logs/agent/opencode-interrupted-export.json', snapshot)
            body = read_interrupted_output(snapshot)
            trajectory = interrupted_opencode_trajectory(json.loads(body), session_id, self.model_name,
                                                         self.version(), hashlib.sha256(body).hexdigest())
            for name, content in [('opencode-session.json', body),
                                  ('trajectory.json', (json.dumps(trajectory.to_json_dict()) + '\n').encode())]:
                fd = os.open(self.logs_dir / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(fd, 'wb') as output:
                    output.write(content)
                    output.flush()
                    os.fsync(output.fileno())

    async def exec_as_agent(self, environment, command, env=None, **kwargs):
        # Fake Git snapshots write to a missing .git and crash OpenCode with EPIPE.
        # Let the native client detect real repositories instead.
        if env:
            env = {name: value for name, value in env.items() if name != 'OPENCODE_FAKE_VCS'}
        return await super().exec_as_agent(environment, command, env=env, **kwargs)

    async def install(self, environment):
        result = await self.exec_as_agent(environment, command="opencode --version")
        if result.return_code != 0 or (result.stdout or "").strip() != self.version():
            raise RuntimeError("Prepared OpenCode version differs from the requested version. Run malm eval setup again.")
