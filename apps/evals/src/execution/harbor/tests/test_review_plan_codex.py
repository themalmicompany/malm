import json
import os
import sys
import tempfile
import types
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

# The adapter imports RewardKit at module load; a stub keeps this boundary test local.
rewardkit = types.ModuleType('rewardkit')
agents = types.ModuleType('rewardkit.agents')
models = types.ModuleType('rewardkit.models')
agents.get_agent = lambda *args, **kwargs: None
models.AgentJudge = type('AgentJudge', (), {'__init__': lambda self, **kwargs: None})
sys.modules.update(
    {'rewardkit': rewardkit, 'rewardkit.agents': agents, 'rewardkit.models': models}
)

spec = spec_from_file_location(
    'review_adapter', Path(__file__).parents[2] / 'review' / 'review-adapter.py'
)
adapter = module_from_spec(spec)
spec.loader.exec_module(adapter)


class ChatgptPlanReviewerConfigTest(unittest.TestCase):
    def test_the_reviewer_links_the_mounted_login_and_sends_only_the_grant_header(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            mounted = home / 'mounted-auth.json'
            mounted.write_text('{"auth_mode": "chatgpt"}')
            backend = SimpleNamespace(codex_home=home / 'codex', env={})
            backend.codex_home.mkdir()
            with patch.dict(
                os.environ,
                {
                    'MALM_MODEL_BASE_URL': 'https://gateway.example',
                    'MALM_CODEX_AUTH_PATH': str(mounted),
                    'MALM_MODEL_GRANT': 'grant-sentinel',
                },
            ):
                adapter.configure_plan_codex(backend)
            self.assertEqual(
                json.loads((backend.codex_home / 'auth.json').read_text()),
                {'auth_mode': 'chatgpt'},
            )
            config = (backend.codex_home / 'config.toml').read_text()
            self.assertIn('model_provider = "malm"', config)
            self.assertIn('base_url = "https://gateway.example/v1"', config)
            self.assertIn('requires_openai_auth = true', config)
            self.assertIn('env_http_headers = {"x-malm-model-grant": "MALM_MODEL_GRANT"}', config)
            self.assertNotIn('grant-sentinel', config)
            self.assertNotIn('OPENAI_API_KEY', config)


if __name__ == '__main__':
    unittest.main()
