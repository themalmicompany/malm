"""Malm's agents verify a prepared image instead of installing into a stock sandbox."""

import tempfile
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from harbor.agents.installed.base import BaseInstalledAgent

spec = spec_from_file_location('agents', Path(__file__).parent.parent / 'harbor-agents.py')
module = module_from_spec(spec)
spec.loader.exec_module(module)


def prepared_environment():
    return SimpleNamespace(prepared_agent_image=True)


def stock_environment():
    return SimpleNamespace()


class PreparedImageTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_prepared_image_is_verified_instead_of_installed(self):
        with tempfile.TemporaryDirectory() as directory:
            logs = Path(directory)
            for cls, model, check in [
                (module.DirectClaudeCode, 'claude-haiku-4-5-20251001', '_installed_claude_satisfies_version'),
                (module.PreparedCodex, 'gpt-6-luna', '_installed_codex_satisfies_version'),
            ]:
                with self.subTest(agent=cls.__name__):
                    agent = cls(logs_dir=logs, model_name=model)
                    with (
                        patch.object(BaseInstalledAgent, 'setup', new_callable=AsyncMock) as install,
                        patch.object(cls, check, new_callable=AsyncMock, return_value=True) as verify,
                    ):
                        await agent.setup(prepared_environment())
                    install.assert_not_called()
                    verify.assert_awaited_once()
            opencode = module.PreinstalledOpenCode(logs_dir=logs, model_name='deepseek/deepseek-flash')
            with (
                patch.object(BaseInstalledAgent, 'setup', new_callable=AsyncMock) as install,
                patch.object(module.PreinstalledOpenCode, 'install', new_callable=AsyncMock) as verify,
            ):
                await opencode.setup(prepared_environment())
            install.assert_not_called()
            verify.assert_awaited_once()

    async def test_a_stock_sandbox_still_uses_harbors_install(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = module.DirectClaudeCode(
                logs_dir=Path(directory), model_name='claude-haiku-4-5-20251001'
            )
            with (
                patch.object(BaseInstalledAgent, 'setup', new_callable=AsyncMock) as install,
                patch.object(
                    module.DirectClaudeCode,
                    '_installed_claude_satisfies_version',
                    new_callable=AsyncMock,
                ) as verify,
            ):
                await agent.setup(stock_environment())
            install.assert_awaited_once()
            verify.assert_not_called()

    async def test_a_prepared_image_with_another_version_fails_before_the_trial(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = module.DirectClaudeCode(
                logs_dir=Path(directory), model_name='claude-haiku-4-5-20251001'
            )
            with patch.object(
                module.DirectClaudeCode,
                '_installed_claude_satisfies_version',
                new_callable=AsyncMock,
                return_value=False,
            ):
                with self.assertRaisesRegex(RuntimeError, 'Run malm eval setup again'):
                    await agent.setup(prepared_environment())


class AgentFileTest(unittest.IsolatedAsyncioTestCase):
    async def test_an_unprivileged_sandbox_uploads_its_agent_config_privately(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = module.DirectClaudeCode(
                logs_dir=Path(directory), model_name='claude-haiku-4-5-20251001'
            )
            modes = []
            environment = SimpleNamespace(
                default_user='1000',
                upload_file=AsyncMock(),
                exec=AsyncMock(return_value=SimpleNamespace(return_code=0)),
            )

            async def record(source, remote_path):
                modes.append((remote_path, source.stat().st_mode & 0o777))

            environment.upload_file.side_effect = record
            with patch.object(BaseInstalledAgent, '_upload_config_text', new_callable=AsyncMock) as stock:
                await agent._upload_config_text(
                    environment,
                    content='{"env": {}}',
                    remote_path='/logs/agent/settings.json',
                    filename='settings.json',
                )
            stock.assert_not_called()
            self.assertEqual(modes, [('/logs/agent/settings.json', 0o600)])
            environment.exec.assert_awaited_once()
            self.assertEqual(environment.exec.await_args.kwargs, {'user': '1000'})

    async def test_a_root_sandbox_keeps_harbors_config_upload(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = module.DirectClaudeCode(
                logs_dir=Path(directory), model_name='claude-haiku-4-5-20251001'
            )
            for default_user in ('root', None):
                with self.subTest(default_user=default_user):
                    environment = SimpleNamespace(default_user=default_user)
                    with patch.object(
                        BaseInstalledAgent, '_upload_config_text', new_callable=AsyncMock
                    ) as stock:
                        await agent._upload_config_text(
                            environment,
                            content='{}',
                            remote_path='/logs/agent/settings.json',
                            filename='settings.json',
                        )
                    stock.assert_awaited_once()


class MountedTokenTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_mounted_token_is_read_inside_any_sandbox_that_has_it(self):
        agent = module.DirectClaudeCode(
            logs_dir=Path('/tmp'),
            model_name='claude-haiku-4-5-20251001',
            mounted_oauth_token_path='/run/malm-plan/claude/oauth-token',
        )
        with patch.object(BaseInstalledAgent, '_exec', new_callable=AsyncMock) as execute:
            await agent._exec(
                SimpleNamespace(),
                'claude --print',
                env={'CLAUDE_CODE_OAUTH_TOKEN': 'must-not-travel'},
            )
        command = execute.await_args.args[1]
        self.assertTrue(
            command.startswith('export CLAUDE_CODE_OAUTH_TOKEN="$(cat /run/malm-plan/claude/oauth-token)"; ')
        )
        self.assertNotIn('must-not-travel', command)
        self.assertEqual(execute.await_args.kwargs.get('env'), {})
