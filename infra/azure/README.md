# Azure external healthcheck

The Consumption Logic App probes from outside Cloudflare; the Node CLI runs the same six read-only checks on demand. Neither refreshes Usage Guard, publishes a forecast, changes quotas, or retries failed requests. The workflow defaults to ten minutes (configurable from five to ten), short enough to check between the 30-minute warning and the 45-minute automation cutoff. Schedule and delivery are best effort.

| GET | Healthy result / failure signal |
| --- | --- |
| `/`, forecast-interactions `/health` | HTTP 200 |
| `/api/forecast` | HTTP 200 JSON, a pointer with a JSON object statement and nonblank signature, `0 < remainingMs <= 60000`, and a `no-store` cache directive |
| `/api/calendar` | HTTP 200 JSON signed envelope with the same TTL. `partial` lists events. The producer signs `unavailable` with `events: []` both for verified-empty and for unavailable data. Report `verified_empty` (healthy) only when a healthy joint response for the same publication sequence also has `status: "partial", events: []`. Otherwise alert `calendar_unavailable`, distinct from an HTTP failure. |
| `/api/joint-supply/v2` | HTTP 200 JSON signed envelope with the same TTL, `status: "partial"`, an events array, and a signed `expiresAt` strictly after check time (Unix milliseconds). HTTP 503 `conditional_unavailable` paired with an unavailable calendar raises an alert, not a verified-empty result: the data may be disputed or stale. |
| Usage Guard `/health` | HTTP 200 JSON, `ok: true`, `effectiveAction` normal or warning, and a numeric telemetry age in `[0, 30)` minutes. A stale observation raises an alert even after a completed run. |

The checks validate envelope **structure**, not cryptographic authenticity. Clients still verify signatures and apply their own deadlines and rate limits. The probes never authorize serving data.

## Local check and Discord drill

```bash
node --test infra/azure/external-healthcheck.test.mjs
node infra/azure/external-healthcheck.mjs --dry-run
```

Dry-run performs real GETs but never sends a notification. Exit 0 means all probes passed; 1 means at least one failed. Without `--dry-run`, failures send one combined Discord message if `DISCORD_ALERT_WEBHOOK_URL` or both `DISCORD_BOT_TOKEN` and `DISCORD_ALERT_CHANNEL_ID` are configured. The CLI prints endpoint names, status codes and classifications, not response bodies or credentials.

To test **only** delivery, supply `DISCORD_ALERT_WEBHOOK_URL` through a secret manager/environment and explicitly run `node infra/azure/external-healthcheck.mjs --drill-alert`. This sends one clearly marked synthetic alert and exits 0 only on acknowledged delivery. It performs no probes, does not fall back to a bot token, and cannot be combined with `--dry-run`. Never paste webhook URLs, tokens or email addresses into this repository.

## Deploy the scheduled workflow

Use Azure CLI with Bicep, `jq`, a selected subscription and an existing resource group. Check the active subscription, credit balance, action pricing and budget before applying; a budget alert is not a spending limit. This template creates only the workflow, not a VM, vault, budget or storage account.

```bash
bash infra/azure/deploy-healthcheck.sh "$RG"   # what-if, no deploy
```

Store the Discord webhook URL (or bot token) as a Key Vault secret. Enable ARM template deployment for the vault and grant the deploying principal the required vault deployment permission. Set `AZURE_KEY_VAULT_ID` to the vault resource ID and `AZURE_DISCORD_SECRET_NAME` to the **secret name**, never the value. Only a Key Vault reference is passed to Azure CLI. The workflow uses secure parameters and hides Discord request/response data in run history.

```bash
bash infra/azure/deploy-healthcheck.sh "$RG" --bind-webhook
# Review the what-if target and changes; only then:
bash infra/azure/deploy-healthcheck.sh "$RG" --bind-webhook --apply
```

For bot delivery, replace `--bind-webhook` with `--bind-discord-token --channel-id "$DISCORD_ALERT_CHANNEL_ID"`. Applying requires one explicitly selected binding. Inspect each `result_*` action in Logic App run history to diagnose a failure. An unhealthy cycle remains failed even if its alert was delivered. Nothing is automatically deployed or drilled by the tests.
