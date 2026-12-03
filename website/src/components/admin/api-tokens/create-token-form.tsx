'use client';

import { useActionState } from 'react';

import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Field, StatusMessage, SubmitButton } from '@/components/admin/form';
import { NewTokenPanel } from '@/components/admin/api-tokens/new-token-panel';
import { createApiTokenAction } from '@/lib/cms/actions/api-tokens';
import { IDLE_STATE } from '@/lib/cms/actions/state';
import {
  API_TOKEN_EXPIRY_DAYS,
  API_TOKEN_NAME_MAX,
  API_TOKEN_NAME_MIN,
  DEFAULT_API_TOKEN_EXPIRY_DAYS,
} from '@/lib/cms/api-token-options';
import { API_TOKEN_SCOPES, API_TOKEN_SCOPE_LABELS } from '@/lib/cms/api-token-scopes';

/**
 * The form that creates an agent token. Creating needs a recent step-up (the
 * panel above it is only the way to get one; the server decides). The token
 * comes back in the action result and is shown once by `NewTokenPanel`.
 */
export function CreateTokenForm({ endpoint }: { endpoint: string }) {
  const [state, formAction] = useActionState(createApiTokenAction, IDLE_STATE);
  const token = state.ok ? state.payload?.token : undefined;

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Naam"
          htmlFor="api-token-name"
          hint="Waarvoor of voor wie het token dient, bijvoorbeeld “Webmaster-agent”."
        >
          <Input
            id="api-token-name"
            name="name"
            required
            minLength={API_TOKEN_NAME_MIN}
            maxLength={API_TOKEN_NAME_MAX}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Looptijd"
          htmlFor="api-token-expiry"
          hint="Daarna werkt het token niet meer. Je kan altijd vroeger intrekken."
        >
          <Select
            id="api-token-expiry"
            name="expiryDays"
            defaultValue={String(DEFAULT_API_TOKEN_EXPIRY_DAYS)}
          >
            {API_TOKEN_EXPIRY_DAYS.map((days) => (
              <option key={days} value={days}>
                {days} dagen
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">Wat mag de agent?</legend>
        <p className="text-xs text-muted-foreground">
          Zonder keuze kan het token alleen lezen (pagina’s, menu’s, aanbod en andere gegevens die
          niet persoonlijk zijn). Wat je aanvinkt komt daar bovenop, en alleen binnen wat jouw rol
          toelaat.
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          {API_TOKEN_SCOPES.map((scope) => {
            const { label, description } = API_TOKEN_SCOPE_LABELS[scope];
            return (
              <label
                key={scope}
                className="flex items-start gap-2 border border-border bg-background p-3 text-sm"
              >
                <input
                  type="checkbox"
                  name="scopes"
                  value={scope}
                  className="mt-0.5 size-4 rounded border-input accent-primary"
                />
                <span>
                  <span className="font-medium">{label}</span>
                  {scope === 'bookings' ? (
                    <span className="ml-2 text-xs font-medium text-destructive">
                      Persoonsgegevens
                    </span>
                  ) : null}
                  <span className="block text-xs text-muted-foreground">{description}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <StatusMessage state={state} />
      {token ? (
        <NewTokenPanel
          token={token}
          name={state.payload?.tokenName ?? 'Agent'}
          endpoint={endpoint}
        />
      ) : null}

      <div>
        <SubmitButton>Token aanmaken</SubmitButton>
      </div>
    </form>
  );
}
