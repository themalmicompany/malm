import asyncio
import contextlib
import json
import os
import subprocess
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

spec = spec_from_file_location('agents', Path(__file__).parent.parent / 'harbor-agents.py')
module = module_from_spec(spec)
spec.loader.exec_module(module)

TOKEN = 'sk-ant-oat01-' + 'a' * 80 + '-plan-token-sentinel'
GRANT = 'plan-grant-sentinel-' + 'g' * 43


def write_token(path, body=TOKEN, mode=0o600):
    path.write_text(body)
    path.chmod(mode)
    return path


class ClaudePlanAgentTest(unittest.TestCase):
    def test_api_key_mode_is_unchanged(self):
        agent = module.DirectClaudeCode(
            logs_dir=Path('/tmp'), model_name='claude-sonnet-5-5',
            direct_credential={'source': 'SELECTED_KEY', 'target': 'ANTHROPIC_API_KEY'},
            extra_env={'ANTHROPIC_API_KEY': 'malm-agent-0-placeholder'},
        )
        self.assertFalse(agent._should_force_oauth())
        self.assertEqual(agent._resolve_auth_env(), {'ANTHROPIC_API_KEY': 'malm-agent-0-placeholder'})

    def test_a_mounted_plan_token_is_read_inside_the_container_only(self):
        agent = module.DirectClaudeCode(
            logs_dir=Path('/tmp'), model_name='claude-sonnet-5-5',
            mounted_oauth_token_path='/run/malm-plan/claude/oauth-token',
            extra_env={'CLAUDE_CODE_OAUTH_TOKEN': 'plan-token-sentinel'},
            plugin={'root': '/opt/malm-plugin'},
        )
        self.assertTrue(agent._should_force_oauth())
        self.assertEqual(agent._resolve_auth_env(), {})
        self.assertEqual(agent.acp_env(), {})

        class KubernetesEnvironment:
            @staticmethod
            def type():
                return 'malm-kubernetes'

        with patch.object(module.ClaudeCode, '_exec', new_callable=AsyncMock) as parent:
            parent.return_value = 'executed'
            result = asyncio.run(agent._exec(
                KubernetesEnvironment(), 'claude -p',
                env={'CLAUDE_CODE_OAUTH_TOKEN': 'plan-token-sentinel', 'KEEP': '1'},
            ))
        self.assertEqual(result, 'executed')
        kwargs = parent.await_args.kwargs
        self.assertNotIn('plan-token-sentinel', kwargs['env'].values())
        self.assertEqual(kwargs['env'], {
            'KEEP': '1',
            'CLAUDE_CODE_PLUGIN_DIRS': '/opt/malm-plugin',
        })
        command = parent.await_args.args[1]
        self.assertTrue(command.startswith(
            'export CLAUDE_CODE_OAUTH_TOKEN="$(cat /run/malm-plan/claude/oauth-token)"; '
        ))
        self.assertNotIn('plan-token-sentinel', command)

    def test_the_harbor_run_shape_exports_the_token_to_the_final_claude_command(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            token_path = write_token(root / 'oauth-token')
            seen = root / 'seen-token'
            stub = root / 'bin'
            stub.mkdir()
            claude = stub / 'claude'
            claude.write_text(
                '#!/bin/sh\nprintf "%s" "$CLAUDE_CODE_OAUTH_TOKEN" > "$MALM_TOKEN_OUT"\n'
            )
            claude.chmod(0o700)
            agent = module.DirectClaudeCode(
                logs_dir=Path('/tmp'), model_name='claude-sonnet-5-5',
                mounted_oauth_token_path=str(token_path),
            )

            class KubernetesEnvironment:
                @staticmethod
                def type():
                    return 'malm-kubernetes'

            # The Harbor 0.22 Claude run shape: several `;`-joined commands that
            # end in a pipe to `claude`. The token must survive to that last
            # command through the exported variable, never the command string.
            inner = (
                'export PATH="$HOME/.local/bin:$PATH"; '
                'harbor_claude_code_instruction_x="${INSTRUCTION}"; '
                'unset INSTRUCTION; '
                'printf "%s" "${harbor_claude_code_instruction_x}" | '
                'claude --verbose --output-format=stream-json --print '
                '2>&1 | tee "$MALM_LOG"'
            )
            with patch.object(module.ClaudeCode, '_exec', new_callable=AsyncMock) as parent:
                parent.return_value = 'executed'
                asyncio.run(agent._exec(
                    KubernetesEnvironment(), inner, env={'INSTRUCTION': 'solve the task'},
                ))
            wrapped = parent.await_args.args[1]
            self.assertNotIn(TOKEN, wrapped)

            subprocess.run(
                ['bash', '-c', wrapped],
                check=True,
                capture_output=True,
                env={
                    'PATH': str(stub) + os.pathsep + os.environ.get('PATH', ''),
                    'HOME': str(root),
                    'INSTRUCTION': 'solve the task',
                    'MALM_TOKEN_OUT': str(seen),
                    'MALM_LOG': str(root / 'claude-code.txt'),
                },
                text=True,
            )
            self.assertEqual(seen.read_text(), TOKEN)


class DirectAgentBindingTest(unittest.TestCase):
    """The Python launcher reads the endpoint from the TS-written assignment."""

    def test_the_ts_written_binding_sets_the_claude_endpoint(self):
        document = json.loads(
            (Path(__file__).with_name('fixtures') / 'semver-pass-assignment.json').read_text()
        )
        binding = document['trials'][0]['model_credential']
        self.assertEqual(
            module.direct_agent_environment(
                'malm_agents:DirectClaudeCode', 'ANTHROPIC_API_KEY', binding['base_url']
            ),
            {'ANTHROPIC_BASE_URL': binding['base_url']},
        )
        self.assertEqual(
            module.direct_agent_environment(
                'malm_agents:PreparedCodex', 'OPENAI_API_KEY', binding['base_url']
            ),
            {'OPENAI_BASE_URL': binding['base_url'].rstrip('/') + '/v1'},
        )
        self.assertEqual(
            module.direct_agent_environment(
                'malm_agents:PreinstalledOpenCode', 'OPENAI_API_KEY', binding['base_url']
            ),
            {},
        )


class PlannedAgent:
    def __init__(self):
        self.import_path = 'malm_agents:DirectClaudeCode'
        self.model_name = 'claude-sonnet-5-5'
        self.env = {}
        self.kwargs = {'mounted_oauth_token_path': '/run/malm-plan/claude/oauth-token'}

    def model_copy(self, deep=False):
        clone = PlannedAgent()
        clone.env = dict(self.env)
        clone.kwargs = dict(self.kwargs)
        return clone


class PlanGatewayBindingTest(unittest.TestCase):
    def test_the_saved_agent_config_has_no_grant_and_pins_every_model_alias(self):
        planned = PlannedAgent()
        agent = module.plan_agent_binding(
            planned,
            {'credential_env': 'TRIAL_MODEL_KEY', 'base_url': 'https://gateway.invalid'},
            {'TRIAL_MODEL_KEY': GRANT},
        )
        self.assertEqual(
            agent.env,
            {
                'ANTHROPIC_BASE_URL': 'https://gateway.invalid',
                'ANTHROPIC_DEFAULT_HAIKU_MODEL': 'claude-sonnet-5-5',
                'ANTHROPIC_DEFAULT_SONNET_MODEL': 'claude-sonnet-5-5',
                'ANTHROPIC_DEFAULT_OPUS_MODEL': 'claude-sonnet-5-5',
                'CLAUDE_CODE_SUBAGENT_MODEL': 'claude-sonnet-5-5',
            },
        )
        self.assertEqual(
            agent.kwargs,
            {
                'mounted_oauth_token_path': '/run/malm-plan/claude/oauth-token',
                'plan_grant_env': 'TRIAL_MODEL_KEY',
            },
        )
        # This is what Harbor serializes into the trial's config.json.
        self.assertNotIn(GRANT, json.dumps({'env': agent.env, 'kwargs': agent.kwargs}))
        self.assertEqual(planned.env, {})
        self.assertEqual(planned.kwargs, PlannedAgent().kwargs)

    def test_a_missing_grant_is_an_actionable_failure(self):
        with self.assertRaisesRegex(RuntimeError, 'gateway grant'):
            module.plan_agent_binding(
                PlannedAgent(),
                {'credential_env': 'TRIAL_MODEL_KEY', 'base_url': 'https://gateway.invalid'},
                {},
            )


class PlanGrantExecTest(unittest.TestCase):
    def test_the_custom_header_is_built_at_exec_time_only(self):
        overlays = []

        class KubernetesEnvironment:
            @staticmethod
            def type():
                return 'malm-kubernetes'

            @classmethod
            @contextlib.contextmanager
            def scoped_exec_env(cls, env):
                overlays.append(env)
                yield

        with patch.dict(module.os.environ, {'TRIAL_MODEL_KEY': GRANT}):
            agent = module.DirectClaudeCode(
                logs_dir=Path('/tmp'), model_name='claude-sonnet-5-5',
                mounted_oauth_token_path='/run/malm-plan/claude/oauth-token',
                plan_grant_env='TRIAL_MODEL_KEY',
            )
            with patch.object(module.ClaudeCode, '_exec', new_callable=AsyncMock) as parent:
                parent.return_value = 'executed'
                result = asyncio.run(
                    agent._exec(KubernetesEnvironment(), 'claude -p', env={'KEEP': '1'})
                )
        self.assertEqual(result, 'executed')
        self.assertEqual(
            parent.await_args.kwargs['env'],
            {'KEEP': '1', 'ANTHROPIC_CUSTOM_HEADERS': 'x-malm-model-grant: ' + GRANT},
        )
        self.assertEqual(
            overlays, [{'ANTHROPIC_CUSTOM_HEADERS': 'x-malm-model-grant: ' + GRANT}]
        )
        self.assertNotIn(GRANT, parent.await_args.args[1])

    def test_a_missing_grant_fails_before_any_command(self):
        class KubernetesEnvironment:
            @staticmethod
            def type():
                return 'malm-kubernetes'

        agent = module.DirectClaudeCode(
            logs_dir=Path('/tmp'), model_name='claude-sonnet-5-5',
            mounted_oauth_token_path='/run/malm-plan/claude/oauth-token',
            plan_grant_env='TRIAL_MODEL_KEY_MISSING',
        )
        with patch.object(module.ClaudeCode, '_exec', new_callable=AsyncMock) as parent:
            with self.assertRaisesRegex(RuntimeError, 'gateway grant'):
                asyncio.run(agent._exec(KubernetesEnvironment(), 'claude -p'))
        parent.assert_not_awaited()


if __name__ == '__main__':
    unittest.main()
