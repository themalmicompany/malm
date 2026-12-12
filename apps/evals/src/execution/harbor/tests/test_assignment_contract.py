import json
import os
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch

spec = spec_from_file_location(
    'assignment', Path(__file__).parent.parent / 'harbor-assignment.py'
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

FIXTURE = Path(__file__).with_name('fixtures') / 'semver-pass-assignment.json'


class AssignmentContractTest(unittest.TestCase):
    def test_the_writer_assignment_parses_with_its_per_trial_binding(self):
        document = json.loads(FIXTURE.read_text())
        trial = document['trials'][0]
        with patch.dict(os.environ, {'TRIAL_MODEL_KEY': 'synthetic-trial-nonce'}):
            selected, names, bindings_required = module.read_assignment(document)

        self.assertTrue(bindings_required)
        self.assertEqual(list(names), [f"{trial['trial_id']}__a{trial['attempt']}"])
        self.assertEqual(names[f"{trial['trial_id']}__a{trial['attempt']}"]['attempt'], 1)
        self.assertEqual(
            selected[(trial['scenario_id'], 0)][0]['trial_id'],
            trial['trial_id'],
        )

    def test_the_retired_attempt_no_field_is_rejected_before_launch(self):
        document = json.loads(FIXTURE.read_text())
        trial = document['trials'][0]
        trial['attempt_no'] = trial.pop('attempt')
        with patch.dict(os.environ, {'TRIAL_MODEL_KEY': 'synthetic-trial-nonce'}):
            with self.assertRaisesRegex(RuntimeError, 'Invalid assigned trial identity'):
                module.read_assignment(document)

    def test_a_missing_per_trial_credential_is_rejected_before_launch(self):
        document = json.loads(FIXTURE.read_text())
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(
                RuntimeError,
                'Per-trial model credential bindings are missing or not isolated',
            ):
                module.read_assignment(document)


class PlanSecretTest(unittest.TestCase):
    class Environment:
        def __init__(self, kubernetes):
            self.kwargs = {'malm_kubernetes': kubernetes}

        def model_copy(self, deep):
            return PlanSecretTest.Environment(dict(self.kwargs['malm_kubernetes']))

    def test_a_non_plan_agent_pod_loses_the_plan_secret_without_touching_the_shared_config(self):
        shared = self.Environment({'namespace': 'ns', 'plan_auth': {'execution_id': 'e', 'org_id': 'o', 'plans': ['claude-plan']}})
        stripped = module.without_plan_secret(shared)
        self.assertEqual(stripped.kwargs, {'malm_kubernetes': {'namespace': 'ns'}})
        self.assertIn('plan_auth', shared.kwargs['malm_kubernetes'])

    def test_an_environment_without_a_plan_secret_is_returned_as_is(self):
        shared = self.Environment({'namespace': 'ns'})
        self.assertIs(module.without_plan_secret(shared), shared)


if __name__ == '__main__':
    unittest.main()
