import { expect, test } from 'vitest';
import { controllerChildPodRoute } from './child.ts';

test('pod mode routes only the admitted kinds to pods', () => {
  const routes: Array<[string, boolean, string | undefined]> = [
    ['controller-report.js', false, 'offline'],
    ['controller-grade.js', false, 'offline'],
    ['controller-analysis-prepare.js', false, 'offline'],
    ['controller-judge.js', true, 'offline'],
    ['controller-analysis.js', true, 'offline'],
    ['controller-judge.js', false, 'online'],
    ['controller-analysis.js', false, 'online'],
    ['linear-inspector.js', false, 'inspector'],
    ['kubernetes.js', false, undefined],
    ['trial-capture.js', false, undefined],
    ['controller-prepare.js', false, 'preparation'],
    ['registry.py', false, undefined],
  ];
  for (const [entry, recovering, profile] of routes) {
    expect(
      controllerChildPodRoute({ entry, recovering })?.profile,
      entry + '/' + String(recovering),
    ).toBe(profile);
  }
});
