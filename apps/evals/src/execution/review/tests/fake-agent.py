"""External backend fixture: require explicit API credentials and simulate terminal paths."""

import asyncio
import os
from pathlib import Path
from types import SimpleNamespace


class Backend:
    async def __aenter__(self):
        if os.environ['FIXTURE_MODE'] == 'startup-timeout':
            raise TimeoutError()
        assert os.environ.get('OPENAI_API_KEY') == 'fixture-only-key'
        assert not os.environ.get('CODEX_AUTH_JSON')
        assert not Path('/credentials').exists()
        return self

    async def __aexit__(self, *_args):
        Path('/review/backend-cleaned').write_text('yes')

    async def run(self, prompt, schema, label):
        assert prompt and schema and label == 'review'
        mode = os.environ['FIXTURE_MODE']
        if mode == 'cancelled':
            raise asyncio.CancelledError()
        if mode == 'error':
            raise RuntimeError('Controlled backend error')
        return SimpleNamespace(timed_out=False, error=None, output='{}', usage={}, logs=[])


def get_agent(*_args, **_kwargs):
    return Backend()
