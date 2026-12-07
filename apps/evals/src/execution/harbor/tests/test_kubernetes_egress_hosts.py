import unittest
import uuid
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from kubernetes.client.exceptions import ApiException

spec = spec_from_file_location(
    'kubernetes_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

capture_spec = spec_from_file_location(
    'reviewer_capture',
    Path(__file__).parent.parent.parent / 'kubernetes' / 'reviewer-capture.py',
)
capture_module = module_from_spec(capture_spec)
capture_spec.loader.exec_module(capture_module)

LOCAL_TOLERATION = {
    'key': 'malm.io/child-pids',
    'operator': 'Equal',
    'value': '192',
    'effect': 'NoSchedule',
}

ENVIRONMENT = {
    'kubeconfig': '/var/run/malm/kubeconfig',
    'namespace': 'malm-rehearsal',
    'image': 'registry.example/malm@sha256:' + 'a' * 64,
}
REVIEWER_RESOURCES = {
    'cpu_millis': 2000,
    'cpu_request_millis': 1000,
    'memory_mib': 2048,
    'pids': 64,
}


def initialise(**overrides):
    # Validation raises before Harbor's BaseEnvironment needs its trial context.
    environment = object.__new__(module.KubernetesEnvironment)
    module.KubernetesEnvironment.__init__(
        environment, malm_kubernetes={**ENVIRONMENT, **overrides}
    )
    return environment


def pod_environment(egress=None, reviewer=False, network=None):
    environment = object.__new__(module.KubernetesEnvironment)
    environment.runtime = {'egress': egress} if egress is not None else {}
    if network is not None:
        environment.runtime['network'] = network
    environment.plan_auth = None
    environment.enforcement = REVIEWER_RESOURCES if reviewer else None
    environment.reviewer = reviewer
    environment.context_id = uuid.uuid4()
    environment.image = ENVIRONMENT['image']
    environment.task_env_config = SimpleNamespace(cpus=1, memory_mb=1024)
    return environment


class KubernetesEgressHostsTest(unittest.TestCase):
    def test_trial_network_label_follows_the_eval_setting(self):
        label = 'malm.io/trial-network'
        for network, expected in [(None, 'public'), ('public', 'public'), ('sealed', None)]:
            labels = pod_environment(network=network).pod_definition()['metadata']['labels']
            self.assertEqual(labels.get(label), expected)
        reviewer = pod_environment(reviewer=True).pod_definition()
        self.assertNotIn(label, reviewer['metadata']['labels'])

    def test_hosts_pin_each_distinct_address(self):
        pod = pod_environment(
            [
                {'address': '203.0.113.9', 'port': 443, 'hosts': ['b.example.com']},
                {'address': '203.0.113.9', 'port': 8443, 'hosts': ['a.example.com']},
                {'address': '203.0.113.7', 'port': 443, 'hosts': ['learn.microsoft.com']},
            ]
        ).pod_definition()
        self.assertEqual(
            pod['spec']['hostAliases'],
            [
                {'ip': '203.0.113.7', 'hostnames': ['learn.microsoft.com']},
                {'ip': '203.0.113.9', 'hostnames': ['a.example.com', 'b.example.com']},
            ],
        )

    def test_no_pin_without_hosts(self):
        for egress in (
            None,
            [],
            [{'address': '203.0.113.7', 'port': 443}],
        ):
            with self.subTest(egress=egress):
                pod = pod_environment(egress).pod_definition()
                self.assertNotIn('hostAliases', pod['spec'])

    def test_a_reviewer_pod_has_no_host_aliases(self):
        pod = pod_environment([], reviewer=True).pod_definition()
        self.assertNotIn('hostAliases', pod['spec'])

    def test_local_trial_and_reviewer_templates_add_only_the_fixed_toleration(self):
        for reviewer in (False, True):
            with self.subTest(reviewer=reviewer):
                env = pod_environment(reviewer=reviewer)
                env.runtime['local_install'] = True  # Request data cannot opt in.
                ordinary = env.pod_definition()
                self.assertNotIn('tolerations', ordinary['spec'])
                self.assertEqual(
                    env.pod_definition(local_install=True),
                    {
                        **ordinary,
                        'spec': {**ordinary['spec'], 'tolerations': [LOCAL_TOLERATION]},
                    },
                )
                self.assertEqual(
                    ordinary['spec']['nodeSelector'],
                    {
                        'malm.io/trial-profile': 'split-v1',
                    },
                )

    def test_local_reviewer_capture_keeps_its_read_only_mount_and_original_node(self):
        env = pod_environment(reviewer=True)
        env.namespace = 'malm-trials'
        identity = {
            'name': 'original-reviewer',
            'namespace': env.namespace,
            'volume_name': 'reviewer-volume',
            'volume_uid': 'volume-uid',
            'disk_uid': 'claim-uid',
            'node_name': 'local-child',
        }
        api = SimpleNamespace(
            read_namespaced_persistent_volume_claim=lambda *args, **kwargs: (
                SimpleNamespace(
                    metadata=SimpleNamespace(uid=identity['disk_uid']),
                    spec=SimpleNamespace(volume_name=identity['volume_name']),
                )
            ),
            read_persistent_volume=lambda *args, **kwargs: SimpleNamespace(
                metadata=SimpleNamespace(uid=identity['volume_uid']),
                spec=SimpleNamespace(
                    claim_ref=SimpleNamespace(uid=identity['disk_uid'])
                ),
            ),
        )
        with (
            patch.object(
                api,
                'read_namespaced_pod',
                create=True,
                side_effect=ApiException(status=404),
            ),
            patch.object(
                api,
                'create_namespaced_pod',
                create=True,
                side_effect=RuntimeError('recorded'),
            ) as create,
            self.assertRaisesRegex(RuntimeError, 'recorded'),
        ):
            capture_module.capture(
                api,
                env,
                {'identity': identity, 'context_id': str(env.context_id)},
                {'labels': {}, 'annotations': {}},
                lambda *_: True,
                None,
                local_install=True,
            )
        pod = create.call_args.args[1]['spec']
        self.assertEqual(pod['tolerations'], [LOCAL_TOLERATION])
        self.assertEqual(
            pod['nodeSelector'],
            {
                'malm.io/trial-profile': 'split-v1',
                'kubernetes.io/hostname': identity['node_name'],
            },
        )
        self.assertFalse(pod['automountServiceAccountToken'])
        self.assertNotIn('initContainers', pod)
        self.assertEqual(
            pod['containers'][0]['volumeMounts'],
            [
                {'name': 'disk', 'mountPath': '/disk', 'readOnly': True},
            ],
        )
        self.assertEqual(
            pod['volumes'],
            [
                {
                    'name': 'disk',
                    'persistentVolumeClaim': {
                        'claimName': identity['name'],
                        'readOnly': True,
                    },
                }
            ],
        )

    def test_trial_pods_are_not_safe_to_evict(self):
        for reviewer in (False, True):
            with self.subTest(reviewer=reviewer):
                pod = pod_environment([], reviewer=reviewer).pod_definition()
                self.assertEqual(
                    pod['metadata']['annotations'][
                        'cluster-autoscaler.kubernetes.io/safe-to-evict'
                    ],
                    'false',
                )

    def test_constructor_rejects_invalid_hosts(self):
        for host in (
            'Learn.microsoft.com',
            '-learn.microsoft.com',
            'learn-.microsoft.com',
            'localhost',
            '203.0.113.10',
            '',
            5,
            None,
            'a' * 64 + '.example.com',
            'a' * 250 + '.com',
        ):
            with self.subTest(host=host):
                with self.assertRaisesRegex(
                    ValueError, 'Invalid target egress hostname'
                ):
                    initialise(
                        egress=[
                            {'address': '203.0.113.7', 'port': 443, 'hosts': [host]}
                        ]
                    )

    def test_constructor_rejects_malformed_egress(self):
        for egress in (
            {'address': '203.0.113.7', 'port': 443},
            ['203.0.113.7'],
            [{'port': 443}],
            [{'address': '203.0.113.7'}],
            [{'address': '203.0.113.7', 'port': 443, 'extra': True}],
            [{'address': '203.0.113.7', 'port': 443, 'hosts': []}],
            [{'address': '203.0.113.7', 'port': 443, 'hosts': 'a.example.com'}],
            [{'address': '203.0.113.7', 'port': 443, 'host': 'a.example.com'}],
        ):
            with self.subTest(egress=egress):
                with self.assertRaisesRegex(ValueError, 'Invalid target egress entry'):
                    initialise(egress=egress)


if __name__ == '__main__':
    unittest.main()
