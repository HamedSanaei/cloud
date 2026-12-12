# Review stalled hourly renewals

Run the built backend CLI from the API container. Start with the database-only
report. Supply a UTC start within the past 24 days, before the first missed renewal.

```sh
node dist/scripts/hourly-review.js --since <UTC-start>
node dist/scripts/hourly-review.js --since <UTC-start> <case-key>
```

The first command uses a read-only snapshot. It includes current blockers and
recent recovery or alert records for hourly Hetzner subscriptions. Keys are
short subscription fingerprints. Keep the report internal. Check the last paid
period against the renewal schedule, outstanding invoices, duplicate due dates,
renewal and traffic debits, and orphan debits. Investigate discrepancies before
proceeding. The counts cover invoices issued or due in the selected interval.

The second command also reads server state, actions and available CPU samples
from the original project for one uniquely bound case. Verify the resource and
the deletion receipt independently. Missing metrics, zero samples and a gap
between the paid period and deletion cannot establish billable uptime. A 404
alone cannot establish deletion.

## Confirm an independently verified external deletion

Only after approval for the specific case, use the exact UTC finish time from
the successful `delete_server` action.

```sh
node dist/scripts/hourly-review.js --confirm-deleted <UTC-finish> <case-key>
node dist/scripts/hourly-review.js --since <UTC-start>
```

The command fetches the action history and checks for an explicit 404 with
`not_found` in the same project. It has no provider write path. It locks and
rechecks the local records, requires a blocked active server with one unresolved
password reset and matching shutdown alert, and refuses pending renewals or
unsettled invoices. A refusal requires investigation. Never substitute a
different case or timestamp to bypass it.

Verify the local server is terminated, the subscription cancelled, the reset
closed as failed with its original outcome unknown, and the alert resolved.
The command clears temporary server secrets, disables renewal and records an
audit event. Compare the financial counts before and after. It issues no
debits, credits or invoice changes. A repeat with the same evidence returns
`already_reconciled`.
