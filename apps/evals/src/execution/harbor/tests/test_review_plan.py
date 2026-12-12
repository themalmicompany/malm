import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

spec = spec_from_file_location(
    'review_execute', Path(__file__).parents[2] / 'review/kubernetes/execute.py'
)
execute = module_from_spec(spec)
spec.loader.exec_module(execute)
environment = execute.load_adapter('harbor-kubernetes-environment.py', 'malm_kubernetes')

NONCE = 'n' * 43
MODEL = 'claude-sonnet-5-5'
KEY_ENV = {
    'ANTHROPIC_API_KEY': NONCE,
    'MALM_MODEL_BASE_URL': 'https://gateway.example',
    'ANTHROPIC_BASE_URL': 'https://gateway.example',
}
PLAN_ENV = {name: value for name, value in KEY_ENV.items() if name != 'ANTHROPIC_API_KEY'}
PLAN_AUTH = {'execution_id': '1' * 8 + '-1111-1111-1111-' + '1' * 12, 'org_id': '2' * 8 + '-2222-2222-2222-' + '2' * 12, 'plans': ['claude-plan']}
CODEX_PLAN_AUTH = {**PLAN_AUTH, 'plans': ['chatgpt-plan']}


def request(model_environment, agent='claude-code', **extra):
    return {
        'kubernetes': extra.pop('kubernetes', {}),
        'request': {'model': MODEL, 'agent': agent},
        'model_environment': model_environment,
        **extra,
    }


class ReviewInvocationTest(unittest.TestCase):
    def test_key_reviewer_is_unchanged(self):
        self.assertEqual(
            execute.review_invocation(request(KEY_ENV), environment),
            'env ANTHROPIC_API_KEY=' + NONCE + ' MALM_MODEL_BASE_URL=https://gateway.example'
            ' ANTHROPIC_BASE_URL=https://gateway.example python /opt/malm/review-adapter.py'
            ' > /review/result.pending && mv /review/result.pending /review/result.json && cat /review/result.json\n',
        )

    def test_plan_reviewer_reads_the_token_in_the_pod_and_sends_no_key(self):
        line = execute.review_invocation(
            request(PLAN_ENV, kubernetes={'plan_auth': PLAN_AUTH}, plan_grant=NONCE), environment
        )
        self.assertTrue(
            line.startswith('export CLAUDE_CODE_OAUTH_TOKEN="$(cat /run/malm-plan/claude/oauth-token)"; env ')
        )
        self.assertNotIn('ANTHROPIC_API_KEY', line)
        self.assertNotIn('CLAUDE_CODE_OAUTH_TOKEN=', line.replace('export CLAUDE_CODE_OAUTH_TOKEN="$', ''))
        self.assertIn("'ANTHROPIC_CUSTOM_HEADERS=x-malm-model-grant: " + NONCE + "'", line)
        # The nonce appears once, as the header value.
        self.assertEqual(line.count(NONCE), 1)
        for alias in ('ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'):
            self.assertIn(alias + '=' + MODEL, line)

    def test_plan_reviewer_with_a_provider_key_is_refused(self):
        with self.assertRaises(AssertionError):
            execute.review_invocation(
                request(KEY_ENV, kubernetes={'plan_auth': PLAN_AUTH}, plan_grant=NONCE), environment
            )

    def test_chatgpt_plan_reviewer_links_the_mounted_login_and_sends_no_key(self):
        env = {
            'MALM_MODEL_BASE_URL': 'https://gateway.example',
            'OPENAI_BASE_URL': 'https://gateway.example/v1',
        }
        line = execute.review_invocation(
            request(
                env,
                agent='codex',
                kubernetes={'plan_auth': CODEX_PLAN_AUTH},
                plan_grant=NONCE,
            ),
            environment,
        )
        self.assertNotIn('OPENAI_API_KEY', line)
        self.assertNotIn('CODEX_API_KEY', line)
        self.assertIn('MALM_MODEL_GRANT=' + NONCE, line)
        self.assertIn('REWARDKIT_FORCE_SUBSCRIPTION=1', line)
        self.assertIn('MALM_CODEX_AUTH_PATH=/run/malm-plan/codex/auth.json', line)
        self.assertEqual(line.count(NONCE), 1)

    def test_a_chatgpt_plan_reviewer_with_a_codex_key_is_refused(self):
        with self.assertRaises(AssertionError):
            execute.review_invocation(
                request(
                    {**KEY_ENV, 'CODEX_API_KEY': NONCE},
                    agent='codex',
                    kubernetes={'plan_auth': CODEX_PLAN_AUTH},
                    plan_grant=NONCE,
                ),
                environment,
            )


if __name__ == '__main__':
    unittest.main()
