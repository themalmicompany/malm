"""Flow: Harbor collects a trial workspace through the Kubernetes directory download."""

import asyncio
import json
import logging
import os
import subprocess
import tempfile
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

from harbor.environments.base import ExecResult
from harbor.models.trial.config import ArtifactConfig
from harbor.trial.artifact_handler import ArtifactHandler

spec = spec_from_file_location(
    'kubernetes_workspace_download',
    Path(__file__).parent.parent / 'harbor-kubernetes-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)


def local_trial():
    """A trial environment whose pod commands run against the local filesystem."""
    environment = object.__new__(module.KubernetesEnvironment)

    def execute(command, stdin='', stdin_file=None, stdout_file=None, **_kwargs):
        result = subprocess.run(
            ['/bin/sh', '-c', command],
            input=None if stdin_file else stdin.encode(),
            stdin=stdin_file,
            stdout=stdout_file or subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        return ExecResult(stdout=None, stderr=None, return_code=result.returncode)

    environment._execute = execute
    return environment


def collect(environment, source, root):
    """Run Harbor's artifact collection for one workspace and return its manifest entry."""
    handler = ArtifactHandler(
        artifacts=[ArtifactConfig(source=source, destination='workspace')],
        logger=logging.getLogger('workspace-download-test'),
    )
    artifacts = Path(root, 'artifacts')
    asyncio.run(
        handler.download_artifacts(
            environment, artifacts, source_artifacts_dir=str(Path(root, 'empty'))
        )
    )
    entries = json.loads((artifacts / 'manifest.json').read_text())
    return next(e for e in entries if e['source'] == source), artifacts / 'workspace'


def tree(path):
    return sorted(
        (str(p.relative_to(path)), 'link' if p.is_symlink() else p.read_text() if p.is_file() else 'dir')
        for p in path.rglob('*')
    )


class WorkspaceDownloadTest(unittest.TestCase):
    def test_symlinks_are_skipped_and_files_are_retained(self):
        with tempfile.TemporaryDirectory() as root:
            Path(root, 'empty').mkdir()
            Path(root, 'outside.txt').write_text('host secret')
            workspace = Path(root, 'pod', 'workspace')
            Path(workspace, '.agents', 'skills', 'eval').mkdir(parents=True)
            Path(workspace, '.agents', 'skills', 'eval', 'SKILL.md').write_text('skill')
            Path(workspace, 'report.md').write_text('agent output')
            Path(workspace, '.claude').mkdir()
            os.symlink('../.agents/skills', Path(workspace, '.claude', 'skills'))
            os.symlink('report.md', Path(workspace, 'latest.md'))
            os.symlink(Path(root, 'outside.txt'), Path(workspace, 'escape.txt'))
            os.symlink(root, Path(workspace, 'escape-dir'))

            entry, target = collect(local_trial(), str(workspace), root)

            self.assertEqual(
                entry,
                {
                    'source': str(workspace),
                    'destination': 'artifacts/workspace',
                    'type': 'directory',
                    'status': 'ok',
                    'service': None,
                },
            )
            self.assertEqual(
                tree(target),
                [
                    ('.agents', 'dir'),
                    ('.agents/skills', 'dir'),
                    ('.agents/skills/eval', 'dir'),
                    ('.agents/skills/eval/SKILL.md', 'skill'),
                    ('.claude', 'dir'),
                    ('report.md', 'agent output'),
                ],
            )
            self.assertEqual(
                json.loads(Path(f'{target}.skipped.json').read_text()),
                ['.claude/skills', 'escape-dir', 'escape.txt', 'latest.md'],
            )

    def test_a_copy_without_skipped_entries_has_no_skip_record(self):
        with tempfile.TemporaryDirectory() as root:
            Path(root, 'empty').mkdir()
            workspace = Path(root, 'pod', 'workspace')
            workspace.mkdir(parents=True)
            Path(workspace, 'report.md').write_text('agent output')
            Path(root, 'artifacts').mkdir()
            Path(root, 'artifacts', 'workspace.skipped.json').write_text('["stale"]')

            entry, target = collect(local_trial(), str(workspace), root)

            self.assertEqual(entry['status'], 'ok')
            self.assertEqual(tree(target), [('report.md', 'agent output')])
            self.assertFalse(Path(f'{target}.skipped.json').exists())

    def test_a_failed_download_is_not_reported_ok(self):
        with tempfile.TemporaryDirectory() as root:
            Path(root, 'empty').mkdir()

            entry, target = collect(local_trial(), str(Path(root, 'missing')), root)

            self.assertEqual(entry['status'], 'failed')
            self.assertEqual(tree(target), [])

    def test_a_workspace_it_cannot_fully_copy_is_not_reported_ok(self):
        with tempfile.TemporaryDirectory() as root:
            Path(root, 'empty').mkdir()
            workspace = Path(root, 'pod', 'workspace')
            workspace.mkdir(parents=True)
            Path(workspace, 'a.txt').write_text('shared')
            os.link(Path(workspace, 'a.txt'), Path(workspace, 'b.txt'))

            entry, _target = collect(local_trial(), str(workspace), root)

            self.assertEqual(entry['status'], 'failed')


if __name__ == '__main__':
    unittest.main()
