import { describe, expect, it } from 'vitest';
import { safeErrorCause } from './error-cause.ts';

describe('safeErrorCause', () => {
  it('keeps the class and string code but never the message', () => {
    const error = Object.assign(new TypeError('password=hunter2 key=sk-secret'), { code: '42704' });
    expect(safeErrorCause(error)).toStrictEqual({ error_class: 'TypeError', error_code: '42704' });
  });

  it('omits a missing or non-string code and handles non-errors', () => {
    expect(safeErrorCause(new Error('x'))).toStrictEqual({ error_class: 'Error' });
    expect(safeErrorCause({ code: 5 })).toStrictEqual({ error_class: 'unknown' });
    expect(safeErrorCause(null)).toStrictEqual({ error_class: 'unknown' });
  });
});
