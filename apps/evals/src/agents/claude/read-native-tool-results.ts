import { dirname, join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { readArtifact } from '../../evidence/utils/read-evidence-file.ts';
import { claudeResultBlockSchema, claudeUserEventSchema } from './call-observation.schema.ts';

/** Harbor can omit successful MCP result metadata; retain the native block and its location. */
export const readNativeToolResults = async (directory: string, trajectoryPath: string) => {
  const path = join(dirname(trajectoryPath), 'claude-code.txt');
  const source = await readArtifact(directory, path);
  const results: Array<{
    block: ReturnType<typeof claudeResultBlockSchema.parse>;
    reference: { path: string; line: number };
  }> = [];
  if (source.status !== 'available') {
    return results;
  }
  for (const [index, line] of source.data.toString('utf8').split('\n').entries()) {
    let value;
    try {
      value = parseJson(line);
    } catch {
      // Partial lines and non-event diagnostics are not evidence of a tool result.
      continue;
    }
    const event = claudeUserEventSchema.safeParse(value);
    if (!event.success) {
      continue;
    }
    for (const content of event.data.message.content) {
      const parsed = claudeResultBlockSchema.safeParse(content);
      if (parsed.success) {
        results.push({ block: parsed.data, reference: { path, line: index + 1 } });
      }
    }
  }
  return results;
};
