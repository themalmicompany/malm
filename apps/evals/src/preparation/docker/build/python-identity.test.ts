import { expect, test } from 'vitest';
import { normalisePep503, verifyPythonIdentity } from './python-identity.ts';

test('normalisePep503 lowercases and collapses -_. runs', () => {
  expect(normalisePep503('Requests')).toBe('requests');
  expect(normalisePep503('my.pkg_name')).toBe('my-pkg-name');
  expect(normalisePep503('Foo-Bar__Baz')).toBe('foo-bar-baz');
});

test('verifyPythonIdentity compares names per PEP 503 and versions exactly', () => {
  const requested = { package: 'requests', version: '2.32.3' };
  expect(verifyPythonIdentity({ name: 'Requests', version: '2.32.3' }, requested)).toBe(true);
  expect(verifyPythonIdentity({ name: 'requests', version: '2.32.3' }, requested)).toBe(true);
  // A different package (even one that only differs after normalisation) is refused.
  expect(verifyPythonIdentity({ name: 'other', version: '2.32.3' }, requested)).toBe(false);
  // A different version is refused.
  expect(verifyPythonIdentity({ name: 'requests', version: '2.32.4' }, requested)).toBe(false);
});
