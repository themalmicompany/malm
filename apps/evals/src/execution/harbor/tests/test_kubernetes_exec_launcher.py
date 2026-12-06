import os
import shlex
import subprocess
import tempfile
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace

spec = spec_from_file_location(
    'kubernetes_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)


def synthetic_environment(record):
    environment = object.__new__(module.KubernetesEnvironment)
    environment.candidate_environment = {}
    environment.runtime = {}
    environment._resolve_user = lambda user: user
    environment._merge_env = lambda env: env or {}
    environment._output_callback = lambda: None
    environment._execute = record
    return environment


class KubernetesExecLauncherTest(unittest.IsolatedAsyncioTestCase):
    async def test_credential_is_exported_to_the_child_and_absent_from_launcher_arguments(self):
        secret = 'synthetic-credential-value'
        command = 'printf %s "$MODEL_CREDENTIAL"'
        captured = {}

        def record(launcher, stdin='', **_):
            captured['launcher'] = launcher
            captured['stdin'] = stdin
            return SimpleNamespace(return_code=0, stdout='', stderr='')

        await synthetic_environment(record).exec(
            command, env={'MODEL_CREDENTIAL': secret}
        )

        script = captured['stdin']
        lines = script.splitlines()
        self.assertEqual(captured['launcher'], f'head -c {len(script.encode())} | sh')
        self.assertNotIn(secret, captured['launcher'])
        self.assertEqual(lines[0], f'export MODEL_CREDENTIAL={shlex.quote(secret)}')
        self.assertFalse(any(line.startswith('env ') for line in lines), script)
        self.assertEqual(
            [line for line in lines if line.startswith('exec bash ')],
            [f'exec bash -c {shlex.quote(command)}'],
        )
        child = subprocess.run(
            ['sh', '-c', script], capture_output=True, text=True, check=False
        )
        self.assertEqual(child.returncode, 0)
        self.assertEqual(child.stdout, secret)
        self.assertEqual(child.stderr, '')

    async def test_cwd_and_timeout_keep_the_launcher_structure(self):
        captured = {}

        def record(launcher, stdin='', **_):
            captured['launcher'] = launcher
            captured['stdin'] = stdin
            return SimpleNamespace(return_code=0, stdout='', stderr='')

        await synthetic_environment(record).exec(
            'true', cwd='/workspace', timeout_sec=5
        )

        script = captured['stdin']
        self.assertEqual(
            captured['launcher'],
            f'head -c {len(script.encode())} | timeout -s KILL 5 sh',
        )
        lines = script.splitlines()
        self.assertEqual(lines[0], 'cd /workspace || exit')
        self.assertEqual(lines[-1], 'exec bash -c true')

    async def test_timeout_uses_the_original_path_before_configured_values_apply(self):
        captured = {}

        def record(launcher, stdin='', **_):
            captured['launcher'] = launcher
            captured['stdin'] = stdin
            return SimpleNamespace(return_code=0, stdout='', stderr='')

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            configured = root / 'configured'
            configured.mkdir()
            bash = configured / 'bash'
            bash.write_text('#!/bin/sh\nprintf configured-bash\n')
            bash.chmod(0o755)
            timeout = root / 'timeout'
            timeout.write_text('#!/bin/sh\nshift 3\nexec "$@"\n')
            timeout.chmod(0o755)

            await synthetic_environment(record).exec(
                'ignored', env={'PATH': str(configured)}, timeout_sec=5
            )

            child = subprocess.run(
                ['/bin/sh', '-c', captured['launcher']],
                input=captured['stdin'],
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, 'PATH': f'{root}:/usr/bin:/bin'},
            )

        self.assertEqual(child.returncode, 0, child.stderr)
        self.assertEqual(child.stdout, 'configured-bash')
        self.assertEqual(child.stderr, '')

    async def test_missing_cwd_stops_before_the_command_runs(self):
        captured = {}

        def record(launcher, stdin='', **_):
            captured['launcher'] = launcher
            captured['stdin'] = stdin
            return SimpleNamespace(return_code=0, stdout='', stderr='')

        with tempfile.TemporaryDirectory() as directory:
            missing = Path(directory) / 'missing'
            await synthetic_environment(record).exec('printf ran', cwd=str(missing))
            child = subprocess.run(
                ['/bin/sh', '-c', captured['launcher']],
                input=captured['stdin'],
                capture_output=True,
                text=True,
                check=False,
            )

        self.assertNotEqual(child.returncode, 0)
        self.assertEqual(child.stdout, '')


if __name__ == '__main__':
    unittest.main()
