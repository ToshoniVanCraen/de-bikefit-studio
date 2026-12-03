'use client';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CopyButton } from '@/components/admin/api-tokens/copy-button';
import { FLASH_TONES } from '@/components/admin/tones';
import { apiTokenClientConfig } from '@/lib/cms/api-token-options';

/**
 * A new agent token, shown exactly once: it arrives in the action response and
 * lives only in React state, the database keeps a fingerprint. Offers the
 * token, the endpoint and a ready-to-paste client configuration, each with a
 * copy button.
 */
export function NewTokenPanel({
  token,
  name,
  endpoint,
}: {
  token: string;
  name: string;
  endpoint: string;
}) {
  const config = apiTokenClientConfig(endpoint, token);

  return (
    <section
      aria-labelledby="new-token-heading"
      className={`flex flex-col gap-4 px-4 py-4 ${FLASH_TONES.warning}`}
    >
      <div>
        <h3 id="new-token-heading" className="text-lg leading-tight">
          Je nieuwe token: {name}
        </h3>
        <p className="mt-1 text-sm">
          Kopieer het token nu en bewaar het veilig, bijvoorbeeld in 1Password. We tonen het niet
          opnieuw: de website bewaart enkel een vingerafdruk. Ben je het kwijt, trek het dan in en
          maak een nieuw token.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="new-token-value">Token</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="new-token-value"
            readOnly
            value={token}
            autoComplete="off"
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-0 flex-1 font-mono"
          />
          <CopyButton text={token} label="Kopieer het token" />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="new-token-endpoint">Adres van de MCP-server</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="new-token-endpoint"
            readOnly
            value={endpoint}
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-0 flex-1 font-mono"
          />
          <CopyButton text={endpoint} label="Kopieer het adres" />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="new-token-config">Configuratie voor je MCP-client</Label>
        <textarea
          id="new-token-config"
          readOnly
          value={config}
          rows={11}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
          className="w-full border border-input bg-background p-3 font-mono text-xs"
        />
        <div>
          <CopyButton text={config} label="Kopieer de configuratie" />
        </div>
      </div>
    </section>
  );
}
