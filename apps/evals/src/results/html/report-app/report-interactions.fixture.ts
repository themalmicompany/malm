import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { RuntimeValue } from '@malm/contracts';

const script = readFileSync(new URL('../report.ts', import.meta.url), 'utf8');

export const setup = (
  attemptCount = 1,
  clipboard?: { writeText: (value: string) => Promise<void> },
  selectionCopy = false,
) => {
  const listeners = new Map<string, ((event: object) => void)[]>();
  const addEventListener = (type: string, listener: (event: object) => void) => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  };
  const attempts = Array.from({ length: attemptCount }, (_, attempt) => {
    let focused = '';
    const tabs = ['feedback', 'trace'].map((name, index) => {
      const attributes: Record<string, string> = {
        'aria-selected': String(index === 0),
        'aria-controls': `panel-${String(attempt)}-${name}`,
      };
      return {
        dataset: { tab: name },
        id: `tab-${String(attempt)}-${name}`,
        tabIndex: index === 0 ? 0 : -1,
        attributes,
        setAttribute(key: string, value: string) {
          this.attributes[key] = value;
          if (key === 'tabindex') {
            this.tabIndex = Number(value);
          }
        },
        getAttribute(key: string) {
          return this.attributes[key];
        },
        focus() {
          focused = name;
        },
        closest(selector: string): object | null {
          return selector.includes('[data-tab]')
            ? this
            : selector === '.trial-detail'
              ? scope
              : null;
        },
      };
    });
    const panels = ['feedback', 'trace'].map((name, index) => ({
      dataset: { panel: name },
      id: `panel-${String(attempt)}-${name}`,
      hidden: index !== 0,
    }));
    const scope = {
      dataset: { attempt: `attempt-${String(attempt)}` },
      hidden: false,
      addEventListener,
      contains: () => true,
      querySelectorAll: (selector: string) =>
        selector.includes('data-tab') ? tabs : selector.includes('data-panel') ? panels : [],
      querySelector: (selector: string) =>
        panels.find((panel) => selector.includes(panel.id)) ?? null,
    };
    const support = {
      dataset: { showTrace: '' },
      closest(selector: string): object | null {
        return selector.includes('[data-show-trace]')
          ? this
          : selector === '.trial-detail'
            ? scope
            : null;
      },
    };
    return { tabs, panels, scope, support, focused: () => focused };
  });
  const dialog = {
    addEventListener,
    open: false,
    scrollTop: 400,
    showModal() {
      this.open = true;
      this.scrollTop = 600;
    },
    close() {
      this.open = false;
    },
    querySelectorAll: (selector: string) =>
      selector === '.trial-detail'
        ? attempts.map((attempt) => attempt.scope)
        : attempts.flatMap<object>((attempt) => attempt.scope.querySelectorAll(selector)),
  };
  const detailText = { scrollTop: 500, replaceChildren() {} };
  const openListeners: (() => void)[] = [];
  const closeListeners: (() => void)[] = [];
  let closeFocus: { preventScroll?: boolean } | null = null;
  const closeControl = {
    addEventListener(_type: string, listener: () => void) {
      closeListeners.push(listener);
    },
    focus(options?: { preventScroll?: boolean }) {
      closeFocus = { ...options };
    },
  };
  const cell = {
    dataset: { detail: 'fixture-detail' },
    querySelector: () => ({ innerHTML: 'Passed' }),
    hasAttribute: () => false,
    addEventListener(_type: string, listener: () => void) {
      openListeners.push(listener);
    },
  };
  const control = { addEventListener() {}, value: 'all', hidden: false };
  let printed: RuntimeValue[] = [];
  let selectedCommand = '';
  const selectionCopies: string[] = [];
  const printDetails = {
    replaceChildren(...nodes: RuntimeValue[]) {
      printed = nodes;
    },
  };
  const document = {
    ...dialog,
    createElement: () => ({
      value: '',
      readOnly: false,
      style: { position: '', opacity: '' },
      select() {
        selectedCommand = this.value;
      },
      remove() {},
    }),
    execCommand: () => {
      if (selectionCopy) {
        selectionCopies.push(selectedCommand);
      }
      return selectionCopy;
    },
    querySelectorAll: (selector: string) =>
      selector.startsWith('.scenario-result')
        ? [cell]
        : selector === 'template[data-title]'
          ? attempts.map((attempt) => ({
              content: { cloneNode: () => attempt.scope.dataset.attempt },
            }))
          : dialog.querySelectorAll(selector),
    querySelector: (selector: string) => {
      if (selector === '#result-detail') {
        return dialog;
      }
      if (selector === '#detail-text') {
        return detailText;
      }
      if (selector === '#close-detail') {
        return closeControl;
      }
      if (selector === '#print-details') {
        return printDetails;
      }
      return control;
    },
    getElementById: (id: string) =>
      id === 'fixture-detail'
        ? { dataset: { title: 'Synthetic scenario' }, content: { cloneNode: () => ({}) } }
        : attempts.flatMap((attempt) => attempt.panels).find((panel) => panel.id === id),
    documentElement: { classList: { toggle: () => true } },
  };
  runInNewContext(script, { navigator: { clipboard }, document, window: { addEventListener } });
  return {
    selectionCopies,
    open: () => {
      for (const listener of openListeners) {
        listener();
      }
    },
    close: () => {
      for (const listener of closeListeners) {
        listener();
      }
    },
    scroll() {
      dialog.scrollTop = 900;
      detailText.scrollTop = 800;
      closeFocus = null;
    },
    dialogState: () => ({
      open: dialog.open,
      scrollTop: dialog.scrollTop,
      contentScrollTop: detailText.scrollTop,
      closeFocus,
    }),
    async copyRerun(command: string) {
      const status = { textContent: '' };
      const code = { hidden: true };
      const control = {
        dataset: { copyRerun: command },
        parentElement: {
          querySelector: (selector: string) => (selector === 'code' ? code : status),
          append() {},
        },
      };
      for (const listener of listeners.get('click') ?? []) {
        listener({
          target: {
            closest: (selector: string) => (selector === '[data-copy-rerun]' ? control : null),
          },
        });
      }
      await Promise.resolve();
      return { message: status.textContent, commandVisible: !code.hidden };
    },
    dispatch(type: string, index: number | 'support', key?: string, attempt = 0) {
      const entry = attempts[attempt];
      assert.ok(entry);
      const target = index === 'support' ? entry.support : entry.tabs[index];
      for (const listener of listeners.get(type) ?? []) {
        listener({ target, currentTarget: dialog, key, preventDefault() {} });
      }
    },
    state: (attempt = 0) => {
      const entry = attempts[attempt];
      assert.ok(entry);
      return {
        selected: entry.tabs.map((tab) => tab.attributes['aria-selected']),
        tabIndex: entry.tabs.map((tab) => tab.tabIndex),
        hidden: entry.panels.map((panel) => panel.hidden),
      };
    },
    focused: (attempt = 0) => {
      const entry = attempts[attempt];
      assert.ok(entry);
      return entry.focused();
    },
    selectAttempt(index: number) {
      const control = {
        dataset: { selectAttempt: `attempt-${String(index)}` },
        closest: () => ({ hidePopover() {} }),
      };
      for (const listener of listeners.get('click') ?? []) {
        listener({
          target: {
            closest: (selector: string) =>
              selector.includes('data-select-attempt') ? control : null,
          },
        });
      }
    },
    print: () => {
      for (const listener of listeners.get('beforeprint') ?? []) {
        listener({});
      }
      return printed;
    },
    visibleAttempts: () =>
      attempts
        .filter((attempt) => !attempt.scope.hidden)
        .map((attempt) => attempt.scope.dataset.attempt),
  };
};
