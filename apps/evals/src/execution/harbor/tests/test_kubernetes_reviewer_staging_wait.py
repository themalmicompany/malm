import subprocess
import threading
import time
import unittest
import uuid
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

spec = spec_from_file_location(
    'kubernetes_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)


def wait_command(disk):
    environment = object.__new__(module.KubernetesEnvironment)
    environment.runtime = {'purpose': 'reviewer'}
    environment.plan_auth = None
    environment.enforcement = None
    environment.reviewer = True
    environment.context_id = uuid.uuid4()
    environment.image = 'registry.example/malm@sha256:' + 'a' * 64
    environment.namespace = 'malm-rehearsal'
    environment.task_env_config = SimpleNamespace(cpus=2, memory_mb=2048)
    pod = environment.pod_definition()
    return pod['spec']['initContainers'][0]['command'][2].replace('/disk', disk)


class ReviewerStagingWaitTest(unittest.TestCase):
    def test_wait_succeeds_when_the_staged_file_appears(self):
        with TemporaryDirectory() as disk, patch.object(
            module, 'REVIEWER_STAGING_TIMEOUT_SECONDS', 10
        ):
            command = wait_command(disk)
            threading.Timer(0.5, lambda: Path(disk, 'staged').touch()).start()
            result = subprocess.run(['sh', '-c', command], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_wait_fails_with_a_clear_message_after_the_bound(self):
        with TemporaryDirectory() as disk, patch.object(
            module, 'REVIEWER_STAGING_TIMEOUT_SECONDS', 1
        ):
            command = wait_command(disk)
            started = time.monotonic()
            result = subprocess.run(['sh', '-c', command], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Reviewer evidence was not staged within 1 seconds', result.stderr)
        self.assertLess(time.monotonic() - started, 10)


if __name__ == '__main__':
    unittest.main()
