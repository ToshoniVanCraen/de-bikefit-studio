import type { RefreshPreview } from '@/lib/content-refresh/types';
import { formatCount, formatMegabytes, tableRows } from './labels';

const TH = 'border-b border-border px-3 py-2 text-left font-medium';
const TD = 'border-b border-border px-3 py-2 align-top';
const NUM = 'border-b border-border px-3 py-2 text-right tabular-nums';

function Names({ summary, names }: { summary: string; names: string[] }) {
  if (names.length === 0) return null;
  return (
    <details className="mt-1 text-xs text-muted-foreground">
      <summary className="cursor-pointer">{summary}</summary>
      <p className="mt-1 break-words">{names.join(', ')}</p>
    </details>
  );
}

/** The result of the dry run: counts per table and what happens to settings, services, locations and links. */
export function PreviewView({ preview }: { preview: RefreshPreview }) {
  const rows = tableRows(preview.source, preview.current);
  const { settings, services, locations } = preview;

  return (
    <div className="flex flex-col gap-5">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[28rem] border-collapse text-sm">
          <caption className="mb-2 text-left text-sm font-medium">
            Aantal rijen per tabel: productie en staging nu
          </caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>
                Tabel
              </th>
              <th scope="col" className={`${TH} text-right`}>
                Productie
              </th>
              <th scope="col" className={`${TH} text-right`}>
                Staging nu
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([table, label]) => (
              <tr key={table}>
                <th scope="row" className={`${TD} font-normal`}>
                  {label}
                </th>
                <td className={NUM}>{formatCount(preview.source[table])}</td>
                <td className={NUM}>{formatCount(preview.current[table])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="text-sm">
        <span className="font-medium">Media:</span> {formatCount(preview.media.files)} bestanden,{' '}
        {formatMegabytes(preview.media.bytes)} op productie.
      </p>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[28rem] border-collapse text-sm">
          <caption className="mb-2 text-left text-sm font-medium">
            Wat er met instellingen, diensten en locaties gebeurt
          </caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>
                Onderdeel
              </th>
              <th scope="col" className={`${TH} text-right`}>
                Wijzigt
              </th>
              <th scope="col" className={`${TH} text-right`}>
                Nieuw
              </th>
              <th scope="col" className={`${TH} text-right`}>
                Blijft zoals het is
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row" className={`${TD} font-normal`}>
                Instellingen
                <Names summary="Welke instellingen wijzigen" names={settings.changed} />
                <Names summary="Welke instellingen blijven staan" names={settings.kept} />
              </th>
              <td className={NUM}>{formatCount(settings.changed.length)}</td>
              <td className={NUM}>–</td>
              <td className={NUM}>
                {formatCount(settings.unchanged.length)} gelijk, {formatCount(settings.kept.length)}{' '}
                behouden
              </td>
            </tr>
            <tr>
              <th scope="row" className={`${TD} font-normal`}>
                Diensten
                <Names summary="Welke diensten nieuw zijn" names={services.created} />
                <Names
                  summary="Welke diensten enkel op staging staan"
                  names={services.stagingOnly}
                />
              </th>
              <td className={NUM}>{formatCount(services.updated.length)}</td>
              <td className={NUM}>{formatCount(services.created.length)}</td>
              <td className={NUM}>{formatCount(services.stagingOnly.length)} enkel op staging</td>
            </tr>
            <tr>
              <th scope="row" className={`${TD} font-normal`}>
                Locaties
                <Names summary="Welke locaties nieuw zijn" names={locations.created} />
                <Names
                  summary="Welke locaties enkel op staging staan"
                  names={locations.stagingOnly}
                />
              </th>
              <td className={NUM}>{formatCount(locations.updated.length)}</td>
              <td className={NUM}>{formatCount(locations.created.length)}</td>
              <td className={NUM}>{formatCount(locations.stagingOnly.length)} enkel op staging</td>
            </tr>
            <tr>
              <th scope="row" className={`${TD} font-normal`}>
                Koppelingen aanbieder en dienst
                <Names summary="Welke koppelingen erbij komen" names={preview.providerLinks} />
              </th>
              <td className={NUM}>–</td>
              <td className={NUM}>{formatCount(preview.providerLinks.length)}</td>
              <td className={NUM}>–</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        De koppelingen komen er alleen bij als je de keuze hieronder aan laat staan.
      </p>
    </div>
  );
}
