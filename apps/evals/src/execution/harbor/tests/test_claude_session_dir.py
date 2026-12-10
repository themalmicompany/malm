import asyncio
import json
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from harbor.models.agent.context import AgentContext

spec = spec_from_file_location('agents', Path(__file__).parent.parent / 'harbor-agents.py')
module = module_from_spec(spec)
spec.loader.exec_module(module)


def write_session(logs_dir, project, text):
    directory = logs_dir / 'sessions' / 'projects' / project
    directory.mkdir(parents=True)
    events = [
        {'type': 'user', 'sessionId': project, 'timestamp': '2026-12-10T11:00:00Z',
         'message': {'role': 'user', 'content': text}},
        {'type': 'assistant', 'sessionId': project, 'timestamp': '2026-12-10T11:00:01Z',
         'message': {'role': 'assistant', 'model': 'claude-sonnet-5-5',
                     'content': [{'type': 'text', 'text': f'done: {text}'}]}},
    ]
    (directory / f'{project}.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in events))


class ClaudeSessionDirectoryTest(unittest.TestCase):
    def run_agent(self, logs_dir, workdir):
        agent = module.DirectClaudeCode(logs_dir=logs_dir, model_name='claude-sonnet-5-5')
        environment = SimpleNamespace(task_env_config=SimpleNamespace(workdir=workdir))
        with patch.object(module.ClaudeCode, 'run', new_callable=AsyncMock):
            asyncio.run(agent.run('task', environment, AgentContext()))
        agent.populate_context_post_run(AgentContext())
        path = logs_dir / 'trajectory.json'
        return json.loads(path.read_text()) if path.exists() else None

    def test_a_nested_claude_session_does_not_hide_the_task_session(self):
        with TemporaryDirectory() as directory:
            logs_dir = Path(directory)
            write_session(logs_dir, '-workspace', 'task prompt')
            write_session(logs_dir, '-tmp-cfgwork', 'nested prompt')
            trajectory = self.run_agent(logs_dir, '/workspace')
        self.assertIsNotNone(trajectory)
        self.assertEqual(trajectory['steps'][0]['message'], 'task prompt')

    def test_several_sessions_without_one_for_the_workdir_defer_to_harbor(self):
        with TemporaryDirectory() as directory:
            logs_dir = Path(directory)
            write_session(logs_dir, '-tmp-a', 'a')
            write_session(logs_dir, '-tmp-b', 'b')
            self.assertIsNone(self.run_agent(logs_dir, '/workspace'))


if __name__ == '__main__':
    unittest.main()
