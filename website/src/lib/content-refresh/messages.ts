/**
 * What an admin reads when a refresh or restore stops. One short Dutch
 * sentence per fixed engine code, never a database message, a table, a
 * statement or content; every sentence says whether anything changed.
 * Pure and client-safe.
 */
import { ENGINE_FAILURES, PLAN_REFUSALS, type EngineFailureCode } from './plan-types';

export type RefreshActionKind = 'refresh' | 'restore';

const PLAN_MESSAGE =
  'De inhoud van productie past niet bij die van staging (een id of verwijzing klopt niet). Er is niets veranderd. Meld dit aan de beheerder.';

const COMMON: Record<Exclude<EngineFailureCode, (typeof PLAN_REFUSALS)[number]>, string> = {
  locked: 'Er loopt al een verversing of herstelactie. Probeer het over enkele minuten opnieuw.',
  source_unreadable: 'Productie kon niet worden gelezen. Er is niets veranderd.',
  source_changed:
    'De inhoud van productie veranderde tijdens het lezen. Er is niets veranderd. Probeer het opnieuw.',
  target_unreadable: 'Staging kon niet worden gelezen. Er is niets veranderd.',
  batch_too_large:
    'De inhoud van productie is te groot om in één keer te verversen. Er is niets veranderd. Meld dit aan de beheerder.',
  verify_failed:
    'De controle na het kopiëren klopte niet. Alles is teruggedraaid, er is niets veranderd.',
  apply_failed: 'Het verversen is mislukt. Er is niets veranderd.',
  no_backup: 'Er is nog geen back-up om terug te zetten.',
};

export function failureMessage(code: EngineFailureCode, kind: RefreshActionKind): string {
  if ((PLAN_REFUSALS as readonly string[]).includes(code)) return PLAN_MESSAGE;
  const message = COMMON[code as keyof typeof COMMON];
  if (code === 'apply_failed' && kind === 'restore') {
    return 'Het terugzetten is mislukt. Er is niets veranderd.';
  }
  return message ?? COMMON.apply_failed;
}

/** Every code has a message (the test iterates this). */
export const ALL_FAILURE_CODES = ENGINE_FAILURES;
