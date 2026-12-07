import json
import unittest
import uuid
from contextlib import nullcontext
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch

spec = spec_from_file_location(
    'kubernetes_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

ENVIRONMENT = {
    'kubeconfig': '/var/run/malm/kubeconfig',
    'namespace': 'malm-rehearsal',
    'image': 'registry.example/malm@sha256:' + 'a' * 64,
}
REQUIRED = {'type': 'Localhost', 'localhostProfile': 'malm-kubernetes-trial-v1'}


def initialise(**overrides):
    # Validation raises before Harbor's BaseEnvironment needs its trial context.
    environment = object.__new__(module.KubernetesEnvironment)
    module.KubernetesEnvironment.__init__(
        environment, malm_kubernetes={**ENVIRONMENT, **overrides}
    )
    return environment


def pod_environment(mode=None):
    environment = object.__new__(module.KubernetesEnvironment)
    environment.runtime = {} if mode is None else {'apparmor': mode}
    environment.plan_auth = None
    environment.enforcement = None
    environment.reviewer = False
    environment.context_id = uuid.uuid4()
    environment.image = ENVIRONMENT['image']
    environment.namespace = ENVIRONMENT['namespace']
    environment.task_env_config = SimpleNamespace(cpus=1, memory_mb=1024)
    return environment


class KubernetesAppArmorTest(unittest.TestCase):
    def test_required_enforces_its_profile_and_local_fallback_omits_only_it(self):
        required_environment = pod_environment('required')
        local = pod_environment('local-unavailable')
        local.context_id = required_environment.context_id
        required = required_environment.pod_definition()
        local = local.pod_definition()
        required_security = required['spec']['securityContext']
        local_security = local['spec']['securityContext']
        self.assertEqual(
            required_security,
            {**local_security, 'appArmorProfile': REQUIRED},
        )
        self.assertNotIn('appArmorProfile', local_security)
        self.assertEqual(
            {**required, 'spec': {**required['spec'], 'securityContext': {}}},
            {**local, 'spec': {**local['spec'], 'securityContext': {}}},
        )

    def test_absent_configuration_keeps_the_enforced_profile(self):
        pod = pod_environment().pod_definition()
        self.assertEqual(pod['spec']['securityContext']['appArmorProfile'], REQUIRED)

    def test_launch_record_names_the_profile_or_local_absence(self):
        for mode, recorded in (
            ('required', 'malm-kubernetes-trial-v1'),
            ('local-unavailable', 'none-local'),
        ):
            with self.subTest(mode=mode), TemporaryDirectory() as directory:
                environment = pod_environment(mode)
                environment.trial_paths = SimpleNamespace(trial_dir=Path(directory))

                def refuse_connection():
                    raise RuntimeError('placement requires a cluster')

                environment._connection = refuse_connection
                with self.assertRaisesRegex(RuntimeError, 'requires a cluster'):
                    environment._place()
                record = json.loads(
                    (Path(directory) / 'kubernetes-launch.json').read_text()
                )
                self.assertEqual(
                    record,
                    {
                        'namespace': ENVIRONMENT['namespace'],
                        'name': environment.name,
                        'image': ENVIRONMENT['image'],
                        'apparmor_profile': recorded,
                    },
                )

    def test_attach_record_names_the_profile_or_local_absence(self):
        for mode, recorded in (
            ('required', 'malm-kubernetes-trial-v1'),
            ('local-unavailable', 'none-local'),
        ):
            with self.subTest(mode=mode), TemporaryDirectory() as directory:
                environment = pod_environment(mode)
                environment.trial_paths = SimpleNamespace(trial_dir=Path(directory))
                uid, disk_uid, node_uid = (str(uuid.uuid4()) for _ in range(3))
                identity = {
                    'name': environment.name,
                    'namespace': ENVIRONMENT['namespace'],
                    'uid': uid,
                    'disk_uid': disk_uid,
                    'node_name': 'worker-1',
                    'node_uid': node_uid,
                }
                intent = {
                    'image': ENVIRONMENT['image'],
                    'pod_name': environment.name,
                    'namespace': ENVIRONMENT['namespace'],
                    'intent_id': 'intent-1',
                }
                grant = {'identity': identity, 'intent': intent}
                module.placements[str(environment.context_id)] = grant
                api = SimpleNamespace(
                    read_namespaced_pod=lambda *args, **kwargs: SimpleNamespace(
                        metadata=SimpleNamespace(
                            uid=uid, labels={'malm.io/intent': intent['intent_id']}
                        ),
                        spec=SimpleNamespace(
                            containers=[SimpleNamespace(image=ENVIRONMENT['image'])],
                            volumes=[SimpleNamespace(name='disk')],
                            node_name=identity['node_name'],
                        ),
                        status=SimpleNamespace(
                            container_statuses=[SimpleNamespace(ready=True)]
                        ),
                    ),
                    read_namespaced_persistent_volume_claim=(
                        lambda *args, **kwargs: SimpleNamespace(
                            metadata=SimpleNamespace(uid=disk_uid)
                        )
                    ),
                    read_node=lambda *args, **kwargs: SimpleNamespace(
                        metadata=SimpleNamespace(uid=node_uid),
                        status=SimpleNamespace(
                            conditions=[SimpleNamespace(type='Ready', status='True')]
                        ),
                    ),
                )
                environment._connection = lambda: nullcontext(object())
                with patch.object(module.client, 'CoreV1Api', return_value=api):
                    environment._attach()
                record = json.loads(
                    (Path(directory) / 'kubernetes-launch.json').read_text()
                )
                self.assertEqual(record, {**grant, 'apparmor_profile': recorded})

    def test_constructor_rejects_an_unknown_mode(self):
        with self.assertRaisesRegex(ValueError, 'Unsupported AppArmor mode'):
            initialise(apparmor='optional')



class KubernetesProfileUnloadedTest(unittest.TestCase):
    def wait_ready(self, reason):
        environment = pod_environment('required')
        pod = SimpleNamespace(
            status=SimpleNamespace(
                phase='Failed', reason=reason, container_statuses=None
            )
        )
        environment._connection = lambda: nullcontext(object())
        environment._owned = lambda api: pod
        with TemporaryDirectory() as directory:
            environment.trial_paths = SimpleNamespace(trial_dir=Path(directory))
            (Path(directory) / 'kubernetes-runtime.json').write_text('{}')
            with patch.object(module.client, 'CoreV1Api'):
                environment._wait_ready(Event())

    def test_kubelet_rejection_for_an_unloaded_profile_fails_with_the_server_up_hint(self):
        with self.assertRaisesRegex(
            module.ReadinessFailure,
            'TRIAL_APPARMOR_PROFILE_NOT_LOADED.*malm server up',
        ):
            self.wait_ready('AppArmor')

    def test_other_failed_pods_keep_the_generic_error(self):
        with self.assertRaises(RuntimeError) as raised:
            self.wait_ready('Evicted')
        self.assertIs(type(raised.exception), RuntimeError)


if __name__ == '__main__':
    unittest.main()
