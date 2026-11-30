# November 2026 loan status reconciliation

This one-time administrative data repair copies recorded Google Sheet outcomes into matching CRM requests. It does not make lending decisions or create sales. The normal intake mirror and Sheet polling behavior remain unchanged.

Source: spreadsheet `1M2axJmy54eQ7ksUS-6bZLACftqkWHFQ4tj82h88DPbk`, November 2026 rows from the web and online-request tabs. Source snapshots and reports contain private customer data and belong under ignored `artifacts/`, never in Git.

## Matching and protection

- Require a unique normalized phone and original request timestamp. Online Sheet serial dates are converted with the existing importer's millisecond rounding; formatted display seconds are insufficient.
- Cross-check product, nonempty registration numbers and the web tab's CRM marker. Conflicting markers never override identity fields.
- Skip blank/unknown statuses, duplicate identities, conflicting source rows, deleted/suppressed requests, linked inventory sales and requests with manual status edits.
- Only replace `new`. Already matching records are a no-op. Other CRM statuses require a separate history review.
- Preserve names, registration, owners, contact history and active followup fields. Closed outcomes clear followup. Do not invent calls, assignments or appointments.
- Record a `sheet_update` activity with the source row URL and original note. Historical `won` is explicitly identified as a Sheet outcome with no new sale, inventory movement or SMS. This is an archival data repair, not the normal sale confirmation workflow.

## Review

The prepared source JSON contains `{spreadsheetId, month, rows}`. Each row has its tab kind (`web`/`online`), actual sheet row number, phone, registration (`reg`), product, original status and note. Web rows include the AA marker when present; online rows include `createdUtc` calculated from the original numeric Sheet serial.

```sh
node --test tests/loan-sheet-reconciliation.test.mjs
node scripts/reconcile-loan-statuses.mjs SOURCE.json --export CRM_EXPORT.json --out artifacts/reconciliation/offline
node --env-file=/srv/antmall-crm/shared/production.env scripts/reconcile-loan-statuses.mjs SOURCE.json --out artifacts/reconciliation/live-review
```

Offline CSV-normalized exports lack live versions and protection flags, so offline plans cannot be applied. The live dry-run reads MySQL, produces a private before-snapshot and plan, and prints aggregate counts plus a SHA-256. Review the changes and blocked rows before applying.

## Apply and verify

Use a different, new output directory for each invocation. Existing reports are never overwritten. Use the live dry-run SHA:

```sh
node --env-file=/srv/antmall-crm/shared/production.env scripts/reconcile-loan-statuses.mjs SOURCE.json --out artifacts/reconciliation/applied --apply --plan-sha REVIEWED_SHA
```

The source and current live changes must reproduce the reviewed SHA. The transaction takes the application's `crm_write_lock`, rejects concurrent changes, checks every affected row and preserves all other lead fields. Inventory sales, stock movements, direct sale requests and SMS rules are fingerprinted before and after. No SMS API, notification helper or sale confirmation function is invoked. Only `leads` and corresponding audit activities are written.

`pending-commit.json` is written before commit; `applied.json` is written after commit and status readback. If the connection fails during commit, do not assume rollback or blindly retry: inspect the saved activity IDs and live statuses first. An additional database backup should be retained on the server before the run.

Rollback, if required, must check that each record still has this repair's version and activity before restoring the saved prior fields. Never restore an entire database over subsequent business activity.
