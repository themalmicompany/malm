import subprocess
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from harbor.models.task.config import TaskOS

spec = spec_from_file_location(
    'kubernetes_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)


class RecorderDirectoryTest(unittest.TestCase):
    def test_step_reset_keeps_an_empty_cli_recorder_directory(self):
        # Harbor empties /logs/agent before each step. A task that never runs the
        # evaluated CLI must still leave an empty recorder directory, or grading
        # reads "no recorder evidence" and the trial gets no grade.
        environment = object.__new__(module.KubernetesEnvironment)
        environment.task_env_config = SimpleNamespace(os=TaskOS.LINUX)
        with TemporaryDirectory() as root:
            recorder = Path(root, 'logs/agent/cli-invocations')
            recorder.mkdir(parents=True)
            Path(root, 'logs/agent/old.txt').write_text('previous step')
            command = environment._empty_dirs_command(
                [Path('/logs/agent'), Path('/logs/verifier')], chmod=False
            ).replace('/logs', f'{root}/logs')
            result = subprocess.run(['sh', '-c', command], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                sorted(p.name for p in Path(root, 'logs/agent').iterdir()), ['cli-invocations']
            )
            self.assertEqual(list(recorder.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
