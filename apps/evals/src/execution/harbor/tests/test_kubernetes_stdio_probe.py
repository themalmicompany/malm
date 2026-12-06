import json
import shlex
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

spec = spec_from_file_location(
    'kubernetes_environment',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

PROBE = {'command': 'inventory-mcp', 'args': ['--stdio', '--label', 'two words']}
SECRET = 'synthetic-credential-value'
DISCOVERY = {'tools': [{'name': 'read'}, {'name': 'write', 'description': 'ignored'}]}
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


def probe_command():
    return shlex.join(
        [
            'node',
            '/opt/malm/mcp-readiness-check/inspect-stdio.mjs',
            PROBE['command'],
            *PROBE['args'],
        ]
    )


def synthetic_environment(record, trial_dir, probe=PROBE):
    environment = object.__new__(module.KubernetesEnvironment)
    environment.runtime = {}
    environment.stdio_probe = probe
    environment.candidate_environment = {'MCP_TOKEN': SECRET}
    environment.trial_paths = SimpleNamespace(trial_dir=Path(trial_dir))
    environment._start = lambda cancelled: True
    environment._resolve_user = lambda user: user
    environment._merge_env = lambda env: env or {}
    environment._output_callback = lambda: None
    environment._execute = record
    return environment


class KubernetesStdioProbeTest(unittest.IsolatedAsyncioTestCase):
    async def test_success_records_only_the_tool_count_and_hides_the_credential(self):
        captured = {}

        def record(launcher, stdin='', **_):
            captured['launcher'] = launcher
            captured['stdin'] = stdin
            return SimpleNamespace(
                return_code=0, stdout=json.dumps(DISCOVERY), stderr=''
            )

        with TemporaryDirectory() as directory:
            await synthetic_environment(record, directory).start(force_build=False)
            receipt = json.loads((Path(directory) / 'stdio-readiness.json').read_text())

        script = captured['stdin']
        self.assertEqual(
            captured['launcher'],
            f'head -c {len(script.encode())} | timeout -s KILL 30 sh',
        )
        self.assertNotIn(SECRET, captured['launcher'])
        self.assertEqual(
            script.splitlines(),
            [
                f'export MCP_TOKEN={shlex.quote(SECRET)}',
                f'exec bash -c {shlex.quote(probe_command())}',
            ],
        )
        self.assertNotIn(SECRET, script.splitlines()[-1])
        self.assertEqual(receipt, {'version': 1, 'checked': True, 'tools': 2})

    async def test_nonzero_exit_stops_before_the_agent(self):
        def record(launcher, stdin='', **_):
            return SimpleNamespace(return_code=1, stdout='', stderr='')

        with TemporaryDirectory() as directory:
            with self.assertRaises(module.ReadinessFailure) as raised:
                await synthetic_environment(record, directory).start(force_build=False)
            self.assertFalse((Path(directory) / 'stdio-readiness.json').exists())

        self.assertEqual(
            str(raised.exception),
            'Authenticated stdio MCP discovery failed before model calls. '
            'Replace or authorize the pinned connection, refresh the pin, '
            'and start a new evaluation.',
        )

    async def test_timeout_exit_stops_before_the_agent(self):
        captured = {}

        def record(launcher, stdin='', **_):
            captured['launcher'] = launcher
            return SimpleNamespace(return_code=137, stdout='', stderr='')

        with TemporaryDirectory() as directory:
            with self.assertRaises(module.ReadinessFailure):
                await synthetic_environment(record, directory).start(force_build=False)
            self.assertFalse((Path(directory) / 'stdio-readiness.json').exists())

        self.assertIn('timeout -s KILL 30 sh', captured['launcher'])

    async def test_malformed_discovery_is_a_readiness_failure(self):
        def record(launcher, stdin='', **_):
            return SimpleNamespace(return_code=0, stdout='not json', stderr='')

        with TemporaryDirectory() as directory:
            with self.assertRaisesRegex(
                module.ReadinessFailure, 'returned no usable tool list'
            ):
                await synthetic_environment(record, directory).start(force_build=False)
            self.assertFalse((Path(directory) / 'stdio-readiness.json').exists())

    async def test_missing_or_non_integer_tools_are_readiness_failures(self):
        for output in (
            json.dumps({}),
            json.dumps({'tools': 2}),
            json.dumps({'tools': 'two'}),
            json.dumps({'tools': [{'name': 'read'}, 5]}),
            json.dumps({'tools': [{'name': ''}]}),
            json.dumps({'tools': [{'description': 'no name'}]}),
        ):
            with self.subTest(stdout=output), TemporaryDirectory() as directory:

                def record(launcher, stdin='', **_):
                    return SimpleNamespace(return_code=0, stdout=output, stderr='')

                with self.assertRaisesRegex(
                    module.ReadinessFailure, 'returned no usable tool list'
                ):
                    await synthetic_environment(record, directory).start(
                        force_build=False
                    )
                self.assertFalse((Path(directory) / 'stdio-readiness.json').exists())

    async def test_cancelled_placement_skips_the_probe(self):
        calls = []

        def record(*args, **kwargs):
            calls.append((args, kwargs))
            raise AssertionError('The probe must not run after a cancelled placement.')

        with TemporaryDirectory() as directory:
            environment = synthetic_environment(record, directory)
            environment._start = lambda cancelled: False
            await environment.start(force_build=False)
            self.assertFalse((Path(directory) / 'stdio-readiness.json').exists())

        self.assertEqual(calls, [])

    def test_readiness_failure_keeps_its_specific_reason_only(self):
        failure = module.ReadinessFailure(
            'Authenticated stdio MCP discovery failed before model calls.'
        )
        self.assertIsInstance(failure, RuntimeError)
        self.assertFalse(hasattr(failure, 'stage'))
        self.assertFalse(hasattr(failure, 'code'))
        self.assertEqual(
            str(failure),
            'Authenticated stdio MCP discovery failed before model calls.',
        )

    def test_constructor_rejects_malformed_probes(self):
        for stdio_probe in (
            {'command': '', 'args': []},
            {'command': 'inventory-mcp'},
            {'command': 'inventory-mcp', 'args': [1]},
            {'command': 'inventory-mcp', 'args': [], 'extra': True},
            'inventory-mcp',
        ):
            with self.subTest(stdio_probe=stdio_probe):
                with self.assertRaises(ValueError):
                    initialise(stdio_probe=stdio_probe)

    def test_constructor_rejects_a_reviewer_probe(self):
        with self.assertRaisesRegex(
            ValueError, 'Reviewers cannot run a candidate stdio probe'
        ):
            initialise(
                purpose='reviewer',
                resources=REVIEWER_RESOURCES,
                stdio_probe=PROBE,
            )


if __name__ == '__main__':
    unittest.main()
