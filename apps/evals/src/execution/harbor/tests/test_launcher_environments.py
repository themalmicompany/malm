"""The launcher accepts Harbor's stock environments by name and keeps the model key out."""

import signal
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

from harbor.models.job.config import JobConfig
from harbor.models.trial.config import AgentConfig

spec = spec_from_file_location(
    'harbor_launcher',
    Path(__file__).parent.parent / 'harbor-launcher.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)


def job_config(environment, agents=None):
    return JobConfig.model_validate(
        {
            'job_name': 'malm-evaluation',
            'jobs_dir': '/tmp/malm-job',
            'n_attempts': 1,
            'n_concurrent_trials': 1,
            'quiet': True,
            'retry': {'max_retries': 0},
            'environment': environment,
            'verifier': {'disable': True},
            'agents': agents
            or [
                {
                    'import_path': 'malm_agents:DirectClaudeCode',
                    'model_name': 'claude-haiku-4-5-20251001',
                    'resume_trajectory': False,
                    'env': {},
                    'kwargs': {'direct_credential': {'source': 'ANTHROPIC_API_KEY', 'target': 'ANTHROPIC_API_KEY'}},
                }
            ],
            'tasks': [{'path': '/tmp/malm-job/task'}],
        }
    )


class EnvironmentSelectionTest(unittest.TestCase):
    def test_a_stock_e2b_environment_runs_malms_subclass_with_its_settings(self):
        config = job_config(
            {
                'type': 'e2b',
                'delete': True,
                'kwargs': {
                    'malm_provider': {
                        'sandbox_timeout_sec': 900,
                        'model_secret': {'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
                    }
                },
            }
        )
        self.assertEqual(
            module.configure_environment(config),
            ('provider', 'malm_e2b', 'harbor-e2b-environment.py'),
        )
        self.assertEqual(config.environment.import_path, 'malm_e2b:MalmE2BEnvironment')
        self.assertIsNone(config.environment.type)
        self.assertEqual(
            config.environment.kwargs['malm_provider']['model_secret']['host'],
            'api.anthropic.com',
        )

    def test_malms_kubernetes_environment_stays_the_same(self):
        config = job_config(
            {
                'import_path': 'malm_kubernetes:KubernetesEnvironment',
                'delete': True,
                'kwargs': {'malm_kubernetes': {'namespace': 'malm-trial'}},
            }
        )
        self.assertEqual(
            module.configure_environment(config),
            ('kubernetes', 'malm_kubernetes', 'harbor-kubernetes-environment.py'),
        )
        self.assertEqual(config.environment.import_path, 'malm_kubernetes:KubernetesEnvironment')

    def test_an_unsupported_environment_name_is_rejected(self):
        config = job_config({'type': 'modal', 'delete': True})
        with self.assertRaisesRegex(RuntimeError, 'modal sandbox environment is not supported'):
            module.configure_environment(config)


class ProviderCredentialTest(unittest.TestCase):
    def test_a_provider_run_without_a_proxy_rule_is_refused(self):
        settings = {
            'sandbox_timeout_sec': 3600,
            'labels': {},
            'model_secret': {'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
        }
        module.require_provider_model_rule(settings)
        with self.assertRaisesRegex(RuntimeError, 'model secret rule'):
            module.require_provider_model_rule({**settings, 'model_secret': None})

    def test_a_provider_agent_gets_the_placeholder_not_the_controller_key(self):
        agent = AgentConfig(
            import_path='malm_agents:DirectClaudeCode',
            model_name='claude-haiku-4-5-20251001',
            kwargs={
                'direct_credential': {'source': 'ANTHROPIC_API_KEY', 'target': 'ANTHROPIC_API_KEY'},
                'opencode_config': {'provider': {'deepseek': {'options': {'baseURL': 'https://gateway.invalid/v1'}}}},
            },
        )
        bound = module.provider_agent_binding(agent)
        self.assertEqual(
            bound.kwargs['direct_credential'],
            {'source': module.SANDBOX_PROXY_KEY_ENV, 'target': 'ANTHROPIC_API_KEY'},
        )
        self.assertEqual(
            agent.kwargs['direct_credential'],
            {'source': 'ANTHROPIC_API_KEY', 'target': 'ANTHROPIC_API_KEY'},
        )
        self.assertEqual(bound.env, {})
        self.assertEqual(agent.env, {})

    def test_a_malformed_binding_is_refused(self):
        agent = AgentConfig(
            import_path='malm_agents:DirectClaudeCode',
            model_name='claude-haiku-4-5-20251001',
            kwargs={'direct_credential': 'not-a-binding'},
        )
        with self.assertRaisesRegex(RuntimeError, 'supported API-key agent'):
            module.provider_agent_binding(agent)

    def test_a_plan_agent_and_an_unsupported_agent_are_rejected_on_a_provider(self):
        plan = AgentConfig(
            import_path='malm_agents:DirectClaudeCode',
            model_name='claude-haiku-4-5-20251001',
            kwargs={'mounted_oauth_token_path': '/run/malm-plan/claude/oauth-token'},
        )
        with self.assertRaisesRegex(RuntimeError, 'Claude plan run needs'):
            module.provider_agent_binding(plan)
        unsupported = AgentConfig(import_path='harbor.agents.installed.claude_code:ClaudeCode', model_name='m')
        with self.assertRaisesRegex(RuntimeError, 'supported API-key agent'):
            module.provider_agent_binding(unsupported)


class StopTest(unittest.TestCase):
    def test_sigterm_interrupts_the_job_so_harbor_stops_the_sandbox(self):
        previous = signal.getsignal(signal.SIGTERM)
        try:
            module.install_sigterm_handler()
            handler = signal.getsignal(signal.SIGTERM)
            with self.assertRaises(KeyboardInterrupt):
                handler(signal.SIGTERM, None)
        finally:
            signal.signal(signal.SIGTERM, previous)
