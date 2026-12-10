"""Flow: a Claude-plan reviewer left no output, so the controller captures its stopped disk."""

import base64
import json
import shlex
import subprocess
import sys
import tempfile
import unittest
import uuid
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace

from kubernetes.client.exceptions import ApiException

spec = spec_from_file_location(
    'kubernetes_capture_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

capture_spec = spec_from_file_location(
    'reviewer_capture_flow',
    Path(__file__).parent.parent.parent / 'kubernetes' / 'reviewer-capture.py',
)
capture_module = module_from_spec(capture_spec)
capture_spec.loader.exec_module(capture_module)

IMAGE = 'registry.example/malm@sha256:' + 'a' * 64
SCOPE = 'b' * 64
ORIGINAL = {
    'name': 'trial-original',
    'namespace': 'malm-trials',
    'uid': 'original-uid',
    'volume_name': 'reviewer-volume',
    'volume_uid': 'volume-uid',
    'disk_uid': 'claim-uid',
    'node_name': 'local-child',
    'node_uid': 'node-uid',
}
RESULT = b'{"verdict":"pass"}'


def plan_reviewer():
    """The reviewer environment the controller rebuilds from a Claude-plan launch request."""
    environment = object.__new__(module.KubernetesEnvironment)
    environment.runtime = {}
    environment.plan_auth = {'execution_id': str(uuid.uuid4()), 'org_id': str(uuid.uuid4())}
    environment.enforcement = {
        'cpu_millis': 2000,
        'cpu_request_millis': 1000,
        'memory_mib': 2048,
        'pids': 64,
    }
    environment.reviewer = True
    environment.context_id = uuid.uuid4()
    environment.image = IMAGE
    environment.namespace = ORIGINAL['namespace']
    environment.task_env_config = SimpleNamespace(cpus=1, memory_mb=1024)
    environment.uid = None
    return environment


class Cluster:
    """The Kubernetes objects capture touches: the stopped disk and the reader pod it creates."""

    def __init__(self):
        self.reader = None
        self.stopped = []

    def read_namespaced_persistent_volume_claim(self, *_args, **_kwargs):
        return SimpleNamespace(
            metadata=SimpleNamespace(uid=ORIGINAL['disk_uid']),
            spec=SimpleNamespace(volume_name=ORIGINAL['volume_name']),
        )

    def read_persistent_volume(self, *_args, **_kwargs):
        return SimpleNamespace(
            metadata=SimpleNamespace(uid=ORIGINAL['volume_uid']),
            spec=SimpleNamespace(claim_ref=SimpleNamespace(uid=ORIGINAL['disk_uid'])),
        )

    def create_namespaced_pod(self, _namespace, definition, **_kwargs):
        spec = definition['spec']
        container = spec['containers'][0]
        self.reader = SimpleNamespace(
            metadata=SimpleNamespace(
                uid='reader-uid', annotations=definition['metadata']['annotations']
            ),
            spec=SimpleNamespace(
                node_name=ORIGINAL['node_name'],
                containers=[
                    SimpleNamespace(
                        image=container['image'],
                        volume_mounts=[
                            SimpleNamespace(name=m['name'], read_only=m.get('readOnly'))
                            for m in container['volumeMounts']
                        ],
                    )
                ],
                volumes=[
                    SimpleNamespace(
                        name=v['name'],
                        secret=None,
                        persistent_volume_claim=SimpleNamespace(
                            read_only=v['persistentVolumeClaim']['readOnly']
                        ),
                    )
                    for v in spec['volumes']
                ],
            ),
            status=SimpleNamespace(
                phase='Running',
                container_statuses=[SimpleNamespace(name='main', ready=True)],
            ),
        )
        return self.reader

    def read_namespaced_pod(self, *_args, **_kwargs):
        if self.reader is None:
            raise ApiException(status=404)
        return self.reader


def reader_commands(cluster, environment, disk):
    """Each exec re-checks the reader's identity, then runs for real against a local /disk."""

    def execute(command, binary=False, **_kwargs):
        environment._owned(cluster)
        if 'write_text' in command:
            return SimpleNamespace(return_code=0, stdout='')
        argv = [sys.executable if part == 'python' else part for part in shlex.split(command)]
        argv = [part.replace('/disk/', str(disk) + '/') for part in argv]
        done = subprocess.run(argv, capture_output=True, check=False)
        out = base64.b64encode(done.stdout).decode() if binary else done.stdout.decode()
        return SimpleNamespace(return_code=done.returncode, stdout=out)

    return execute


def run_capture(cluster, environment, directory, stop_runtime):
    return capture_module.capture(
        cluster,
        environment,
        {
            'identity': ORIGINAL,
            'context_id': str(environment.context_id),
            'directory': directory,
        },
        {'labels': {}, 'annotations': {'malm.io/scope-sha256': SCOPE}},
        lambda *_: True,
        stop_runtime,
    )


class ReviewerCaptureFlowTest(unittest.TestCase):
    def test_a_claude_plan_reviewer_is_captured_through_a_credential_free_reader(self):
        cluster = Cluster()
        environment = plan_reviewer()
        stopped = []
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as disk:
            (Path(disk) / 'review').mkdir()
            (Path(disk) / 'review' / 'result.json').write_bytes(RESULT)
            environment._execute = reader_commands(cluster, environment, disk)
            captured = run_capture(
                cluster, environment, directory, lambda _api, identity: stopped.append(identity)
            )
            self.assertEqual(
                (Path(directory) / 'reviewer-capture' / 'result.json').read_bytes(), RESULT
            )
        self.assertEqual(
            [volume.name for volume in cluster.reader.spec.volumes], ['disk']
        )
        self.assertEqual(captured['identity'], ORIGINAL)
        self.assertEqual(
            [item['path'] for item in captured['files']], ['result.json']
        )
        self.assertEqual(
            stopped,
            [{**ORIGINAL, 'name': environment.name, 'uid': 'reader-uid'}],
        )

    def test_a_failed_capture_stops_its_reader_so_the_disk_can_be_discarded(self):
        cluster = Cluster()
        environment = plan_reviewer()
        stopped = []
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as disk, self.assertRaisesRegex(
            RuntimeError, 'Retained reviewer evidence inventory is unsafe.'
        ):
            (Path(disk) / 'review').mkdir()
            (Path(disk) / 'review' / 'result.json').symlink_to('/etc/passwd')
            environment._execute = reader_commands(cluster, environment, disk)
            run_capture(
                cluster, environment, directory, lambda _api, identity: stopped.append(identity)
            )
        self.assertEqual(
            stopped,
            [{**ORIGINAL, 'name': environment.name, 'uid': 'reader-uid'}],
        )


if __name__ == '__main__':
    unittest.main()
