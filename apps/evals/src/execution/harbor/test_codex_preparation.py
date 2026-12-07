import json
import shlex
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from importlib.util import spec_from_file_location, module_from_spec
from harbor.models.task.config import MCPServerConfig

spec = spec_from_file_location('agents', Path(__file__).with_name('harbor-agents.py'))
module = module_from_spec(spec)
spec.loader.exec_module(module)


class CodexKubernetesSetupTest(unittest.IsolatedAsyncioTestCase):
    async def test_preinstalled_codex_starts_with_the_trial_user(self):
        class TrialEnvironment:
            def type(self):
                return 'malm-kubernetes'

            async def exec(self, command, user=None):
                if user is not None:
                    raise ValueError('Trial commands cannot switch users.')
                if 'codex --version' not in command:
                    raise AssertionError(command)
                return SimpleNamespace(return_code=0, stdout='codex-cli 0.164.0')

        with TemporaryDirectory() as directory:
            logs = Path(directory)
            agent = module.PreparedCodex(logs_dir=logs, model_name='gpt-6-luna', version='0.164.0')
            await agent.setup(TrialEnvironment())
            self.assertTrue((logs / 'setup').is_dir())

    async def test_mcp_readiness_is_bounded_and_checked(self):
        class ReadinessEnvironment:
            async def upload_file(self, source, target):
                return None

        environment = ReadinessEnvironment()
        agent = module.PreparedCodex(
            logs_dir=Path('/tmp'), model_name='gpt-6-luna',
            mcp_servers=[MCPServerConfig(name='unleash', transport='stdio', command='unleash-mcp', args=['--log-level', 'error'])],
        )
        with patch.object(module.Codex, '_upload_effective_config', new_callable=AsyncMock), \
             patch.object(agent, 'exec_as_agent', new_callable=AsyncMock) as execute:
            execute.return_value = SimpleNamespace(return_code=137)
            with self.assertRaisesRegex(
                RuntimeError,
                r'Codex MCP tool discovery failed before the task \(Harbor exit 137\)',
            ):
                await agent._upload_effective_config(environment, {}, '/tmp/config.toml')
            execute.assert_awaited_once_with(
                environment, command='node /tmp/malm-codex-mcp-readiness.mjs',
                env={'CODEX_HOME': str(agent._REMOTE_CODEX_HOME)}, timeout_sec=90,
            )


class CodexPreparationTest(unittest.TestCase):
    def test_stdio_forwards_only_selected_names_and_requires_connection(self):
        agent = module.PreparedCodex(
            direct_credential={'source': 'OPENAI_API_KEY', 'target': 'OPENAI_API_KEY'}, logs_dir=Path('/tmp'), model_name='gpt-5.3-codex',
            mcp_env_vars=['UNLEASH_BASE_URL', 'UNLEASH_PAT'],
            mcp_servers=[MCPServerConfig(name='unleash', transport='stdio', command='unleash-mcp', args=['--log-level', 'error'])],
        )
        self.assertEqual(agent._build_effective_config(), {
            'mcp_servers': {'unleash': {
                'command': 'unleash-mcp', 'args': ['--log-level', 'error'],
                'env_vars': ['UNLEASH_BASE_URL', 'UNLEASH_PAT'], 'required': True,
            }},
        })

    def test_http_requires_connection_without_forwarding_container_env(self):
        agent = module.PreparedCodex(
            direct_credential={'source': 'OPENAI_API_KEY', 'target': 'OPENAI_API_KEY'}, logs_dir=Path('/tmp'), model_name='gpt-5.3-codex', mcp_env_vars=['CANDIDATE_TOKEN'],
            mcp_servers=[MCPServerConfig(name='remote', transport='streamable-http', url='http://mcp-forwarder:8788/mcp')],
        )
        self.assertEqual(agent._build_effective_config(), {
            'mcp_servers': {'remote': {'url': 'http://mcp-forwarder:8788/mcp', 'required': True}},
        })

    def test_cli_does_not_add_mcp_configuration(self):
        agent = module.PreparedCodex(direct_credential={'source': 'OPENAI_API_KEY', 'target': 'OPENAI_API_KEY'}, logs_dir=Path('/tmp'), model_name='gpt-5.3-codex')
        self.assertEqual(agent._build_effective_config(), {})

    def test_forwarded_codex_pins_native_http_provider_and_disables_server_tools(self):
        agent = module.PreparedCodex(direct_credential={'source': 'NONCE', 'target': 'OPENAI_API_KEY'}, logs_dir=Path('/tmp'), model_name='gpt-5.4')
        self.assertEqual(agent._build_effective_config('http://172.17.0.1:43123/v1'), {
            'model_provider': 'malm', 'web_search': 'disabled',
            'model_providers': {'malm': {
                'name': 'Malm model gateway', 'base_url': 'http://172.17.0.1:43123/v1',
                'env_key': 'OPENAI_API_KEY', 'wire_api': 'responses',
                'supports_websockets': False, 'request_max_retries': 0, 'stream_max_retries': 0,
            }},
        })


SECRET = 'lin_api_SECRET_VALUE'
REMOTE = [MCPServerConfig(name='linear', transport='streamable-http', url='https://mcp.linear.app/mcp')]
BEARER = {'header': 'Authorization', 'key_env': 'LINEAR_KEY', 'prefix': 'Bearer '}


class DirectMcpHeaderAuthTest(unittest.TestCase):
    def test_codex_reads_the_bearer_token_from_the_environment(self):
        agent = module.PreparedCodex(logs_dir=Path('/tmp'), model_name='gpt-5.3-codex', mcp_servers=REMOTE, mcp_http_auth=BEARER)
        self.assertEqual(agent._build_effective_config(), {
            'mcp_servers': {'linear': {
                'url': 'https://mcp.linear.app/mcp', 'required': True, 'bearer_token_env_var': 'LINEAR_KEY',
            }},
        })

    def test_codex_sends_an_unprefixed_header_from_the_environment(self):
        auth = {'header': 'X-Api-Key', 'key_env': 'LINEAR_KEY', 'prefix': ''}
        agent = module.PreparedCodex(logs_dir=Path('/tmp'), model_name='gpt-5.3-codex', mcp_servers=REMOTE, mcp_http_auth=auth)
        self.assertEqual(agent._build_effective_config()['mcp_servers']['linear']['env_http_headers'], {'X-Api-Key': 'LINEAR_KEY'})

    def test_codex_refuses_a_prefix_it_cannot_apply(self):
        auth = {'header': 'X-Api-Key', 'key_env': 'LINEAR_KEY', 'prefix': 'Token '}
        agent = module.PreparedCodex(logs_dir=Path('/tmp'), model_name='gpt-5.3-codex', mcp_servers=REMOTE, mcp_http_auth=auth)
        with self.assertRaisesRegex(ValueError, 'MCP_HEADER_AUTH_UNSUPPORTED'):
            agent._build_effective_config()

    def test_claude_config_expands_the_variable_and_never_holds_the_value(self):
        agent = module.DirectClaudeCode(logs_dir=Path('/tmp'), model_name='claude-sonnet-4-5', mcp_servers=REMOTE, mcp_http_auth=BEARER)
        command = agent._build_register_mcp_servers_command()
        written = json.loads(shlex.split(command.removesuffix(' > $CLAUDE_CONFIG_DIR/.claude.json'))[1])
        self.assertEqual(written, {'mcpServers': {'linear': {
            'type': 'http', 'url': 'https://mcp.linear.app/mcp',
            'headers': {'Authorization': 'Bearer ${LINEAR_KEY}'},
        }}})

    def test_opencode_config_expands_the_variable_and_never_holds_the_value(self):
        agent = module.PreinstalledOpenCode(logs_dir=Path('/tmp'), model_name='anthropic/claude-sonnet-4-5', mcp_servers=REMOTE, mcp_http_auth=BEARER)
        written = json.loads(shlex.split(agent._build_register_config_command().split(' && echo ', 1)[1].rsplit(' > ', 1)[0])[0])
        self.assertEqual(written['mcp']['linear'], {
            'type': 'remote', 'url': 'https://mcp.linear.app/mcp',
            'headers': {'Authorization': 'Bearer {env:LINEAR_KEY}'},
        })

    def test_no_agent_config_holds_the_value(self):
        agents = [
            module.PreparedCodex(logs_dir=Path('/tmp'), model_name='m', mcp_servers=REMOTE, mcp_http_auth=BEARER),
            module.DirectClaudeCode(logs_dir=Path('/tmp'), model_name='m', mcp_servers=REMOTE, mcp_http_auth=BEARER),
            module.PreinstalledOpenCode(logs_dir=Path('/tmp'), model_name='a/m', mcp_servers=REMOTE, mcp_http_auth=BEARER),
        ]
        with patch.dict('os.environ', {'LINEAR_KEY': SECRET}):
            rendered = [str(agents[0]._build_effective_config()), agents[1]._build_register_mcp_servers_command(), agents[2]._build_register_config_command()]
        self.assertFalse([text for text in rendered if SECRET in text])

    def test_a_prefix_cannot_smuggle_another_variable(self):
        auth = {'header': 'Authorization', 'key_env': 'LINEAR_KEY', 'prefix': '${OTHER}'}
        agent = module.DirectClaudeCode(logs_dir=Path('/tmp'), model_name='m', mcp_servers=REMOTE, mcp_http_auth=auth)
        with self.assertRaises(ValueError):
            agent._build_register_mcp_servers_command()

    def test_without_auth_the_servers_are_unchanged(self):
        agent = module.DirectClaudeCode(logs_dir=Path('/tmp'), model_name='m', mcp_servers=REMOTE)
        self.assertNotIn('headers', agent._build_register_mcp_servers_command())


if __name__ == '__main__':
    unittest.main()
