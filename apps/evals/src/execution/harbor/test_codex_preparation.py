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


if __name__ == '__main__':
    unittest.main()
