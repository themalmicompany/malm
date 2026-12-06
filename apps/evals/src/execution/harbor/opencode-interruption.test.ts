import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

test('interrupted native exports retain pending tool calls without inventing their output', () => {
  const output = execFileSync(
    'python3',
    [
      '-B',
      '-c',
      `import asyncio, copy, importlib.util, json, sys, types, tempfile, pathlib, os, shlex, shutil
for name, symbol in [('opencode', 'OpenCode'), ('codex', 'Codex'), ('claude_code', 'ClaudeCode')]:
    module = types.ModuleType('harbor.agents.installed.' + name)
    setattr(module, symbol, type(symbol, (), {}))
    sys.modules[module.__name__] = module
module = types.ModuleType('harbor.models.trajectories.trajectory')
class RecordedTrajectory(dict):
    def to_json_dict(self): return dict(self)
module.Trajectory = type('Trajectory', (), {'model_validate': staticmethod(RecordedTrajectory)})
sys.modules[module.__name__] = module
spec = importlib.util.spec_from_file_location('agents', sys.argv[1])
agents = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agents)
snapshot = json.load(sys.stdin)
def convert(value):
    return agents.interrupted_opencode_trajectory(value, 'ses_owned', 'deepseek/deepseek-flash', '1.19.4', 'a' * 64)
denied = []
for kind in ['session', 'model', 'part', 'duplicate', 'status', 'reasoning_only']:
    value = copy.deepcopy(snapshot)
    if kind == 'session': value['info']['id'] = 'ses_other'
    elif kind == 'model': value['messages'][1]['info']['modelID'] = 'other'
    elif kind == 'part': value['messages'][1]['parts'][0]['messageID'] = 'other'
    elif kind == 'duplicate': value['messages'][1]['parts'] *= 2
    elif kind == 'status': value['messages'][1]['parts'][0]['state']['status'] = 'unknown'
    else: value['messages'][1]['parts'] = [{'sessionID': 'ses_owned', 'messageID': 'assistant', 'type': 'reasoning', 'text': 'private reasoning'}]
    try: convert(value)
    except (ValueError, KeyError, TypeError): denied.append(kind)
files_denied = []
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    source = root / 'valid.json'
    source.write_bytes(b'{}')
    assert agents.read_interrupted_output(source) == b'{}'
    (root / 'link').symlink_to(source)
    (root / 'oversized').write_bytes(b'x' * (1024 * 1024 + 1))
    os.mkfifo(root / 'fifo')
    os.link(source, root / 'hardlink')
    for name in ['link', 'oversized', 'fifo', 'hardlink']:
        try: agents.read_interrupted_output(root / name)
        except (ValueError, OSError): files_denied.append(name)
async def bound_capture():
    with tempfile.TemporaryDirectory() as directory:
        root = pathlib.Path(directory)
        (root / 'opencode.txt').write_text(json.dumps({'sessionID': 'ses_owned'}) + '\\n')
        class BoundEnvironment:
            async def download_file(self, source, destination):
                shutil.copyfile(root / pathlib.Path(source).name, destination)
        agent = object.__new__(agents.PreinstalledOpenCode)
        agent.logs_dir, agent.model_name = root, 'deepseek/deepseek-flash'
        agent.version = lambda: '1.19.4'
        async def export(environment, command, **kwargs):
            target = shlex.split(command)[-1]
            assert target.startswith('/logs/agent/')
            (root / pathlib.Path(target).name).write_text(json.dumps(snapshot))
            return types.SimpleNamespace(return_code=0)
        agent.exec_as_agent = export
        await agent.capture_interrupted_context(BoundEnvironment())
        recorded = json.loads((root / 'trajectory.json').read_text())
        assert json.loads((root / 'opencode-session.json').read_text()) == snapshot
        assert recorded['steps'][1]['tool_calls'][0]['extra']['native_status'] == 'running'
        assert 'observation' not in recorded['steps'][1]
        assert (root / 'trajectory.json').stat().st_mode & 0o777 == 0o600
        try:
            await agent.capture_interrupted_context(BoundEnvironment())
        except FileExistsError:
            return 'captured_once_without_overwriting'
        raise AssertionError('Existing canonical evidence was overwritten')
print(json.dumps({'trajectory': convert(snapshot), 'denied': denied, 'files_denied': files_denied,
                  'bound_capture': asyncio.run(bound_capture())}))`,
      resolve('apps/evals/src/execution/harbor/harbor-agents.py'),
    ],
    {
      encoding: 'utf8',
      input: JSON.stringify({
        info: { id: 'ses_owned' },
        messages: [
          {
            info: { id: 'user', sessionID: 'ses_owned', role: 'user' },
            parts: [{ sessionID: 'ses_owned', messageID: 'user', type: 'text', text: 'Wait.' }],
          },
          {
            info: {
              id: 'assistant',
              sessionID: 'ses_owned',
              role: 'assistant',
              providerID: 'deepseek',
              modelID: 'deepseek-flash',
            },
            parts: [
              {
                sessionID: 'ses_owned',
                messageID: 'assistant',
                type: 'tool',
                tool: 'bash',
                callID: 'call_owned',
                state: { status: 'running', input: { command: 'sleep 60' }, output: 'unfinished' },
              },
            ],
          },
        ],
      }),
    },
  );
  expect(JSON.parse(output)).toStrictEqual({
    trajectory: {
      schema_version: 'ATIF-v1.7',
      session_id: 'ses_owned',
      agent: { name: 'opencode', version: '1.19.4', model_name: 'deepseek/deepseek-flash' },
      steps: [
        { step_id: 1, source: 'user', message: 'Wait.', extra: { native_message_id: 'user' } },
        {
          step_id: 2,
          source: 'agent',
          message: '',
          extra: { native_message_id: 'assistant' },
          tool_calls: [
            {
              tool_call_id: 'call_owned',
              function_name: 'bash',
              arguments: { command: 'sleep 60' },
              extra: { native_status: 'running' },
            },
          ],
        },
      ],
      extra: {
        interrupted: true,
        native_export: 'opencode-session.json',
        native_export_sha256: 'a'.repeat(64),
      },
    },
    denied: ['session', 'model', 'part', 'duplicate', 'status', 'reasoning_only'],
    files_denied: ['link', 'oversized', 'fifo', 'hardlink'],
    bound_capture: 'captured_once_without_overwriting',
  });
});
