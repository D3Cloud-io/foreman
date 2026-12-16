import { useState } from 'react';
import { Alert, Button, Checkbox, Cluster } from '@d3cloud/ui';
import { Check } from 'lucide-react';
import type { AttributionSource, BulkAttributionResult } from '@foreman/shared';
import { foreman } from '../lib/api';
import { useMutate } from '../lib/mutate';
import { plural } from '../ui/status';

/**
 * Rule on a whole review queue at once (FRM-T-033) — on a project's Activity and on Triage → Review.
 *
 * **Two strengths of guess, offered apart.** A commit message that cites the task is close to a
 * declaration; a file overlap is a hint, and the queue says so on every row. So the primary action
 * confirms what was cited, a hint is swept up only when the box is ticked, and the hints have their
 * own "reject" — the usual answer to a hint nobody is going to read one by one.
 *
 * **Undoable, so not asked twice.** The ladder (FRM-T-18.4): what can be undone acts at once and
 * offers Undo. The toast's one Undo reverses the whole batch, leaving any row ruled on since.
 */

export type BulkScope =
  | { readonly project: string }
  | { readonly group: string; readonly project?: string }
  | { readonly everywhere: true };

/** Strong: the task was named — by the agent that did the work, or in the commit message. */
const CITED: readonly AttributionSource[] = ['declared', 'message'];
const HINTS: readonly AttributionSource[] = ['file_overlap'];

export function BulkRuling({
  scope,
  bySource,
  where,
  onDone,
}: {
  scope: BulkScope;
  bySource: Readonly<Record<AttributionSource, number>>;
  /** Where, in words, for the toast: "SHP", "the Platform group", "every project". */
  where: string;
  /** Re-read the queue after a ruling and after its undo. */
  onDone: () => void;
}) {
  const [withHints, setWithHints] = useState(false);
  const [busy, setBusy] = useState<'confirm' | 'reject' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { mutate } = useMutate();

  const cited = bySource.declared + bySource.message;
  const hints = bySource.file_overlap;
  const confirming = cited + (withHints ? hints : 0);
  if (cited + hints === 0) return null;

  const run = (ruling: 'confirm' | 'reject', sources: readonly AttributionSource[], what: string) => {
    setBusy(ruling);
    setFailure(null);
    void mutate<BulkAttributionResult>({
      subject: what,
      run: () => foreman.bulkRuleAttributions({ ruling, sources: [...sources], ...scope }),
      message: (result) =>
        `${ruling === 'confirm' ? 'Confirmed' : 'Rejected'} ${plural(result.count, 'attribution', 'attributions')} in ${where}` +
        (result.byProject.length > 1
          ? ` — ${result.byProject.slice(0, 4).map((p) => `${p.code} ${String(p.count)}`).join(', ')}${result.byProject.length > 4 ? ', …' : ''}`
          : ''),
      refresh: onDone,
      signals: true,
      undone: `Undone — those attributions are waiting to be reviewed again`,
      failure: 'inline',
    })
      .then((outcome) => {
        if (!outcome.ok && outcome.inFlight !== true) setFailure(outcome.message);
      })
      .finally(() => { setBusy(null); });
  };

  return (
    <div className="fm-bulk-ruling">
      <Cluster gap="8">
        {confirming === 0 ? null : (
        <Button
          size="sm"
          variant="primary"
          disabled={busy !== null}
          loading={busy === 'confirm'}
          onClick={() => {
            run('confirm', withHints ? [...CITED, ...HINTS] : CITED, `${plural(confirming, 'attribution', 'attributions')} in ${where}`);
          }}
        >
          {withHints ? `Confirm all ${String(confirming)}` : `Confirm all ${String(cited)} cited`}
        </Button>
        )}
        {hints === 0 ? null : (
          <>
            <Checkbox
              label={`Include ${plural(hints, 'file-overlap hint', 'file-overlap hints')}`}
              checkIcon={<Check />}
              checked={withHints}
              disabled={busy !== null}
              onCheckedChange={(next) => { setWithHints(next === true); }}
            />
            <Button
              size="sm"
              disabled={busy !== null}
              loading={busy === 'reject'}
              onClick={() => {
                run('reject', HINTS, `${plural(hints, 'hint', 'hints')} in ${where}`);
              }}
            >
              {`Reject all ${String(hints)} hints`}
            </Button>
          </>
        )}
      </Cluster>
      {failure === null ? null : (
        <Alert tone="danger" title="That was not recorded" dynamic>
          {failure}
        </Alert>
      )}
    </div>
  );
}
