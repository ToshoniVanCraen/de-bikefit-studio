// Not `server-only`, like `./password.ts` and `./session.ts`: `./auth.ts` imports this module and
// the self-test imports `./auth.ts` statically, before its request-context stubs are installed
// (`server-only` would throw there). `node:async_hooks` keeps it out of every client bundle anyway.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ApiTokenScope } from './api-token-scopes';
import type { CurrentCmsSession } from './auth';

/**
 * The caller of the current request when it is NOT a browser session: an agent
 * token on `POST /api/mcp` (`docs/mcp.md`, `docs/cms-architecture.md` §4).
 *
 * `getCurrentCmsSession()` (`./auth`) returns the principal's `session` instead
 * of reading the `cms_session` cookie, so every library function keeps applying
 * its own guard, audit entry and cache bust for the token's owner.
 *
 * Only `src/app/api/mcp/route.ts` may call {@link runWithCmsPrincipal}, and only
 * after `resolveApiToken()` (`./api-tokens`) accepted the bearer token. The
 * session it carries has `mfaVerified: true` (the token is the credential; it
 * was created by an MFA-verified admin under step-up) and
 * `reauthenticatedAt: null`, so nothing that needs a step-up can be done with a
 * token.
 */
export type CmsPrincipal = {
  session: CurrentCmsSession;
  apiToken: { id: string; name: string; scopes: ReadonlySet<ApiTokenScope> };
};

const store = new AsyncLocalStorage<CmsPrincipal>();

/** Runs `work` as `principal`; nested calls are refused. */
export function runWithCmsPrincipal<T>(
  principal: CmsPrincipal,
  work: () => Promise<T>,
): Promise<T> {
  if (store.getStore()) throw new Error('A CMS principal is already active.');
  return store.run(principal, work);
}

/** The active agent-token principal, or `undefined` in a browser request. */
export function currentCmsPrincipal(): CmsPrincipal | undefined {
  return store.getStore();
}
