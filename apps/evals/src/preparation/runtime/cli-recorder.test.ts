import { expect, test } from 'vitest';
import { cliRecorderInstructions } from './cli-recorder.ts';
import { recorderTooling } from '../docker/build/malm-tools.ts';

test('the CLI recorder pins the Malm tools it wraps with, though the command itself is still resolved via PATH', () => {
  const instructions = cliRecorderInstructions(['tool'], recorderTooling).join('\n');

  expect(instructions).toContain('--mount=type=bind,from=malm-tools,target=/opt/malm-tools,ro');
  expect(instructions).toContain('/opt/malm-tools/usr/bin/mv');
  expect(instructions).toContain('/opt/malm-tools/usr/bin/cp');
  expect(instructions).toContain('/opt/malm-tools/usr/bin/chmod');
  expect(instructions).toContain('/opt/malm-tools/usr/bin/mkdir');
  expect(instructions).toContain('/opt/malm-tools/usr/bin/chown');
  expect(instructions).toContain('/opt/malm-tools/usr/bin/dirname');

  // No PATH-resolved mv/cp/chmod survives the recorder wrap.
  expect(instructions).not.toContain(' mv "$candidate"');
  expect(instructions).not.toContain(' cp /opt/malm-cli-recorder.mjs');
  expect(instructions).not.toContain(' chmod 755');
});
