import { describe, expect, it } from 'vitest';
import { hasUnsafeHref, navigationRuleProblem, UNSAFE_MENU_HREF_MESSAGE } from './navigation-rules';

const item = (href: string, children: Array<{ href: string }> = []) => ({
  label: 'Item',
  href,
  external: false,
  group: '',
  children: children.map((child) => ({ label: 'Kind', external: false, ...child })),
});

describe('navigationRuleProblem', () => {
  it('accepts paths, anchors, https, mailto and tel links', () => {
    const items = [
      item('/bikefit'),
      item('/bikefit#jeugd'),
      item('https://example.com/x'),
      item('mailto:info@example.com'),
      item('tel:+32000000000'),
    ];
    expect(navigationRuleProblem(items)).toBeNull();
    expect(navigationRuleProblem([])).toBeNull();
  });

  it.each([
    'javascript:alert(1)',
    ' JavaScript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///c',
  ])('refuses %s on an item', (href) => {
    expect(navigationRuleProblem([item('/ok'), item(href)])).toBe(UNSAFE_MENU_HREF_MESSAGE);
  });

  it('refuses an unsafe link on a child', () => {
    expect(navigationRuleProblem([item('/ok', [{ href: 'javascript:alert(1)' }])])).toBe(
      UNSAFE_MENU_HREF_MESSAGE,
    );
  });

  it('only looks at href values, and survives odd input', () => {
    expect(hasUnsafeHref([{ label: 'javascript:alert(1)', href: '/ok' }])).toBe(false);
    expect(hasUnsafeHref(null)).toBe(false);
    expect(hasUnsafeHref('javascript:x')).toBe(false);
    expect(hasUnsafeHref({ items: [{ href: 'data:x' }] })).toBe(true);
  });
});
