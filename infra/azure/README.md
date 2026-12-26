# Azure external healthcheck

The Consumption Logic App probes from outside Cloudflare. The Node CLI runs the same six read-only checks on demand. Neither refreshes Usage Guard, publishes a forecast, changes quotas, or retries failed requests. The workflow defaults to ten minutes (configurable from five to ten), short enough to check between the 30-minute warning and the 45-minute automation cutoff. Schedule and delivery are best effort.

| GET | Healthy result / failure signal |
| --- | --- |
| `/`, forecast-interactions `/health` | HTTP 200 |
| `/api/forecast` | HTTP 200 JSON, a pointer with a JSON object statement and nonblank signature, `0 < remainingMs <= 60000`, and a `no-store` cache directive |
| `/api/calendar` | HTTP 200 JSON signed envelope with the same TTL. `partial` lists events. The producer signs `unavailable` with `events: []` both for verified-empty and for unavailable data. Report `verified_empty` (healthy) only when a healthy joint response for the same publication sequence also has `status: "partial", events: []`. Otherwise alert `calendar_unavailable`, distinct from an HTTP failure. |
| `/api/joint-supply/v2` | HTTP 200 JSON signed envelope with the same TTL, `status: "partial"`, an events array, and a signed `expiresAt` strictly after check time (Unix milliseconds). HTTP 503 `conditional_unavailable` paired with an unavailable calendar raises an alert, not a verified-empty result: the data may be disputed or stale. |
| Usage Guard `/health` | HTTP 200 JSON, `ok: true`, `effectiveAction` normal or warning, and a numeric telemetry age in `[0, 30)` minutes. A stale observation raises an alert even after a completed run. |

The checks validate envelope **structure**, not cryptographic authenticity. Clients still verify signatures and apply their own deadlines and rate limits. The probes never authorize serving data.

## Scheduled notifications

The workflow reads six independent verdicts on every run. A failed probe keeps the run failed in Azure even when the current Discord notice would repeat an earlier one. The local CLI reports the same advisory verdict as the scheduled checks.

* Before 30 minutes, an explicitly verified sample-only failure is `sampled_pending`. It leaves the guard's `ok: false`, safety deadlines and failed run intact. This verdict requires a normal guard, a matching failure code and `sampledMeasurementDeferred: true`. Older responses and other errors remain actionable. At 30 minutes Azure owns the delay notice. The independent worker and mail alerts remain available for restrictions, other faults and escalation at 45 minutes.

* A failed guard run is identified by its timestamp, reviewed error code and effective action. The 30-minute threshold has its own signal. While stale, the last good observation, failure reason and enforcement action identify the incident. Age alone cannot repeat it.
* A new service failure, a changed HTTP status, a different guard reason or a change in protection triggers a fresh alert on that check. The six outcomes share one message. Calendar `partial` counts as healthy.
* When some services recover, their entries are removed silently. A subsequent failure of one of those services raises a new alert. The first fully healthy check after an acknowledged incident sends one recovery.
* A private block blob at `nikke-healthcheck-state/current.json` stores version 1, acknowledged failure keys (`sent`), the in-flight keys (`pending`) and a short claim expiry (`until`). It contains no request bodies, secrets or user identifiers. Check the storage account's normal retention policies for old blob versions.
* Each run reads once in parallel with the probes. An initial empty receipt or a partial recovery takes one conditional write. An alert takes one conditional claim and a second write after Discord HTTP 200 or 204. Stable healthy and repeated unhealthy checks do no writes. An interrupted claim expires after 90 seconds. Simultaneous writers use `If-None-Match` or `If-Match`.
* A storage outage leaves the run failed and lets actual incidents through. Recovery requires a readable prior incident and a successful claim. If Discord accepts a message but the acknowledgment or final write is lost, a later run can repeat it. No receipt gets marked as delivered on a rejected send. An independently reported healthy result cannot confirm a lost delivery.

Use the Logic Apps run history to inspect `result_*`, `decision`, `reservation`, and `save_delivery`. An initial `read_receipt` 404 is expected only when `create_receipt` succeeds. Check the private container, identity scope and network access on 403. For repeated 412 responses check for overlapping invocations. The webhook action protects both inputs and outputs.

## Local check and Discord drill

```bash
node --test infra/azure/*.test.mjs
node infra/azure/external-healthcheck.mjs --dry-run
```

Dry-run performs real GETs but never sends a notification. Exit 0 means all probes passed. Exit 1 means at least one failed. Without `--dry-run`, failures send one combined Discord message if `DISCORD_ALERT_WEBHOOK_URL` or both `DISCORD_BOT_TOKEN` and `DISCORD_ALERT_CHANNEL_ID` are configured. The CLI prints endpoint names, status codes and classifications, not response bodies or credentials.

To test **only** delivery, supply `DISCORD_ALERT_WEBHOOK_URL` through a secret manager/environment and explicitly run `node infra/azure/external-healthcheck.mjs --drill-alert`. This sends one clearly marked synthetic alert and exits 0 only on acknowledged delivery. It performs no probes, does not fall back to a bot token, and cannot be combined with `--dry-run`. Never paste webhook URLs, tokens or email addresses into this repository.

## Deploy the scheduled workflow

Use Azure CLI with Bicep and `jq`. Check the selected subscription, resource group, workflow location and billing before applying. Set `AZURE_HEALTHCHECK_STATE_ACCOUNT` to an existing HTTPS-only storage account in this group. Its blob endpoint must be reachable by the workflow. Set `AZURE_HEALTHCHECK_LOCATION` if the workflow location differs from the group default. Keep the deployment mode incremental.

Store the Discord webhook or bot token in Key Vault. Set `AZURE_KEY_VAULT_ID` to the vault resource ID and `AZURE_DISCORD_SECRET_NAME` to the secret **name**. Enable template deployment for the vault and grant the deploying principal the required vault deployment permission. The script passes only the reference. For bot mode replace `--bind-webhook` with `--bind-discord-token --channel-id "$DISCORD_ALERT_CHANNEL_ID"`.

### One-time setup

Confirm that the dedicated container name is free. Preview and review before applying. Bootstrap keeps the original notification path while creating the private container, enabling the workflow's system-assigned identity and granting Storage Blob Data Contributor only at that container. It requires permission to provision that scope. Existing storage accounts, access keys and other containers stay unchanged.

```bash
bash infra/azure/deploy-healthcheck.sh "$RG" --bind-webhook --bootstrap-receipts
bash infra/azure/deploy-healthcheck.sh "$RG" --bind-webhook --bootstrap-receipts --apply
```

Check the role assignment and allow time for permission propagation before activating. Reuse the existing identity and receipt on future updates.

### Activate or update

```bash
bash infra/azure/deploy-healthcheck.sh "$RG" --bind-webhook
bash infra/azure/deploy-healthcheck.sh "$RG" --bind-webhook --apply
```

Confirm that only the intended workflow changes. After activation verify receipt initialization and a successful read on the next scheduled check. Healthy runs must skip Discord. To roll back only the delivery policy add `--stateless` to both commands. The prior receipt remains in storage. Review outstanding incidents before re-enabling stateful notifications.

### Guard diagnostics

The guard stores fixed codes in `usage_guard_runs.error_code`. Common interval rejections end in `sampled`, `mismatch`, `workers`, `http`, `graphql`, `timeout` or `transport`. Otherwise the guard uses a reviewed code or a bounded stage fallback. A rejection cannot advance the last approved observation. Keep `healthcheck-reasons.json` aligned with the reviewed guard codes in `shared/errorCodes.ts`. Unrecognized values render as `unclassified`.

See Microsoft's [managed identity guidance](https://learn.microsoft.com/en-us/azure/logic-apps/authenticate-with-managed-identity), [container-scoped access](https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access) and [blob concurrency guidance](https://learn.microsoft.com/en-us/azure/storage/blobs/concurrency-manage).
