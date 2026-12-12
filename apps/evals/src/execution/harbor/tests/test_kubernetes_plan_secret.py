import copy
import unittest
import uuid
from contextlib import nullcontext
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = spec_from_file_location(
    'kubernetes_plan_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

IMAGE = 'registry.example/malm@sha256:' + 'a' * 64
EXECUTION = '00000000-0000-4000-8000-000000000001'
ORG = '00000000-0000-4000-8000-000000000002'
PLAN_AUTH = {'execution_id': EXECUTION, 'org_id': ORG, 'plans': ['claude-plan']}
SECRET_NAME = 'malm-plan-' + EXECUTION
LABELS = {
    'app.kubernetes.io/managed-by': 'malm-cli',
    'malm.dev/execution-id': EXECUTION,
    'malm.dev/org-id': ORG,
}


def environment(plan_auth=PLAN_AUTH):
    instance = object.__new__(module.KubernetesEnvironment)
    instance.runtime = {'plan_auth': plan_auth} if plan_auth else {}
    instance.plan_auth = plan_auth
    instance.plan_mount = module.plan_mount(plan_auth, True) if plan_auth else None
    instance.enforcement = None
    instance.reviewer = False
    instance.context_id = uuid.uuid4()
    instance.image = IMAGE
    instance.namespace = 'malm-trials'
    instance.task_env_config = SimpleNamespace(cpus=1, memory_mb=1024)
    instance.uid = 'pod-uid'
    return instance


class PlanSecretPodTest(unittest.TestCase):
    def test_plan_secret_mounts_only_in_main(self):
        pod = environment().pod_definition()
        spec = pod['spec']
        self.assertEqual(
            spec['volumes'],
            [
                {'name': 'disk', 'persistentVolumeClaim': {'claimName': pod['metadata']['name']}},
                {
                    'name': 'plan-claude',
                    'secret': {
                        'secretName': SECRET_NAME,
                        'defaultMode': 0o400,
                        'items': [{'key': 'oauth-token', 'path': 'oauth-token'}],
                    },
                },
            ],
        )
        self.assertEqual(
            spec['containers'][0]['volumeMounts'][-1],
            {
                'name': 'plan-claude',
                'mountPath': '/run/malm-plan/claude',
                'readOnly': True,
            },
        )
        self.assertNotIn(
            'plan-claude',
            [mount['name'] for mount in spec['initContainers'][0]['volumeMounts']],
        )

    def test_without_plan_auth_the_pod_is_identical_minus_the_plan_mount(self):
        instance = environment()
        expected = copy.deepcopy(instance.pod_definition())
        instance.plan_auth = None
        instance.plan_mount = None
        without = instance.pod_definition()
        expected['spec']['volumes'] = [
            volume for volume in expected['spec']['volumes'] if volume['name'] != 'plan-claude'
        ]
        expected['spec']['containers'][0]['volumeMounts'] = [
            mount
            for mount in expected['spec']['containers'][0]['volumeMounts']
            if mount['name'] != 'plan-claude'
        ]
        self.assertEqual(without, expected)

    def test_owned_checks_the_plan_volume_secret_and_mount(self):
        secret = SimpleNamespace(secret_name=SECRET_NAME, default_mode=0o400)
        mount = SimpleNamespace(name='plan-claude', read_only=True)

        def pod(names, plan_secret=secret, plan_mount=mount):
            volumes = [
                SimpleNamespace(name=name, secret=plan_secret if name == 'plan-claude' else None)
                for name in names
            ]
            return SimpleNamespace(
                metadata=SimpleNamespace(uid='pod-uid'),
                spec=SimpleNamespace(
                    containers=[
                        SimpleNamespace(
                            image=IMAGE,
                            volume_mounts=[] if plan_mount is None else [plan_mount],
                        )
                    ],
                    volumes=volumes,
                ),
            )

        instance = environment()
        for names, accepted in (
            (['disk', 'plan-claude'], True),
            (['disk'], False),
            (['disk', 'plan-claude', 'foreign'], False),
        ):
            with self.subTest(names=names):
                value = pod(names)
                api = SimpleNamespace(read_namespaced_pod=lambda *args, **kwargs: value)
                if accepted:
                    self.assertIs(instance._owned(api), value)
                else:
                    with self.assertRaisesRegex(RuntimeError, 'Pod identity changed'):
                        instance._owned(api)
        for changed in (
            pod(['disk', 'plan-claude'], plan_secret=SimpleNamespace(
                secret_name='malm-plan-other', default_mode=0o400
            )),
            pod(['disk', 'plan-claude'], plan_secret=SimpleNamespace(
                secret_name=SECRET_NAME, default_mode=0o600
            )),
            pod(['disk', 'plan-claude'], plan_mount=SimpleNamespace(
                name='plan-claude', read_only=False
            )),
            pod(['disk', 'plan-claude'], plan_mount=None),
        ):
            with self.subTest(changed=changed):
                api = SimpleNamespace(read_namespaced_pod=lambda *args, **kwargs: changed)
                with self.assertRaisesRegex(RuntimeError, 'Pod identity changed'):
                    instance._owned(api)
        without = environment(None)
        api = SimpleNamespace(read_namespaced_pod=lambda *args, **kwargs: pod(['disk']))
        self.assertIsNotNone(without._owned(api))

    def test_reviewer_pod_mounts_the_plan_secret_beside_its_evidence(self):
        instance = environment()
        instance.reviewer = True
        pod = instance.pod_definition()
        paths = {mount['mountPath'] for mount in pod['spec']['containers'][0]['volumeMounts']}
        self.assertEqual(paths, {'/evidence', '/request', '/review', '/tmp', '/run/malm-plan/claude'})
        self.assertEqual(
            [volume['secret']['secretName'] for volume in pod['spec']['volumes'] if 'secret' in volume],
            [SECRET_NAME],
        )


ANALYSIS = '00000000-0000-4000-8000-000000000003'
ANALYSIS_AUTH = {**PLAN_AUTH, 'analysis_id': ANALYSIS}
ANALYSIS_LABELS = {
    'app.kubernetes.io/managed-by': 'malm-controller',
    'malm.dev/analysis-id': ANALYSIS,
    'malm.dev/org-id': ORG,
}


class PlanSecretVerificationTest(unittest.TestCase):
    def verify(self, secret, plan_auth=PLAN_AUTH):
        instance = environment(plan_auth)

        class Api:
            def read_namespaced_secret(self, name, namespace, _request_timeout=None):
                self.read = (name, namespace, _request_timeout)
                if isinstance(secret, Exception):
                    raise secret
                return secret

        api = Api()
        with patch.object(instance, '_connection', return_value=nullcontext(object())):
            with patch.object(module.client, 'CoreV1Api', return_value=api):
                instance.verify_plan_secret()
        return api

    def test_a_valid_secret_is_read_by_its_derived_name(self):
        secret = SimpleNamespace(
            metadata=SimpleNamespace(labels=dict(LABELS)),
            data={'oauth-token': 'ZmFrZQ=='},
        )
        api = self.verify(secret)
        self.assertEqual(api.read, (SECRET_NAME, 'malm-trials', 15))

    def test_an_analyst_reads_and_mounts_only_its_controller_copy(self):
        def secret(labels):
            return SimpleNamespace(
                metadata=SimpleNamespace(labels=labels), data={'oauth-token': 'ZmFrZQ=='}
            )

        api = self.verify(secret(dict(ANALYSIS_LABELS)), ANALYSIS_AUTH)
        name = 'malm-analysis-plan-' + ANALYSIS
        self.assertEqual(api.read, (name, 'malm-trials', 15))
        pod = environment(ANALYSIS_AUTH).pod_definition()
        self.assertEqual(
            [volume['secret']['secretName'] for volume in pod['spec']['volumes'] if 'secret' in volume],
            [name],
        )
        # The execution's CLI Secret labels never pass for an analyst's copy.
        with self.assertRaisesRegex(RuntimeError, 'TRIAL_PLAN_SECRET_INVALID'):
            self.verify(secret(dict(LABELS)), ANALYSIS_AUTH)

    def test_wrong_labels_or_data_fail_closed(self):
        cases = (
            {
                'metadata': SimpleNamespace(labels={**LABELS, 'malm.dev/execution-id': 'other'}),
                'data': {'oauth-token': 'ZmFrZQ=='},
            },
            {
                'metadata': SimpleNamespace(labels=LABELS),
                'data': {'oauth-token': 'ZmFrZQ==', 'extra': 'ZmFrZQ=='},
            },
            {
                'metadata': SimpleNamespace(labels=LABELS),
                'data': {},
            },
            {
                'metadata': SimpleNamespace(labels=LABELS),
                'data': {'oauth-token': ''},
            },
        )
        for secret in cases:
            with self.subTest(secret=secret):
                with self.assertRaisesRegex(RuntimeError, 'TRIAL_PLAN_SECRET_INVALID'):
                    self.verify(SimpleNamespace(**secret))

    def test_a_missing_secret_fails_after_its_bounded_wait(self):
        missing = module.ApiException(status=404)
        with patch.object(module, 'PLAN_SECRET_WAIT_SECONDS', 0):
            with self.assertRaisesRegex(RuntimeError, 'TRIAL_PLAN_SECRET_MISSING'):
                self.verify(missing)


CODEX_AUTH = {**PLAN_AUTH, 'plans': ['chatgpt-plan']}


class ChatgptPlanSecretTest(unittest.TestCase):
    def test_a_codex_pod_mounts_only_the_auth_json_key(self):
        spec = environment(CODEX_AUTH).pod_definition()['spec']
        self.assertEqual(
            [volume for volume in spec['volumes'] if 'secret' in volume],
            [
                {
                    'name': 'plan-codex',
                    'secret': {
                        'secretName': SECRET_NAME,
                        'defaultMode': 0o400,
                        'items': [{'key': 'auth.json', 'path': 'auth.json'}],
                    },
                }
            ],
        )
        main = next(c for c in spec['containers'] if c['name'] == 'main')
        self.assertIn(
            {'name': 'plan-codex', 'mountPath': '/run/malm-plan/codex', 'readOnly': True},
            main['volumeMounts'],
        )
        self.assertNotIn('plan-claude', str(spec))

    def test_a_secret_for_both_plans_passes_and_a_missing_auth_json_fails(self):
        both = {'oauth-token': 'ZmFrZQ==', 'auth.json': 'e30='}
        PlanSecretVerificationTest.verify(
            self, SimpleNamespace(metadata=SimpleNamespace(labels=dict(LABELS)), data=both), CODEX_AUTH
        )
        with self.assertRaisesRegex(RuntimeError, 'TRIAL_PLAN_SECRET_INVALID.*auth.json'):
            PlanSecretVerificationTest.verify(
                self,
                SimpleNamespace(
                    metadata=SimpleNamespace(labels=dict(LABELS)), data={'oauth-token': 'ZmFrZQ=='}
                ),
                CODEX_AUTH,
            )

    def test_a_reference_names_exactly_one_known_plan(self):
        self.assertEqual(module.plan_mount(PLAN_AUTH, True), ('plan-claude', '/run/malm-plan/claude', 'oauth-token'))
        self.assertEqual(module.plan_mount(CODEX_AUTH, True), ('plan-codex', '/run/malm-plan/codex', 'auth.json'))
        # An analysis or review copy carries whichever plan its own agent ran on.
        for plan_auth, expected in (
            ({**PLAN_AUTH, 'analysis_id': EXECUTION}, ('plan-claude', '/run/malm-plan/claude', 'oauth-token')),
            ({**CODEX_AUTH, 'analysis_id': EXECUTION}, ('plan-codex', '/run/malm-plan/codex', 'auth.json')),
        ):
            self.assertEqual(module.plan_mount(plan_auth, True), expected)
        for plan_auth, managed in (
            ({**PLAN_AUTH, 'plans': ['claude-plan', 'chatgpt-plan']}, True),
            ({**PLAN_AUTH, 'plans': []}, True),
            ({'execution_id': EXECUTION, 'org_id': ORG}, True),
            ({**PLAN_AUTH, 'plans': ['other-plan']}, True),
            ({**PLAN_AUTH, 'plans': 'chatgpt-plan'}, True),
            ({**PLAN_AUTH, 'execution_id': '../x'}, True),
            (CODEX_AUTH, False),
        ):
            with self.subTest(plan_auth=plan_auth, managed=managed):
                with self.assertRaisesRegex(ValueError, 'Invalid plan Secret reference.'):
                    module.plan_mount(plan_auth, managed)


if __name__ == '__main__':
    unittest.main()
