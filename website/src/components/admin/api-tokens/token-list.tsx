import { Badge } from '@/components/ui/badge';
import { ActionForm, SubmitButton } from '@/components/admin/form';
import { badgeTone } from '@/components/admin/tones';
import { revokeApiTokenAction } from '@/lib/cms/actions/api-tokens';
import type { ApiTokenState } from '@/lib/cms/api-token-options';
import { API_TOKEN_SCOPE_LABELS, type ApiTokenScope } from '@/lib/cms/api-token-scopes';

/** One token as the list shows it: dates are already formatted (Europe/Brussels) on the server. */
export type TokenRow = {
  id: string;
  name: string;
  scopes: ApiTokenScope[];
  hint: string;
  createdLabel: string;
  expiresLabel: string;
  /** Null: never used. */
  lastUsedLabel: string | null;
  state: ApiTokenState;
};

const STATE_BADGE: Record<
  ApiTokenState,
  { label: string; variant: 'success' | 'outline' | 'destructive' }
> = {
  active: { label: 'Actief', variant: 'success' },
  expired: { label: 'Verlopen', variant: 'outline' },
  revoked: { label: 'Ingetrokken', variant: 'destructive' },
};

/**
 * The signed-in admin's own tokens. Never the token itself or its hash: only
 * the last four characters. Revoking is quick on purpose (no step-up).
 */
export function TokenList({ tokens }: { tokens: TokenRow[] }) {
  if (tokens.length === 0) {
    return <p className="text-sm text-muted-foreground">Je hebt nog geen tokens.</p>;
  }

  return (
    <ul className="flex flex-col gap-2">
      {tokens.map((token) => {
        const badge = STATE_BADGE[token.state];
        return (
          <li key={token.id} className="border border-border bg-background p-3">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{token.name}</span>
              <Badge variant={badge.variant} className={badgeTone(badge.variant)}>
                {badge.label}
              </Badge>
              <span className="text-xs text-muted-foreground">
                eindigt op …<span className="font-mono">{token.hint}</span>
              </span>
            </div>

            <p className="mb-2 text-xs text-muted-foreground">
              {token.scopes.length > 0
                ? token.scopes.map((scope) => API_TOKEN_SCOPE_LABELS[scope].label).join(', ')
                : 'Alleen lezen'}
            </p>

            <dl className="mb-2 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
              <div className="flex gap-1">
                <dt>Aangemaakt:</dt>
                <dd>{token.createdLabel}</dd>
              </div>
              <div className="flex gap-1">
                <dt>{token.state === 'expired' ? 'Verlopen op:' : 'Loopt af op:'}</dt>
                <dd>{token.expiresLabel}</dd>
              </div>
              <div className="flex gap-1">
                <dt>Laatst gebruikt:</dt>
                <dd>{token.lastUsedLabel ?? 'nog niet gebruikt'}</dd>
              </div>
            </dl>

            {token.state === 'active' ? (
              <ActionForm action={revokeApiTokenAction} hidden={{ tokenId: token.id }}>
                <div>
                  <SubmitButton
                    size="xs"
                    variant="destructive"
                    confirm={`Het token “${token.name}” intrekken? Een agent met dit token heeft meteen geen toegang meer.`}
                  >
                    Intrekken
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
