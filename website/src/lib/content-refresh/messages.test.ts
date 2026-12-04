import { describe, expect, it } from 'vitest';
import { failureMessage } from './messages';
import { ENGINE_FAILURES, PLAN_REFUSALS } from './plan-types';

describe('failure messages', () => {
  it('every fixed code has a short Dutch message that says nothing changed, without internals', () => {
    for (const code of ENGINE_FAILURES) {
      for (const kind of ['refresh', 'restore'] as const) {
        const message = failureMessage(code, kind);
        expect(message.length, code).toBeGreaterThan(10);
        expect(message.length, code).toBeLessThan(200);
        expect(message, code).not.toMatch(
          /refresh_verify|plan_|cms_|SELECT|INSERT|content_export|postgres|neon/i,
        );
        expect(message, code).not.toMatch(/ [–—-] /);
        if (code !== 'locked' && code !== 'no_backup')
          expect(message, code).toMatch(/niets veranderd|teruggedraaid/);
      }
    }
  });

  it('every plan refusal says the same thing: nothing about which reference was wrong', () => {
    const messages = new Set(PLAN_REFUSALS.map((code) => failureMessage(code, 'refresh')));
    expect(messages.size).toBe(1);
  });

  it('a failed restore says restore', () => {
    expect(failureMessage('apply_failed', 'restore')).toContain('terugzetten');
    expect(failureMessage('apply_failed', 'refresh')).toContain('verversen');
  });
});
