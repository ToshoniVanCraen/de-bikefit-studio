import { describe, expect, it } from 'vitest';
import { redirectFromProblem, redirectPathsProblem, redirectToProblem } from './redirect-rules';

describe('redirectFromProblem', () => {
  it('wants a site-relative path', () => {
    expect(redirectFromProblem('/over-ons')).toBeNull();
    expect(redirectFromProblem('/')).toBeNull();
    expect(redirectFromProblem('over-ons')).toBe('Het bronpad moet met “/” beginnen.');
    expect(redirectFromProblem('')).toBe('Het bronpad moet met “/” beginnen.');
    expect(redirectFromProblem(' /over-ons')).toBe('Het bronpad moet met “/” beginnen.');
    expect(redirectFromProblem('//evil.example')).toBe('Het bronpad mag niet met “//” beginnen.');
  });
});

describe('redirectToProblem', () => {
  it('takes a path or a full https URL', () => {
    expect(redirectToProblem('/ons-team')).toBeNull();
    expect(redirectToProblem('/afspraak?dienst=coaching#top')).toBeNull();
    expect(redirectToProblem('https://example.com/x?y=1')).toBeNull();
    expect(redirectToProblem('HTTPS://example.com')).toBeNull();
  });

  it('refuses empty, protocol-relative and other schemes', () => {
    expect(redirectToProblem('')).toBe('Vul een doel in.');
    expect(redirectToProblem('//evil.example')).toBe('Het doel mag niet met “//” beginnen.');
    const message = 'Het doel moet een pad zijn (/pagina) of een volledige https://-URL.';
    expect(redirectToProblem('http://example.com')).toBe(message);
    expect(redirectToProblem('javascript:alert(1)')).toBe(message);
    expect(redirectToProblem('data:text/html,x')).toBe(message);
    expect(redirectToProblem('ons-team')).toBe(message);
    expect(redirectToProblem('https://exa mple.com')).toBe(message);
  });
});

describe('redirectPathsProblem', () => {
  it('reports the source before the target', () => {
    expect(redirectPathsProblem({ fromPath: 'x', toPath: '' })).toBe(
      'Het bronpad moet met “/” beginnen.',
    );
    expect(redirectPathsProblem({ fromPath: '/x', toPath: '' })).toBe('Vul een doel in.');
    expect(redirectPathsProblem({ fromPath: '/x', toPath: '/y' })).toBeNull();
  });

  it('skips what is not given (a partial update)', () => {
    expect(redirectPathsProblem({})).toBeNull();
    expect(redirectPathsProblem({ toPath: '/y' })).toBeNull();
    expect(redirectPathsProblem({ fromPath: '/x' })).toBeNull();
    expect(redirectPathsProblem({ toPath: '' })).toBe('Vul een doel in.');
    expect(redirectPathsProblem({ fromPath: 'x' })).toBe('Het bronpad moet met “/” beginnen.');
  });
});
