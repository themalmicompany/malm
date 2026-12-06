import { fileURLToPath } from 'node:url';
import { Language, Parser, type Node } from 'web-tree-sitter';
import type { CliObservation, ShellSubmission } from '../../evidence/observations.schema.ts';
import type { CallObservations } from './call-observation-helpers.ts';

declare const MALM_SHELL_GRAMMAR: string | undefined;

let language: Promise<Language> | undefined;
const loadLanguage = () => {
  language ??= (async () => {
    await Parser.init();
    const url =
      typeof MALM_SHELL_GRAMMAR === 'undefined'
        ? import.meta.resolve('tree-sitter-bash/tree-sitter-bash.wasm')
        : new URL(MALM_SHELL_GRAMMAR, import.meta.url).href;
    return Language.load(fileURLToPath(url));
  })();
  return language;
};

const known = { status: 'known' } as const;
const unknown = (reason: string) => ({ status: 'unknown' as const, reason });

/** Decode literals only. Never evaluate variables, substitutions, globs or shell code. */
const literalWord = (node: Node | null): string | null => {
  if (!node) {
    return null;
  }
  switch (node.type) {
    case 'command_name':
      return node.firstNamedChild ? literalWord(node.firstNamedChild) : null;
    case 'word':
    case 'number':
      return /(?:\\|\*|\?|\[|\]|~|\{|\})/u.test(node.text) ? null : node.text;
    case 'raw_string':
      return node.text.slice(1, -1);
    case 'string_content':
      return node.text.replace(/\\([\\"$`\n])/gu, (_, value: string) =>
        value === '\n' ? '' : value,
      );
    case 'string':
    case 'concatenation': {
      const parts = node.namedChildren.map(literalWord);
      return parts.some((part) => part === null) ? null : parts.join('');
    }
    default:
      return null;
  }
};

const interpretSubmission = async (
  shell: ShellSubmission,
  target: string | null,
): Promise<CliObservation[]> => {
  if (shell.command === null) {
    shell.interpretation = 'unsupported';
    shell.limitations.push(
      shell.state === 'conflicting'
        ? 'Conflicting command records are retained by reference; no command text was selected.'
        : 'The native shell command field could not be decoded; inspect the referenced tool arguments.',
    );
    return [];
  }
  const grammar = await loadLanguage();
  const parser = new Parser();
  try {
    parser.setLanguage(grammar);
    const tree = parser.parse(shell.command);
    if (!tree) {
      throw new Error('The shell parser returned no syntax tree.');
    }
    try {
      if (tree.rootNode.hasError) {
        shell.interpretation = 'invalid';
        shell.limitations.push(
          'Shell syntax is incomplete or unsupported by the Bash grammar. The full submission is retained.',
        );
        return [];
      }
      shell.interpretation = 'parsed';
      const commands = tree.rootNode.descendantsOfType('command');
      const top = tree.rootNode.namedChildren.filter((node) => node.type !== 'comment');
      const direct =
        top.length === 1 &&
        (top[0]?.type === 'command' ||
          (top[0]?.type === 'redirected_statement' &&
            top[0].childForFieldName('body')?.type === 'command'));
      // Only stderr-to-stdout duplication preserves the output stream we captured.
      const redirects = tree.rootNode.descendantsOfType([
        'file_redirect',
        'heredoc_redirect',
        'herestring_redirect',
      ]);
      const transparentRedirects = redirects.every((node) => /^2\s*>&\s*1$/u.test(node.text));
      const background = tree.rootNode.children.some((node) => node.type === '&');
      const observations: CliObservation[] = [];
      for (const node of commands) {
        if (target === null) {
          continue;
        }
        const name = node.childForFieldName('name');
        if (!name) {
          continue;
        }
        const executable = literalWord(name);
        if (executable !== null && executable !== target) {
          continue;
        }
        const words = [executable, ...node.childrenForFieldName('argument').map(literalWord)];
        const reasons: string[] = [];
        if (executable === null) {
          reasons.push('The executable is unresolved; candidate invocation is not established.');
        }
        if (words.slice(1).some((word) => word === null)) {
          reasons.push('Arguments require shell expansion and have not been resolved.');
        }
        if (tree.rootNode.descendantsOfType('pipeline').length) {
          reasons.push('A pipeline exit/output does not establish each process result.');
        } else if (!direct || commands.length !== 1) {
          reasons.push(
            'Conditional, sequential or nested commands have only a submission-level result; individual execution is unknown.',
          );
        }
        if (background) {
          reasons.push('A background command may still be running when the shell returns.');
        }
        if (!transparentRedirects) {
          reasons.push(
            'Redirection changes captured streams and may fail before the candidate starts.',
          );
        }
        if (node.namedChildren.some((child) => child.type === 'variable_assignment')) {
          reasons.push('Command-local environment assignments have not been resolved.');
        }
        if (shell.state !== 'completed') {
          reasons.push(`The native shell result is ${shell.state}.`);
        }
        if (shell.exit_code === null) {
          reasons.push('The native shell exit status is missing.');
        }
        if (shell.exit_code === 126 || shell.exit_code === 127) {
          reasons.push('The shell may have failed to launch the executable.');
        }
        const directResult = reasons.length === 0;
        const reason = reasons.join(' ');
        const execution = directResult ? known : unknown(reason);
        const outputKnown = directResult && shell.output_complete;
        const call: CliObservation = {
          id: `${shell.id}:${String(node.startIndex)}`,
          shell_call_id: shell.id,
          source_start: node.startIndex,
          source_end: node.endIndex,
          command: words,
          arguments: shell.arguments,
          ...(shell.timestamp ? { timestamp: shell.timestamp } : {}),
          execution,
          exit_attribution: directResult ? known : unknown(reason),
          output_attribution: outputKnown
            ? known
            : unknown(directResult ? 'Shell output is missing or truncated.' : reason),
          exit_code: directResult ? shell.exit_code : null,
          output: outputKnown ? shell.output : null,
          ...(outputKnown && shell.text_output != null ? { text_output: shell.text_output } : {}),
          output_complete: outputKnown,
          json_valid: outputKnown ? shell.json_valid : null,
          evidence: shell.evidence,
        };
        observations.push(call);
        if (!directResult) {
          shell.limitations.push(`${call.id}: ${reason}`);
        }
      }
      return observations;
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
};

/** All agents share attribution rules. Native shell results are never overwritten. */
export const interpretShellSubmissions = async (
  observations: CallObservations,
  target: string | null,
) => {
  for (const shell of observations.shell) {
    observations.cli.push(...(await interpretSubmission(shell, target)));
    observations.limitations.push(
      ...shell.limitations.map((reason) => `Shell call ${shell.id}: ${reason}`),
    );
  }
  return observations;
};
