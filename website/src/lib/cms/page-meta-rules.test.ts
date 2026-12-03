import { describe, expect, it } from 'vitest';
import { STRUCTURED_DATA_TYPES } from './blocks';
import { PAGE_META_PROBLEMS, pageMetaProblem } from './page-meta-rules';

describe('pageMetaProblem', () => {
  it('accepts an empty input and a fully valid one', () => {
    expect(pageMetaProblem({})).toBeNull();
    expect(
      pageMetaProblem({
        canonicalOverride: 'https://www.example.test/bikefit',
        structuredDataType: 'FAQPage',
        structuredDataOverrides: { name: 'Bikefit' },
      }),
    ).toBeNull();
  });

  it('accepts null (cleared) values and relative canonicals', () => {
    expect(
      pageMetaProblem({
        canonicalOverride: null,
        structuredDataType: null,
        structuredDataOverrides: null,
      }),
    ).toBeNull();
    expect(pageMetaProblem({ canonicalOverride: '/bikefit' })).toBeNull();
  });

  it.each([
    'javascript:alert(1)',
    ' JavaScript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
  ])('refuses the canonical %s', (canonicalOverride) => {
    expect(pageMetaProblem({ canonicalOverride })).toBe(PAGE_META_PROBLEMS.canonicalScheme);
  });

  it('keeps the exact Dutch messages the admin form showed', () => {
    expect(PAGE_META_PROBLEMS.canonicalScheme).toBe(
      'De canonical-URL gebruikt een niet-toegelaten schema.',
    );
    expect(PAGE_META_PROBLEMS.structuredDataType).toBe('Onbekend type structured data.');
    expect(PAGE_META_PROBLEMS.structuredDataOverrides).toBe(
      'Structured data-overrides moeten een JSON-object zijn.',
    );
  });

  it('accepts every whitelisted structured data type and refuses others', () => {
    for (const structuredDataType of STRUCTURED_DATA_TYPES) {
      expect(pageMetaProblem({ structuredDataType })).toBeNull();
    }
    expect(pageMetaProblem({ structuredDataType: 'Product' })).toBe(
      PAGE_META_PROBLEMS.structuredDataType,
    );
    expect(pageMetaProblem({ structuredDataType: 'webpage' })).toBe(
      PAGE_META_PROBLEMS.structuredDataType,
    );
    expect(pageMetaProblem({ structuredDataType: '' })).toBe(PAGE_META_PROBLEMS.structuredDataType);
  });

  it.each([[[]], ['text'], [42], [true]])(
    'refuses overrides that are not a plain object: %j',
    (v) => {
      expect(pageMetaProblem({ structuredDataOverrides: v })).toBe(
        PAGE_META_PROBLEMS.structuredDataOverrides,
      );
    },
  );

  it('reports the canonical first, then the type, then the overrides', () => {
    expect(
      pageMetaProblem({
        canonicalOverride: 'javascript:x',
        structuredDataType: 'Nope',
        structuredDataOverrides: [],
      }),
    ).toBe(PAGE_META_PROBLEMS.canonicalScheme);
    expect(pageMetaProblem({ structuredDataType: 'Nope', structuredDataOverrides: [] })).toBe(
      PAGE_META_PROBLEMS.structuredDataType,
    );
  });
});
