/**
 * Personal status (Watching / Completed / Dropped) changes for one show.
 *
 * - Optimistic: `apply` shows the chosen status synchronously, before any request.
 * - Serialized, latest choice wins: one save is in flight at a time. Taps made meanwhile collapse into the latest one,
 *   which is sent once the current save answers, unless the server already holds it. Requests therefore reach the
 *   server in tap order and a stale answer can never become the final state.
 * - Rollback: when a save fails, the last status the server confirmed is shown again and queued taps are dropped.
 * - `observe` takes status changes made elsewhere (automatic Watching <-> Completed) while nothing is pending.
 * - `dispose` ignores every later answer (the dialog closed or switched show).
 *
 * Values are `{ status, completed }` pairs so a legacy record (status null, completed true) rolls back exactly.
 */
export const effectiveStatus = value => value ? value.status || (value.completed ? 'completed' : null) : null;

export function createStatusMutation({ confirmed: initial, save, apply, settled, failed }) {
  let confirmed = { status: initial?.status ?? null, completed: !!initial?.completed };
  let queued = null;
  let inFlight = false;
  let disposed = false;
  let choices = 0;

  const send = () => {
    const want = queued;
    queued = null;
    inFlight = true;
    save(want.status).then(result => {
      if (disposed) return;
      inFlight = false;
      confirmed = { status: result.show.status ?? null, completed: !!result.show.completed };
      if (queued && effectiveStatus(queued) !== effectiveStatus(confirmed)) { send(); return; }
      queued = null;
      // The server's answer is the truth for this show (it equals the latest choice unless something else changed it).
      apply(confirmed);
      settled(result);
    }, error => {
      if (disposed) return;
      inFlight = false;
      queued = null;
      apply(confirmed);
      failed(error, confirmed, want);
    });
  };

  return {
    /** Show `status` at once and save it (after the save in flight, if any). */
    select(status) {
      if (disposed) return;
      choices++;
      queued = { status, completed: status === 'completed' };
      apply(queued);
      if (!inFlight) send();
    },
    /** A save is in flight or waiting. */
    get pending() { return inFlight || queued !== null; },
    /** Count of choices made so far (a follow-up started for an older choice is stale when this has moved on). */
    get choices() { return choices; },
    get confirmed() { return confirmed; },
    /** A status change confirmed outside this controller; ignored while a choice is pending. */
    observe(value) { if (!disposed && !inFlight && queued === null) confirmed = { status: value?.status ?? null, completed: !!value?.completed }; },
    dispose() { disposed = true; },
  };
}
