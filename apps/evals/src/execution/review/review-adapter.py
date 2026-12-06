"""Run one Rewardkit agent attempt; credentials never enter the response protocol."""

import asyncio
import json
import os
import signal
from pathlib import Path

from rewardkit.agents import get_agent
from rewardkit.models import AgentJudge


class MalmAgentReview(AgentJudge):
    # RewardKit forwards this value to asyncio.wait_for, which accepts None.
    timeout: int | None = None


def configure_forwarded_codex(backend):
    base = os.environ.get('MALM_MODEL_BASE_URL')
    if not base:
        return
    if not backend.codex_home or not backend.env.get('CODEX_API_KEY'):
        raise RuntimeError('Forwarded Codex reviewer requires its assigned nonce')
    config = backend.codex_home / 'config.toml'
    existing = config.read_text() if config.exists() else ''
    config.write_text('model_provider = "malm"\nweb_search = "disabled"\n' + existing + '\n' +
                     '[model_providers.malm]\nname = "Malm model gateway"\n' +
                     'base_url = ' + json.dumps(base.rstrip('/') + '/v1') + '\n' +
                     'env_key = "CODEX_API_KEY"\nwire_api = "responses"\nsupports_websockets = false\n' +
                     'request_max_retries = 0\nstream_max_retries = 0\n')
    config.chmod(0o600)


async def main():
    request = json.loads(Path('/request/request.json').read_text())
    if request['agent'] == 'opencode':
        from opencode_backend import OpenCodeBackend
        from rewardkit.agents import register_agent
        register_agent(OpenCodeBackend)
    Path('/review/home/.claude').mkdir(parents=True, exist_ok=True)
    # Native tools are used noninteractively inside the external container boundary.
    Path('/review/home/.claude/settings.json').write_text(json.dumps({
        'permissions': {'allow': ['Read', 'Glob', 'Grep', 'Bash']},
    }))
    reviewer = MalmAgentReview(agent=request['agent'], model=request['model'], version=request['version'],
                           reasoning_effort=request.get('reasoning_effort'))
    backend = get_agent(reviewer, cwd='/review')
    result = {'status': 'error', 'output': '', 'usage': {}, 'logs': [], 'error': None}
    stage = 'backend startup'
    try:
        async with backend:
            if request['agent'] == 'codex':
                configure_forwarded_codex(backend)
            stage = 'model execution'
            attempt = await backend.run(request['prompt'], request['schema'], 'review')
            result = {
                'status': 'timed_out' if attempt.timed_out else 'error' if attempt.error else 'completed',
                'output': attempt.output,
                'usage': attempt.usage,
                'logs': attempt.logs,
                'error': 'Reviewer timed out' if attempt.timed_out else str(attempt.error) if attempt.error else None,
            }
    except asyncio.CancelledError:
        result.update(status='cancelled', error='Reviewer was cancelled')
    except TimeoutError as error:
        result.update(status='timed_out',
                      error=f'{type(error).__name__} during {stage}: {str(error) or "no exception message"}')
    except Exception as error:
        result.update(status='error',
                      error=f'{type(error).__name__} during {stage}: {str(error) or "no exception message"}')
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    task = loop.create_task(main())
    for event in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(event, task.cancel)
    try:
        loop.run_until_complete(task)
    finally:
        loop.close()
