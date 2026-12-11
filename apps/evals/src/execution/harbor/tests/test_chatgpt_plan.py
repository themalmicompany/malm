import asyncio
import contextlib
import json
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

spec = spec_from_file_location('agents', Path(__file__).parent.parent / 'harbor-agents.py')
module = module_from_spec(spec)
spec.loader.exec_module(module)
assignment_spec = spec_from_file_location(
    'assignment', Path(__file__).parent.parent / 'harbor-assignment.py'
)
assignment = module_from_spec(assignment_spec)
assignment_spec.loader.exec_module(assignment)

GRANT = 'plan-grant-sentinel-' + 'g' * 43
AUTH_PATH = '/run/malm-plan/codex/auth.json'
BINDING = {'credential_env': 'TRIAL_MODEL_KEY', 'base_url': 'https://gateway.invalid/'}


class PlannedCodex:
    def __init__(self):
        self.import_path = 'malm_agents:PreparedCodex'
        self.env = {}
        self.kwargs = {'mounted_auth_json_path': AUTH_PATH}

    def model_copy(self, deep=False):
        clone = PlannedCodex()
        clone.env = dict(self.env)
        clone.kwargs = dict(self.kwargs)
        return clone


class CodexPlanBindingTest(unittest.TestCase):
    def test_the_saved_agent_config_names_the_gateway_and_never_the_grant(self):
        planned = PlannedCodex()
        agent = module.codex_plan_agent_binding(planned, BINDING, {'TRIAL_MODEL_KEY': GRANT})
        self.assertEqual(agent.env, {'OPENAI_BASE_URL': 'https://gateway.invalid/v1'})
        self.assertEqual(
            agent.kwargs, {'mounted_auth_json_path': AUTH_PATH, 'plan_grant_env': 'TRIAL_MODEL_KEY'}
        )
        self.assertNotIn(GRANT, json.dumps({'env': agent.env, 'kwargs': agent.kwargs}))
        self.assertEqual((planned.env, planned.kwargs), ({}, PlannedCodex().kwargs))

    def test_a_missing_grant_is_an_actionable_failure(self):
        with self.assertRaisesRegex(RuntimeError, 'ChatGPT plan gateway grant'):
            module.codex_plan_agent_binding(PlannedCodex(), BINDING, {})


class CodexPlanExecTest(unittest.TestCase):
    def agent(self, grant_env='TRIAL_MODEL_KEY'):
        return module.PreparedCodex(
            logs_dir=Path('/tmp'), model_name='gpt-5.5',
            mounted_auth_json_path=AUTH_PATH, plan_grant_env=grant_env,
        )

    def test_every_command_links_the_mounted_login_and_carries_the_grant_in_env_only(self):
        overlays = []

        class Environment:
            @staticmethod
            @contextlib.contextmanager
            def scoped_exec_env(env):
                overlays.append(env)
                yield

        with patch.dict(module.os.environ, {'TRIAL_MODEL_KEY': GRANT}):
            with patch.object(module.Codex, '_exec', new_callable=AsyncMock) as parent:
                parent.return_value = 'executed'
                result = asyncio.run(self.agent()._exec(Environment(), 'codex exec', env={'KEEP': '1'}))
        self.assertEqual(result, 'executed')
        self.assertEqual(
            parent.await_args.args[1],
            'if [ -d "$CODEX_HOME" ]; then ln -sf /run/malm-plan/codex/auth.json '
            '"$CODEX_HOME/auth.json"; fi; codex exec',
        )
        self.assertEqual(parent.await_args.kwargs['env'], {'KEEP': '1', 'MALM_MODEL_GRANT': GRANT})
        self.assertEqual(overlays, [{'MALM_MODEL_GRANT': GRANT}])
        self.assertNotIn(GRANT, parent.await_args.args[1])

    def test_a_missing_grant_fails_before_any_command(self):
        with patch.object(module.Codex, '_exec', new_callable=AsyncMock) as parent:
            with self.assertRaisesRegex(RuntimeError, 'ChatGPT plan gateway grant'):
                asyncio.run(self.agent('TRIAL_MODEL_KEY_MISSING')._exec(object(), 'codex exec'))
        parent.assert_not_awaited()

    def test_the_provider_uses_the_chatgpt_login_and_sends_the_grant_header(self):
        config = self.agent()._build_effective_config('https://gateway.invalid/v1')
        self.assertEqual(config['model_provider'], 'malm')
        self.assertEqual(
            config['model_providers']['malm'],
            {
                'name': 'Malm model gateway', 'base_url': 'https://gateway.invalid/v1',
                'wire_api': 'responses', 'supports_websockets': False,
                'request_max_retries': 0, 'stream_max_retries': 0,
                'requires_openai_auth': True,
                'env_http_headers': {'x-malm-model-grant': 'MALM_MODEL_GRANT'},
            },
        )
        self.assertNotIn('openai_base_url', config)


class PlanSecretNarrowingTest(unittest.TestCase):
    def environment(self, plans):
        plan_auth = {'execution_id': 'e', 'org_id': 'o', **({'plans': plans} if plans else {})}
        environment = SimpleNamespace(kwargs={'malm_kubernetes': {'namespace': 'ns', 'plan_auth': plan_auth}})
        environment.model_copy = lambda deep=False: SimpleNamespace(
            kwargs=json.loads(json.dumps(environment.kwargs))
        )
        return environment

    def test_each_pod_keeps_only_its_own_plan(self):
        both = ['claude-plan', 'chatgpt-plan']
        cases = (
            (both, 'chatgpt-plan', ['chatgpt-plan']),
            (both, 'claude-plan', ['claude-plan']),
            (None, 'claude-plan', ['claude-plan']),
            (['claude-plan'], 'chatgpt-plan', None),
            (None, 'chatgpt-plan', None),
            (both, None, None),
        )
        for plans, keep, expected in cases:
            with self.subTest(plans=plans, keep=keep):
                source = self.environment(plans)
                runtime = assignment.without_plan_secret(source, keep).kwargs['malm_kubernetes']
                self.assertEqual(
                    runtime.get('plan_auth'),
                    {'execution_id': 'e', 'org_id': 'o', 'plans': expected} if expected else None,
                )
                # The shared environment is never changed in place.
                self.assertEqual(source.kwargs, self.environment(plans).kwargs)


if __name__ == '__main__':
    unittest.main()
