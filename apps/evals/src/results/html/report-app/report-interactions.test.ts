import { expect, test } from 'vitest';
import { setup } from './report-interactions.fixture.ts';

test('printing does not clone attempt details even when a dialog is open', () => {
  const page = setup(3);
  page.open();
  page.selectAttempt(2);
  expect(page.print()).toStrictEqual([]);
});

test('opening and switching an attempt shows only that complete attempt', () => {
  const page = setup(3);
  page.open();
  expect(page.visibleAttempts()).toStrictEqual(['attempt-0']);
  page.selectAttempt(2);
  expect(page.visibleAttempts()).toStrictEqual(['attempt-2']);
});

test('opening details starts at the top and focuses close without scrolling on every open', () => {
  const page = setup();
  for (let opening = 0; opening < 2; opening += 1) {
    page.scroll();
    page.open();
    expect(page.dialogState()).toStrictEqual({
      open: true,
      scrollTop: 0,
      contentScrollTop: 0,
      closeFocus: { preventScroll: true },
    });
    page.close();
  }
});

test('the close control dismisses the details dialog', () => {
  const page = setup();
  page.open();
  page.close();
  expect(page.dialogState()).toStrictEqual({
    open: false,
    scrollTop: 0,
    contentScrollTop: 0,
    closeFocus: { preventScroll: true },
  });
});

test('Trace and Feedback clicks switch the selected tab and visible panel together', () => {
  const page = setup();
  page.dispatch('click', 1);
  expect(page.state()).toStrictEqual({
    selected: ['false', 'true'],
    tabIndex: [-1, 0],
    hidden: [true, false],
  });
  page.dispatch('click', 0);
  expect(page.state()).toStrictEqual({
    selected: ['true', 'false'],
    tabIndex: [0, -1],
    hidden: [false, true],
  });
});

for (const [key, start, selected] of [
  ['ArrowRight', 0, 1],
  ['ArrowRight', 1, 0],
  ['ArrowLeft', 0, 1],
  ['ArrowLeft', 1, 0],
  ['Home', 1, 0],
  ['End', 0, 1],
] as const) {
  test(`${key} from tab ${String(start)} selects and focuses tab ${String(selected)}`, () => {
    const page = setup();
    page.dispatch('click', start);
    page.dispatch('keydown', start, key);
    expect(page.state()).toStrictEqual({
      selected: [String(selected === 0), String(selected === 1)],
      tabIndex: selected === 0 ? [0, -1] : [-1, 0],
      hidden: [selected !== 0, selected !== 1],
    });
    expect(page.focused()).toStrictEqual(selected === 0 ? 'feedback' : 'trace');
  });
}

test('View supporting trace switches only its containing attempt', () => {
  const page = setup(2);
  page.dispatch('click', 'support', undefined, 1);
  expect([page.state(0), page.state(1)]).toStrictEqual([
    { selected: ['true', 'false'], tabIndex: [0, -1], hidden: [false, true] },
    { selected: ['false', 'true'], tabIndex: [-1, 0], hidden: [true, false] },
  ]);
  expect([page.focused(0), page.focused(1)]).toStrictEqual(['', 'trace']);
});

test('keyboard tab switching leaves the other attempt state and focus unchanged', () => {
  const page = setup(2);
  page.dispatch('click', 1, undefined, 0);
  page.dispatch('keydown', 0, 'End', 1);
  page.dispatch('keydown', 1, 'Home', 1);
  expect([page.state(0), page.state(1)]).toStrictEqual([
    { selected: ['false', 'true'], tabIndex: [-1, 0], hidden: [true, false] },
    { selected: ['true', 'false'], tabIndex: [0, -1], hidden: [false, true] },
  ]);
  expect([page.focused(0), page.focused(1)]).toStrictEqual(['trace', 'feedback']);
});

test('rerun command copy reports success and gives a manual fallback when unavailable', async () => {
  const command =
    'malm execution rerun --evaluation test --execution eval-test --trial scenario-0-coding-agent-0-repeat-1';
  const copied: string[] = [];
  const page = setup(1, {
    writeText: (value) => {
      copied.push(value);
      return Promise.resolve();
    },
  });
  expect({ message: await page.copyRerun(command), copied }).toStrictEqual({
    message: { message: 'Command copied.', commandVisible: false },
    copied: [command],
  });
  const localFile = setup(1, undefined, true);
  expect({
    message: await localFile.copyRerun(command),
    copied: localFile.selectionCopies,
  }).toStrictEqual({
    message: { message: 'Command copied.', commandVisible: false },
    copied: [command],
  });
  expect(await setup().copyRerun(command)).toStrictEqual({
    message: 'Copy this command:',
    commandVisible: true,
  });
  const denied = setup(1, { writeText: () => Promise.reject(new Error('Clipboard denied')) });
  expect(await denied.copyRerun(command)).toStrictEqual({
    message: 'Copy this command:',
    commandVisible: true,
  });
});
