import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { v4 as randomUUID } from 'uuid';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { parseJson } from '@malm/contracts';
import { analystResponseSchema } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { opencodeVersion } from '../../../agents/opencode/installation.ts';
import { buildAnalysisFacts } from '../../../results/analysis/input/facts.ts';
import { finalizeAnalysis } from '../../../results/analysis/input/validate.ts';
import { opencodeRetryMessagesSchema, opencodeRetryResultSchema } from './opencode-retry.schema.ts';

const execute = promisify(execFile);
// Run as the caller, like execute-review.ts, so cleanup can remove what the container wrote.
const user = `${String(process.getuid?.() ?? 1000)}:${String(process.getgid?.() ?? 1000)}`;
const image = process.env['MALM_OPENCODE_JUDGE_TEST_IMAGE'];

test.skipIf(!image)(
  'real OpenCode loads the shared-schema submission tool without a model call',
  async () => {
    expect.assert(image);
    const root = await mkdtemp(join(tmpdir(), 'review-opencode-protocol-'));
    const script = `
import asyncio, json
from rewardkit.agents import register_agent
from rewardkit.models import AgentJudge
from opencode_backend import OpenCodeBackend
register_agent(OpenCodeBackend)
async def main():
    schema = {'type':'object','properties':{'value':{'type':'string'}},'required':['value'],'additionalProperties':False}
    reviewer = AgentJudge(agent='opencode',model='deepseek/deepseek-v4-pro',version='${opencodeVersion}',timeout=30)
    async with OpenCodeBackend(reviewer,'/review') as backend:
        session = await asyncio.to_thread(backend.request,'POST','/session',{})
        await asyncio.to_thread(backend.request,'POST','/session/'+session['id']+'/message',{
            'model':{'providerID':'deepseek','modelID':'deepseek-v4-pro'},'noReply':True,
            'parts':[{'type':'text','text':'Store this protocol fixture without invoking the model.'}],
        })
        messages = await asyncio.to_thread(backend.request,'GET','/session/'+session['id']+'/message')
        tools = await asyncio.to_thread(backend.request,'GET','/experimental/tool?provider=deepseek&model=deepseek-v4-pro',None,20)
        submit = next(tool for tool in tools if tool['id']=='submit_review')
        print(json.dumps({'messages':len(messages),'role':messages[0]['info']['role'],'submission_schema':submit['parameters']}))
try:
    asyncio.run(main())
except TimeoutError as error:
    print(json.dumps({'startup_error':str(error)}))
`;
    try {
      await writeFile(join(root, 'probe.py'), script);
      await writeFile(
        join(root, 'request.json'),
        JSON.stringify({
          schema: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
            additionalProperties: false,
          },
        }),
      );
      const { stdout } = await execute(
        'docker',
        [
          'run',
          '--rm',
          '--user',
          user,
          '--network',
          'none',
          '--read-only',
          '--tmpfs',
          '/tmp',
          '--mount',
          `type=bind,src=${root},dst=/review`,
          '--mount',
          `type=bind,src=${root},dst=/request,readonly`,
          '--mount',
          `type=bind,src=${evaluationRuntimeFile('execution/review/backends/opencode_backend.py')},dst=/opt/malm/opencode_backend.py,readonly`,
          '--env',
          'DEEPSEEK_API_KEY=controlled-unused-fixture',
          '--env',
          'PYTHONPATH=/opt/malm',
          image,
          'python',
          '/review/probe.py',
        ],
        { timeout: 75000 },
      );
      expect(parseJson(stdout)).toStrictEqual({
        messages: 1,
        role: 'user',
        submission_schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  90000,
);

const retryFinding = {
  id: 'finding-1',
  title: 'The interface returns one value',
  observation: 'The task returned value 42.',
  significance: 'The assigned expectation asked for one value.',
  support: 'interaction',
  attribution: 'interface',
  trial_ids: [],
  evidence_ids: ['evidence-1'],
  fact_ids: [],
  limitations: [],
};
const retryResponse = { findings: [retryFinding], recommendations: [] };
const retryTooBig = {
  findings: [{ ...retryFinding, title: 'x'.repeat(81) }],
  recommendations: [],
};

const retryModel = `
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
const fixtures = JSON.parse(readFileSync(process.env.MALM_MODEL_FIXTURE, "utf8"));
let calls = 0;
const reply = (input) => {
  const history = JSON.stringify(input.messages.filter((message) => message.role === "tool"));
  if (history.includes("Final result recorded")) {
    return { message: { role: "assistant", content: "Submitted." }, finish: "stop" };
  }
  const argumentsText = JSON.stringify(
    history.includes("Invalid submission") || history.includes("Fix these fields")
      ? fixtures.valid
      : fixtures.invalid,
  );
  return {
    message: {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "fixture-submit-" + String(++calls),
          type: "function",
          function: { name: "submit_review", arguments: argumentsText },
        },
      ],
    },
    finish: "tool_calls",
  };
};
createServer((request, response) => {
  void (async () => {
    if (request.method === "GET" && request.url === "/health") {
      response.end("ready");
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += Buffer.from(chunk).toString("utf8");
    const input = JSON.parse(body);
    const { message, finish } = reply(input);
    if (!input.stream) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "fixture", object: "chat.completion", created: 1, model: input.model, choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.setHeader("content-type", "text/event-stream");
    const chunk = (delta, reason = null) => "data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: reason }] }) + "\\n\\n";
    response.write(chunk(finish === "stop" ? message : { role: "assistant", tool_calls: [{ index: 0, ...message.tool_calls[0] }] }));
    response.write(chunk({}, finish));
    response.end("data: [DONE]\\n\\n");
  })().catch((error) => response.writeHead(400).end(String(error)));
}).listen(8080, "0.0.0.0");
`;

test.skipIf(!image)(
  'an over-long finding is rejected in-session and only the corrected submission is accepted',
  async () => {
    expect.assert(image);
    const schema = z.toJSONSchema(analystResponseSchema, { target: 'draft-7' });
    const root = await mkdtemp(join(tmpdir(), 'review-opencode-retry-'));
    const network = `malm-review-retry-${randomUUID()}`;
    const model = `malm-review-retry-model-${randomUUID()}`;
    const driver = `
import asyncio, json
from pathlib import Path
from rewardkit.agents import register_agent
from rewardkit.models import AgentJudge
from opencode_backend import OpenCodeBackend
register_agent(OpenCodeBackend)
async def main():
    request = json.loads(Path("/request/request.json").read_text())
    reviewer = AgentJudge(agent="opencode", model="deepseek/deepseek-flash", version="${opencodeVersion}", timeout=180)
    async with OpenCodeBackend(reviewer, "/review") as backend:
        attempt = await backend.run("Return the analysis.", request["schema"], "review")
        print(json.dumps({"error": str(attempt.error) if attempt.error else None, "output": attempt.output}))
asyncio.run(main())
`;
    try {
      await mkdir(join(root, 'request'), { recursive: true });
      await writeFile(join(root, 'request/request.json'), JSON.stringify({ schema }));
      await writeFile(
        join(root, 'fixtures.json'),
        JSON.stringify({ invalid: retryTooBig, valid: retryResponse }),
      );
      await writeFile(join(root, 'model.mjs'), retryModel);
      await writeFile(join(root, 'driver.py'), driver);
      await execute('docker', ['network', 'create', network]);
      await execute('docker', [
        'run',
        '-d',
        '--name',
        model,
        '--network',
        network,
        '--mount',
        `type=bind,src=${root},dst=/mnt,readonly`,
        '--env',
        'MALM_MODEL_FIXTURE=/mnt/fixtures.json',
        image,
        'node',
        '/mnt/model.mjs',
      ]);
      for (let attempt = 0; ; attempt++) {
        try {
          await execute('docker', [
            'exec',
            model,
            'node',
            '-e',
            "fetch('http://127.0.0.1:8080/health').then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))",
          ]);
          break;
        } catch (error) {
          if (attempt >= 50) {
            throw error;
          }
          await delay(200);
        }
      }
      const { stdout } = await execute(
        'docker',
        [
          'run',
          '--rm',
          '--user',
          user,
          '--network',
          network,
          '--read-only',
          '--tmpfs',
          '/tmp',
          '--mount',
          `type=bind,src=${root},dst=/review`,
          '--mount',
          `type=bind,src=${join(root, 'request')},dst=/request,readonly`,
          '--mount',
          `type=bind,src=${evaluationRuntimeFile('execution/review/backends/opencode_backend.py')},dst=/opt/malm/opencode_backend.py,readonly`,
          '--env',
          `MALM_MODEL_BASE_URL=http://${model}:8080`,
          '--env',
          'DEEPSEEK_API_KEY=controlled-unused-fixture',
          '--env',
          'PYTHONPATH=/opt/malm',
          '--env',
          'PYTHONDONTWRITEBYTECODE=1',
          image,
          'python',
          '/review/driver.py',
        ],
        { timeout: 240000 },
      );
      const result = opencodeRetryResultSchema.parse(parseJson(stdout));
      expect(result.error).toBeNull();
      expect(JSON.parse(result.output)).toStrictEqual(retryResponse);
      const messages = opencodeRetryMessagesSchema.parse(
        parseJson(await readFile(join(root, 'logs/opencode-messages.json'), 'utf8')),
      );
      const submissions = messages
        .flatMap((message) => message.parts ?? [])
        .filter((part) => part.type === 'tool' && part.tool === 'submit_review');
      expect(submissions.map((part) => part.state?.status)).toStrictEqual(['error', 'completed']);
      expect(submissions[0]?.state?.error).toContain(
        'findings.0.title: Too big: expected string to have <=80 characters',
      );
      expect(submissions[0]?.state?.input).toStrictEqual(retryTooBig);
      expect(submissions[1]?.state?.input).toStrictEqual(retryResponse);
      const evidence = {
        id: 'evidence-1',
        trial_id: 'trial-1',
        grade_id: null,
        kind: 'trace' as const,
        support: 'interaction' as const,
        locator: 'step/1',
        source_sha256: 'a'.repeat(64),
        excerpt: 'The task returned value 42.',
        truncated: false,
      };
      const fact = buildAnalysisFacts([
        {
          trial_id: 'trial-1',
          execution_id: 'eval-fixture',
          scenario_id: 'lookup',
          result: 'failed' as const,
        },
      ])[0];
      expect.assert(fact);
      const finalized = finalizeAnalysis(retryResponse, {
        trial_ids: ['trial-1'],
        facts: [fact],
        evidence: [evidence],
        observations: [],
      });
      expect(finalized.output.findings).toStrictEqual([
        { ...retryFinding, trial_ids: ['trial-1'], fact_ids: [] },
      ]);
    } finally {
      await execute('docker', ['rm', '--force', model]).catch(() => undefined);
      await execute('docker', ['network', 'rm', network]).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
  300000,
);
