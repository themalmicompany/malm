import unittest
from unittest.mock import AsyncMock, patch
from pathlib import Path
from importlib.util import spec_from_file_location, module_from_spec
from harbor.agents.installed.base import BaseInstalledAgent
from harbor.environments.base import BaseEnvironment
from contextvars import ContextVar


class ExecutionEnvironment:
    scoped_exec_env = BaseEnvironment.scoped_exec_env
    _merge_env = BaseEnvironment._merge_env

    def __init__(self):
        self._persistent_env = {}
        self._exec_env_overlays = ContextVar('test_exec_env', default=())

spec = spec_from_file_location('agents', Path(__file__).parent.parent / 'harbor-agents.py')
module = module_from_spec(spec)
spec.loader.exec_module(module)


class DirectCredentialsTest(unittest.IsolatedAsyncioTestCase):
    async def test_only_selected_key_reaches_execution_and_host_proxy_is_ignored(self):
        for cls, target, model in [
            (module.DirectClaudeCode, 'ANTHROPIC_API_KEY', 'claude-haiku-4-5-20251001'),
            (module.PreparedCodex, 'OPENAI_API_KEY', 'gpt-6-luna'),
            (module.PreinstalledOpenCode, 'DEEPSEEK_API_KEY', 'deepseek/deepseek-v4-pro'),
        ]:
            with self.subTest(agent=cls.__name__), patch.dict(module.os.environ, {
                'SELECTED_KEY': 'test-selected-secret', 'OTHER_KEY': 'test-other-secret',
                'ANTHROPIC_BASE_URL': 'https://wrong.invalid', 'OPENAI_BASE_URL': 'https://wrong.invalid',
                'CLAUDE_CODE_OAUTH_TOKEN': 'ambient-login', 'CODEX_AUTH_JSON_PATH': '/must-not-be-read', 'CODEX_FORCE_AUTH_JSON': 'true',
            }):
                agent = cls(logs_dir=Path('/tmp'), model_name=model,
                    extra_env={target: 'placeholder'}, direct_credential={'source': 'SELECTED_KEY', 'target': target})
                self.assertIsNone(agent.model_connection.configured_base_url)
                environment = ExecutionEnvironment()
                async def execute_command(environment, command, **kwargs):
                    self.assertEqual(environment._merge_env(kwargs['env']), {target: 'test-selected-secret', 'OTHER': 'value'})
                with environment.scoped_exec_env(agent.extra_env), patch.object(BaseInstalledAgent, '_exec', side_effect=execute_command):
                    await agent._exec(environment, 'agent command', env={target: 'placeholder', 'OTHER': 'value'})
                    self.assertEqual(environment._merge_env(None), {target: 'placeholder'})
                self.assertEqual(agent.extra_env, {target: 'placeholder'})

    async def test_missing_credential_fails_before_execution(self):
        agent = module.DirectClaudeCode(logs_dir=Path('/tmp'), model_name='claude-haiku-4-5-20251001',
            direct_credential={'source': 'MISSING_TEST_KEY', 'target': 'ANTHROPIC_API_KEY'})
        with patch.dict(module.os.environ, {}, clear=True), patch.object(BaseInstalledAgent, '_exec', new_callable=AsyncMock) as execute:
            with self.assertRaisesRegex(RuntimeError, 'credential is unavailable'):
                await agent._exec(None, 'agent command')
            execute.assert_not_called()

    async def test_opencode_keeps_native_vcs_detection_and_selected_credentials(self):
        agent = module.PreinstalledOpenCode(logs_dir=Path('/tmp'), model_name='deepseek/deepseek-v4-pro',
            direct_credential={'source': 'SELECTED_KEY', 'target': 'DEEPSEEK_API_KEY'})
        environment = ExecutionEnvironment()
        env = {'OPENCODE_FAKE_VCS': 'git', 'XDG_DATA_HOME': '/logs/agent/opencode/xdg-data'}
        with patch.dict(module.os.environ, {'SELECTED_KEY': 'test-selected-secret'}), patch.object(BaseInstalledAgent, '_exec', new_callable=AsyncMock) as execute:
            await agent.exec_as_agent(environment, 'opencode run', env=env, cwd='/workspace')
            execute.assert_awaited_once_with(environment, 'opencode run', user=None,
                env={'XDG_DATA_HOME': '/logs/agent/opencode/xdg-data', 'DEEPSEEK_API_KEY': 'test-selected-secret'},
                cwd='/workspace', timeout_sec=None)
        self.assertEqual(env, {'OPENCODE_FAKE_VCS': 'git', 'XDG_DATA_HOME': '/logs/agent/opencode/xdg-data'})


class ApiOnlyTest(unittest.IsolatedAsyncioTestCase):
    def test_ambient_login_is_never_selected(self):
        with patch.dict(module.os.environ, {'CLAUDE_CODE_OAUTH_TOKEN': 'ambient-token', 'CODEX_HOME': '/host-login', 'CODEX_AUTH_JSON_PATH': '/must-not-be-read', 'CODEX_FORCE_AUTH_JSON': 'true'}):
            claude = module.DirectClaudeCode(logs_dir=Path('/tmp'), model_name='fixture',
                direct_credential={'source': 'SELECTED_KEY', 'target': 'ANTHROPIC_API_KEY'})
            codex = module.PreparedCodex(logs_dir=Path('/tmp'), model_name='fixture',
                direct_credential={'source': 'SELECTED_KEY', 'target': 'OPENAI_API_KEY'})
            self.assertFalse(claude._should_force_oauth())
            self.assertIsNone(codex._resolve_auth_json_path())

    async def test_config_upload_uses_native_api_path(self):
        agent = module.PreparedCodex(logs_dir=Path('/tmp'), model_name='fixture',
            direct_credential={'source': 'SELECTED_KEY', 'target': 'OPENAI_API_KEY'})
        with patch.object(module.Codex, '_upload_effective_config', new_callable=AsyncMock) as upload:
            await agent._upload_effective_config(None, {'model': 'fixture'}, '/tmp/config.toml')
            upload.assert_awaited_once_with(None, {'model': 'fixture'}, '/tmp/config.toml')


if __name__ == '__main__':
    unittest.main()
