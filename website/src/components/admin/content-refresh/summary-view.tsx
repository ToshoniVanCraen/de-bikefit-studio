import type { RefreshSummary, RestoreSummary } from '@/lib/content-refresh/types';
import { formatCount, formatMegabytes, formatSeconds, tableRows } from './labels';

const TH = 'border-b border-border px-3 py-2 text-left font-medium';
const TD = 'border-b border-border px-3 py-2';
const NUM = 'border-b border-border px-3 py-2 text-right tabular-nums';

function CountsTable({ caption, counts }: { caption: string; counts: Record<string, number> }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[20rem] border-collapse text-sm">
        <caption className="mb-2 text-left text-sm font-medium">{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className={TH}>
              Tabel
            </th>
            <th scope="col" className={`${TH} text-right`}>
              Rijen
            </th>
          </tr>
        </thead>
        <tbody>
          {tableRows(counts).map(([table, label]) => (
            <tr key={table}>
              <th scope="row" className={`${TD} font-normal`}>
                {label}
              </th>
              <td className={NUM}>{formatCount(counts[table])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NameLine({ label, names }: { label: string; names: string[] }) {
  return (
    <li>
      <span className="font-medium">{label}:</span>{' '}
      {names.length === 0 ? 'geen' : `${names.length} (${names.join(', ')})`}
    </li>
  );
}

/** What a refresh did: counts, services, locations, links, duration, and the cache reminder. */
export function SummaryView({ summary }: { summary: RefreshSummary }) {
  return (
    <div className="flex flex-col gap-4">
      <CountsTable caption="Rijen die nu op staging staan" counts={summary.applied} />
      <ul className="flex flex-col gap-1 text-sm">
        <li>
          <span className="font-medium">Media:</span> {formatCount(summary.media.files)} bestanden,{' '}
          {formatMegabytes(summary.media.bytes)}
        </li>
        <NameLine label="Instellingen geschreven" names={summary.settingsWritten} />
        <NameLine label="Diensten bijgewerkt" names={summary.services.updated} />
        <NameLine label="Diensten nieuw" names={summary.services.created} />
        <NameLine label="Locaties bijgewerkt" names={summary.locations.updated} />
        <NameLine label="Locaties nieuw" names={summary.locations.created} />
        <NameLine label="Koppelingen toegevoegd" names={summary.providerLinksAdded} />
        <li>
          <span className="font-medium">Duur:</span> {formatSeconds(summary.durationMs)}
        </li>
      </ul>
      <p className="text-sm text-muted-foreground">
        Pagina’s worden een paar minuten bewaard: de website kan nog heel even de oude inhoud tonen.
        Een back-up van de vorige inhoud staat hieronder. Zoekmachines blijven buiten: het indexeren
        staat uit.
      </p>
    </div>
  );
}

/** What a restore did. */
export function RestoreView({ summary }: { summary: RestoreSummary }) {
  return (
    <div className="flex flex-col gap-4">
      <CountsTable caption="Rijen die teruggezet zijn" counts={summary.restored} />
      <ul className="flex flex-col gap-1 text-sm">
        <NameLine
          label="Diensten verwijderd (door de verversing aangemaakt)"
          names={summary.servicesRemoved}
        />
        <NameLine
          label="Diensten uitgezet (er hangt nog iets aan)"
          names={summary.servicesDeactivated}
        />
        <NameLine label="Locaties verwijderd" names={summary.locationsRemoved} />
        <NameLine
          label="Locaties uitgezet (er hangt nog iets aan)"
          names={summary.locationsDeactivated}
        />
        <li>
          <span className="font-medium">Duur:</span> {formatSeconds(summary.durationMs)}
        </li>
      </ul>
      <p className="text-sm text-muted-foreground">
        Pagina’s worden een paar minuten bewaard: de website kan nog heel even de vorige inhoud
        tonen.
      </p>
    </div>
  );
}
