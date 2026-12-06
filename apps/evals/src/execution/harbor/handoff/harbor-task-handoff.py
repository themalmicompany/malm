"""Pinned Harbor step handoff and correlated host admission; no model work on the event reader."""
import asyncio
import json
import os
import stat
import sys
import uuid
from pathlib import Path

INTERRUPTED_CAPTURE_SECONDS = 20
TRAJECTORY_BYTES = 1024 * 1024


def owned_directory(path):
    descriptor = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            if os.fstat(descriptor).st_uid not in {0, os.geteuid()}:
                raise ValueError('Interrupted evidence ancestor has foreign ownership')
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def archive_interrupted_trajectory(directory, name='trajectory.json'):
    if name not in ('trajectory.json', 'opencode-session.json'):
        raise ValueError('Unsupported interrupted evidence file')
    root = Path(directory)
    if not root.is_absolute() or root.resolve() != root:
        raise ValueError('Interrupted task evidence path is not canonical')
    source = owned_directory(root / 'agent')
    target = None
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
        with os.fdopen(descriptor, 'rb') as original:
            before = os.fstat(original.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.geteuid() or before.st_size > TRAJECTORY_BYTES:
                raise ValueError('Interrupted task trajectory is not a bounded owned regular file')
            body = original.read(TRAJECTORY_BYTES + 1)
            after = os.fstat(original.fileno())
            if len(body) != before.st_size or (before.st_size, before.st_ino, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_ino, after.st_mtime_ns, after.st_ctime_ns):
                raise ValueError('Interrupted task trajectory changed during capture')
        value = json.loads(body.decode('utf-8'))
        if not isinstance(value, dict):
            raise ValueError('Interrupted evidence is not JSON object data')
        if name == 'trajectory.json' and (not str(value.get('schema_version', '')).startswith('ATIF-') or not isinstance(value.get('steps'), list)):
            raise ValueError('Interrupted task trajectory is not recorded ATIF JSON')
        if name == 'opencode-session.json' and (not isinstance(value.get('info'), dict) or not isinstance(value.get('messages'), list)):
            raise ValueError('Interrupted OpenCode session export is invalid')
        target = owned_directory(root / 'steps' / 'task' / 'agent')
        # A killed helper leaves its exclusive reservation/partial file as evidence.
        reserved = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=target)
        try:
            os.fsync(reserved)
        finally:
            os.close(reserved)
        temporary = f'.{name}-{uuid.uuid4()}.pending'
        descriptor = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=target)
        with os.fdopen(descriptor, 'wb') as output:
            output.write(body)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, name, src_dir_fd=target, dst_dir_fd=target)
        os.fsync(target)
    finally:
        os.close(source)
        if target is not None:
            os.close(target)


async def capture_interrupted_task(trial, step_result, bridge):
    execution = step_result.agent_execution
    if execution is None or execution.finished_at is None:
        return
    capture = getattr(trial.agent, 'capture_interrupted_context', None)
    if capture:
        await capture(trial.agent_environment)
    else:
        await trial._sync_agent_output(step_result)
    process = await asyncio.create_subprocess_exec(
        sys.executable, str(Path(__file__).resolve()), '--archive-interrupted-task', str(trial.paths.trial_dir),
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        if await process.wait() != 0:
            raise RuntimeError('Interrupted task evidence archival failed')
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    await bridge.request({
        'event': 'task_evidence_ready', 'harbor_trial_id': str(trial.id),
        'timestamp': trial._now().isoformat().replace('+00:00', 'Z'),
        'outcome': 'cancelled', 'step_result': step_result.model_dump(mode='json'),
    }, wait_on_cancel=False)


class HostBridge:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self.pending = {}
        self.writes = asyncio.Lock()
        self.receiver = asyncio.create_task(self.receive())

    async def receive(self):
        try:
            while line := await self.reader.readline():
                reply = json.loads(line)
                future = self.pending.get(reply['request_id'])
                if future and not future.done():
                    if reply.get('error'):
                        future.set_exception(RuntimeError(reply['error']))
                    else:
                        future.set_result(reply)
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RuntimeError('Malm lifecycle channel closed'))

    async def request(self, message, *, wait_on_cancel=True):
        request_id = str(uuid.uuid4())
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            async with self.writes:
                self.writer.write((json.dumps({**message, 'request_id': request_id}) + '\n').encode())
                await self.writer.drain()
            try:
                return await asyncio.shield(future)
            except asyncio.CancelledError:
                if message['event'] == 'model_admit':
                    await self.request({'event': 'model_cancel', 'admission_id': request_id,
                                        'harbor_trial_id': message['harbor_trial_id']})
                    await asyncio.gather(future, return_exceptions=True)
                elif wait_on_cancel:
                    await future
                else:
                    future.cancel()
                raise
        finally:
            self.pending.pop(request_id, None)

    async def close(self):
        self.writer.close()
        await self.writer.wait_closed()
        await self.receiver


def install_task_handoff(bridge):
    from harbor.trial.multi_step import MultiStepTrial

    original_agent = MultiStepTrial._run_step_agent
    original_step = MultiStepTrial._run_step

    async def run_agent(trial, step, step_result, **kwargs):
        admission = await bridge.request({'event': 'model_admit', 'harbor_trial_id': str(trial.id),
                                          'phase': step.name})
        try:
            await original_agent(trial, step, step_result, **kwargs)
        finally:
            release = asyncio.create_task(bridge.request({
                'event': 'model_release', 'harbor_trial_id': str(trial.id),
                'admission_id': admission['admission_id'],
            }))
            try:
                await asyncio.shield(release)
            except asyncio.CancelledError:
                await release
                raise

    async def run_step(trial, step, step_result, **kwargs):
        try:
            await original_step(trial, step, step_result, **kwargs)
        except asyncio.CancelledError:
            if step.name == 'task':
                capture = asyncio.create_task(capture_interrupted_task(trial, step_result, bridge))
                try:
                    await asyncio.wait_for(asyncio.shield(capture), INTERRUPTED_CAPTURE_SECONDS)
                except (OSError, ValueError, KeyError, TypeError, RuntimeError, TimeoutError, asyncio.CancelledError) as error:
                    trial.logger.warning('Interrupted task evidence capture failed (%s)', type(error).__name__)
                    capture.cancel()
                    await asyncio.gather(capture, return_exceptions=True)
            raise
        if step.name == 'task':
            await bridge.request({
                'event': 'task_evidence_ready', 'harbor_trial_id': str(trial.id),
                'timestamp': trial._now().isoformat().replace('+00:00', 'Z'),
                'outcome': 'failed' if step_result.exception_info else 'completed',
                'step_result': step_result.model_dump(mode='json'),
            })

    MultiStepTrial._run_step_agent = run_agent
    MultiStepTrial._run_step = run_step


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] != '--archive-interrupted-task':
        raise SystemExit(2)
    archive_interrupted_trajectory(sys.argv[2])
    try:
        archive_interrupted_trajectory(sys.argv[2], 'opencode-session.json')
    except FileNotFoundError:
        pass
