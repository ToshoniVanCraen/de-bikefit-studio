/**
 * The path rules of a redirect, shared by the admin's actions and the MCP tools
 * (the admin used to hold them alone). `createRedirect()` and `updateRedirect()`
 * in `repo.ts` call {@link redirectPathsProblem}, so every writer is held to
 * them. The source is a site-relative path; the target a relative path or a
 * full https URL. Plain module (no I/O): unit-tested in `redirect-rules.test.ts`.
 */

/** Dutch message for a bad source path, or `null`. */
export function redirectFromProblem(fromPath: string): string | null {
  if (!fromPath.startsWith('/')) return 'Het bronpad moet met “/” beginnen.';
  if (fromPath.startsWith('//')) return 'Het bronpad mag niet met “//” beginnen.';
  return null;
}

/** Dutch message for a bad target, or `null`. */
export function redirectToProblem(toPath: string): string | null {
  if (!toPath) return 'Vul een doel in.';
  if (toPath.startsWith('//')) return 'Het doel mag niet met “//” beginnen.';
  if (toPath.startsWith('/')) return null;
  if (/^https:\/\/[^\s]+$/i.test(toPath)) return null;
  return 'Het doel moet een pad zijn (/pagina) of een volledige https://-URL.';
}

/**
 * Checks the paths that are given (`undefined` is not checked, for a partial
 * update), the source first, as the admin's form always did.
 */
export function redirectPathsProblem(paths: { fromPath?: string; toPath?: string }): string | null {
  if (paths.fromPath !== undefined) {
    const problem = redirectFromProblem(paths.fromPath);
    if (problem) return problem;
  }
  if (paths.toPath !== undefined) return redirectToProblem(paths.toPath);
  return null;
}
