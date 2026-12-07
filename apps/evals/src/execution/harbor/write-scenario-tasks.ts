import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

import {
  type EvalConfig,
  type EvalScenario,
  type PreparedEvalCandidate,
} from '@malm/eval-contracts';

import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { writeScenarioPreparation } from '../scenarios/scenario-preparation.ts';

const quote = (value: string): string => JSON.stringify(value);

const taskToml = (
  candidate: PreparedEvalCandidate,
  scenario: EvalScenario,
  directMcp: boolean,
): string => {
  const mcp =
    candidate.kind === 'mcp-stdio'
      ? `\n[[environment.mcp_servers]]\nname = ${quote(candidate.name)}\ntransport = "stdio"\ncommand = ${quote(candidate.command)}\nargs = ${JSON.stringify(candidate.args)}\n`
      : '';
  // Tags can move during another setup; trials must use the image we inspected.
  const runtime = candidate.runtime.image_id;
  const workingDirectory = candidate.runtime.working_directory;
  const requiredFiles = (scenario.requirements ?? [])
    .filter((requirement) => requirement.kind === 'file')
    .map((requirement) => posix.resolve(workingDirectory, requirement.path));
  const paths = [
    ...new Set([
      ...(posix.resolve(workingDirectory) === '/' ? [] : [posix.resolve(workingDirectory)]),
      '/workspace/outputs',
      ...requiredFiles,
    ]),
  ];
  const artifacts = paths.filter(
    (path) => !paths.some((parent) => parent !== path && path.startsWith(`${parent}/`)),
  );
  const httpMcp =
    candidate.kind === 'mcp-http'
      ? `\n[[environment.mcp_servers]]\nname = ${quote(candidate.name)}\ntransport = "streamable-http"\nurl = ${quote(candidate.auth && !directMcp ? 'http://127.0.0.1:8788/mcp' : candidate.url)}\n`
      : '';
  return `[task]\nname = "malm/eval"\n\n[environment]\ndocker_image = ${quote(runtime)}\nworkdir = ${quote(workingDirectory)}\n${mcp}${httpMcp}\n[[steps]]\nname = "task"\nartifacts = ${JSON.stringify(artifacts)}\n\n[[steps]]\nname = "debrief"\n`;
};

export const writeScenarioTasks = async (input: {
  directory: string;
  evaluationDirectory: string;
  preparationEvidenceDirectory: string;
  config: EvalConfig;
  candidate: PreparedEvalCandidate;
  retainPreparation?: boolean;
  /** Kubernetes has no forwarder: the agent sends the MCP auth header itself. */
  directMcp?: boolean;
}): Promise<string[]> => {
  const tasks: string[] = [];
  const debriefTemplate = await readFile(
    evaluationRuntimeFile('execution/debrief/feedback-prompt.md'),
    'utf8',
  );
  const evaluatedInterface =
    input.candidate.kind === 'plugin'
      ? `Plugin: ${JSON.stringify(input.candidate.identity.name)} (${input.candidate.format}); skills: ${JSON.stringify(input.candidate.inspection.skills)}; MCP servers: ${JSON.stringify(input.candidate.inspection.mcp_servers)}`
      : input.candidate.kind === 'cli'
        ? `CLI executable: ${JSON.stringify(input.candidate.command)}`
        : `MCP server: ${JSON.stringify(input.candidate.name)}`;
  for (const scenario of input.config.scenarios) {
    const debriefContext: Record<string, string> = {
      evaluated_interface: evaluatedInterface,
      task_prompt: JSON.stringify(scenario.prompt),
    };
    // Replace once: task text containing template markers must remain literal text.
    const debriefInstruction = debriefTemplate.replace(
      /\{\{(evaluated_interface|task_prompt)\}\}/gu,
      (match, name: string) => debriefContext[name] ?? match,
    );
    if (scenario.id === '.' || scenario.id === '..' || /[/\\\0]/u.test(scenario.id)) {
      throw new Error(
        'Scenario IDs must be single folder names without path separators. Correct the scenario ID in eval.json before execution.',
      );
    }
    const task = join(input.directory, 'tasks', scenario.id);
    await mkdir(join(task, 'steps', 'task'), { recursive: true, mode: 0o700 });
    await mkdir(join(task, 'steps', 'debrief'), { recursive: true, mode: 0o700 });
    await writeScenarioPreparation({
      evaluationDirectory: input.evaluationDirectory,
      evidenceDirectory: input.preparationEvidenceDirectory,
      taskDirectory: task,
      scenario,
      ...(input.retainPreparation === undefined ? {} : { retain: input.retainPreparation }),
    });
    await writeFile(
      join(task, 'task.toml'),
      taskToml(input.candidate, scenario, input.directMcp ?? false),
      { mode: 0o600 },
    );
    await writeFile(join(task, 'steps', 'task', 'instruction.md'), scenario.prompt, {
      mode: 0o600,
    });
    await writeFile(join(task, 'steps', 'debrief', 'instruction.md'), debriefInstruction, {
      mode: 0o600,
    });
    tasks.push(task);
  }
  return tasks;
};
