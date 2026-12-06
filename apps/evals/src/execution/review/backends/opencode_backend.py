"""Rewardkit backend using OpenCode's native tools and a schema-bound submission tool."""

import asyncio
import contextlib
import json
import os
import signal
import shutil
import urllib.request
from pathlib import Path

from rewardkit.agents import AgentAttempt, AgentBackend


# Custom tools are not decoded against their `args` schema by the pinned client, so validate
# every submission here. A rejected call is a failed tool part, which the submission collector
# below already ignores, and the model may correct it in the same session.
SUBMIT_REVIEW_TOOL = r'''
import { readFileSync } from "node:fs";
import { z } from "/opt/malm/reviewer-tools/node_modules/zod/index.js";
const schema = z.fromJSONSchema(JSON.parse(readFileSync("/request/request.json", "utf8")).schema);
export default {
  description: "Submit the final structured result after reviewing the assigned task. If it returns an error, fix the listed fields and call it again. Stop after one successful submission.",
  args: schema.shape,
  async execute(args) {
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
      throw new Error(`Invalid submission:\n${issues.join("\n")}\nFix these fields and call submit_review again.`);
    }
    return "Final result recorded. Stop after this submission.";
  },
};
'''


class OpenCodeBackend(AgentBackend):
    name = 'opencode'

    def __init__(self, reviewer, cwd):
        super().__init__(reviewer, cwd)
        self.process = None
        self.session = None
        self.logs = Path('/review/logs')
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(self, method, path, body=None, timeout=5):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request('http://127.0.0.1:4096' + path, data=data,
                                         headers={'Content-Type': 'application/json'}, method=method)
        try:
            with self.opener.open(request, timeout=timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            detail = error.read(65536).decode(errors='replace')
            raise RuntimeError(f'OpenCode HTTP {error.code}: {detail}') from error

    async def __aenter__(self):
        self.logs.mkdir(parents=True, exist_ok=True)
        provider, model = self.judge.model.split('/', 1)
        tools = Path('/review/.opencode/tools')
        tools.mkdir(parents=True, exist_ok=True)
        # Preinstalled, locked dependencies keep tool loading offline during reviewing.
        for directory in (tools.parent, Path('/review/home/.config/opencode')):
            directory.mkdir(parents=True, exist_ok=True)
            for name in ('package.json', 'package-lock.json'):
                shutil.copyfile(Path('/opt/malm/reviewer-tools') / name, directory / name)
            (directory / 'node_modules').symlink_to('/opt/malm/reviewer-tools/node_modules', target_is_directory=True)
        # Native format=json_schema is broken in the pinned client. Use its typed tool API.
        (tools / 'submit_review.ts').write_text(SUBMIT_REVIEW_TOOL)
        base_url = os.environ.get('MALM_MODEL_BASE_URL')
        model_config = {'name': model}
        if base_url and (provider, model) == ('deepseek', 'deepseek-flash'):
            model_config['options'] = {'thinking': {'type': 'disabled'}}
        config = {
            'autoupdate': False, 'share': 'disabled', 'plugin': [],
            'enabled_providers': [provider],
            'provider': {provider: {'models': {model: model_config}, **({'options': {'baseURL': base_url.rstrip('/') + '/v1'}} if base_url else {})}},
            'permission': {'*': 'deny', 'read': 'allow', 'glob': 'allow', 'grep': 'allow',
                           'bash': 'allow', 'external_directory': 'allow', 'submit_review': 'allow'},
        }
        environment = {**os.environ, 'OPENCODE_CONFIG_CONTENT': json.dumps(config),
                       'OPENCODE_DISABLE_MODELS_FETCH': 'true',
                       'OPENCODE_DISABLE_DEFAULT_PLUGINS': 'true',
                       'OPENCODE_DISABLE_AUTOUPDATE': 'true'}
        self.process_log = open(self.logs / 'opencode-server.log', 'wb')
        try:
            self.process = await asyncio.create_subprocess_exec(
                'opencode', '--print-logs', 'serve', '--hostname', '127.0.0.1', '--port', '4096',
                cwd=self.cwd, env=environment, stdout=self.process_log,
                stderr=asyncio.subprocess.STDOUT, start_new_session=True)
            while True:
                if self.process.returncode is not None:
                    raise RuntimeError('OpenCode server exited during startup; inspect its saved log')
                try:
                    health = await asyncio.to_thread(self.request, 'GET', '/global/health')
                    if health.get('healthy'):
                        if health.get('version') != self.judge.version:
                            raise ValueError('OpenCode server version differs from the pinned runtime')
                        break
                except (OSError, urllib.error.URLError):
                    await asyncio.sleep(0.2)
            return self
        except BaseException:
            await self.__aexit__(None, None, None)
            raise

    async def __aexit__(self, exc_type, exc, tb):
        if self.process:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.process.pid, signal.SIGKILL)
            await self.process.wait()
        self.process_log.close()

    async def run(self, prompt, schema, label):
        attempt = AgentAttempt()
        try:
            session = await asyncio.to_thread(self.request, 'POST', '/session', {})
            self.session = session['id']
            provider, model = self.judge.model.split('/', 1)
            body = {'model': {'providerID': provider, 'modelID': model},
                    'parts': [{'type': 'text', 'text': prompt +
                        '\nSubmit your final result by calling submit_review. Do not just print JSON. If the submission is rejected, fix the listed fields and call it again. Stop after one successful submission.'}]}
            response = await asyncio.to_thread(self.request, 'POST',
                f'/session/{self.session}/message', body, None)
            (self.logs / 'opencode-response.json').write_text(json.dumps(response))
            info = response['info']
            if info.get('error'):
                raise RuntimeError('OpenCode model request failed: ' + json.dumps(info['error']))
            messages = await asyncio.to_thread(self.request, 'GET', f'/session/{self.session}/message')
            submissions = [part['state']['input'] for message in messages
                for part in message.get('parts', [])
                if part.get('type') == 'tool' and part.get('tool') == 'submit_review'
                and part.get('state', {}).get('status') == 'completed']
            if len(submissions) != 1:
                rejected = [part['state'].get('error', '') for message in messages
                    for part in message.get('parts', [])
                    if part.get('type') == 'tool' and part.get('tool') == 'submit_review'
                    and part.get('state', {}).get('status') == 'error']
                if not submissions and rejected:
                    # Paths and schema messages only; the tool never echoes submitted values.
                    raise ValueError(f'OpenCode rejected {len(rejected)} submission(s) and none was corrected: '
                                     + str(rejected[-1])[:2000])
                if not submissions and info.get('finish') == 'length':
                    raise ValueError('OpenCode reached the model output limit before submitting a review.')
                raise ValueError('OpenCode must complete exactly one native result submission')
            attempt.output = json.dumps(submissions[0])
        except TimeoutError:
            attempt.timed_out = True
        except asyncio.CancelledError:
            raise
        except Exception as error:
            attempt.error = error
        finally:
            if self.session:
                try:
                    messages = await asyncio.to_thread(self.request, 'GET', f'/session/{self.session}/message')
                    (self.logs / 'opencode-messages.json').write_text(json.dumps(messages))
                    attempt.usage = self.usage(messages)
                except Exception:
                    attempt.warnings.append('OpenCode native session export was unavailable')
            attempt.logs = ['opencode-server.log', 'opencode-response.json', 'opencode-messages.json']
        return attempt

    def usage(self, messages):
        usage = {}
        for message in messages:
            info = message.get('info', {})
            if info.get('role') != 'assistant':
                continue
            tokens = info.get('tokens', {})
            cache = tokens.get('cache', {})
            fields = {'input_tokens': tokens.get('input'), 'output_tokens': tokens.get('output'),
                      'reasoning_output_tokens': tokens.get('reasoning'),
                      'cache_read_input_tokens': cache.get('read'),
                      'cache_creation_input_tokens': cache.get('write')}
            if all(isinstance(value, (int, float)) for value in fields.values()):
                # OpenCode separates cache input and reasoning output from its direct counts.
                fields['input_tokens'] += cache['read'] + cache['write']
                fields['output_tokens'] += tokens['reasoning']
                fields['total_tokens'] = fields['input_tokens'] + fields['output_tokens']
            else:
                usage['incomplete'] = True
            if not info.get('time', {}).get('completed'):
                usage['incomplete'] = True
            for name, value in fields.items():
                if isinstance(value, (int, float)):
                    usage[name] = usage.get(name, 0) + value
        if usage:
            usage['source'] = 'opencode_session'
        return usage
