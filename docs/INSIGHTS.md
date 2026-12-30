# WIVA Insights pilot

Both servers default to off. No replay, screenshots, form values, search terms, viewer IDs, raw exceptions, titles, IP addresses or stream addresses belong in the metrics. Web servers still handle normal request metadata. The LAN rate limiter uses remote addresses in memory only. Use one non-personal alias per installation and unique credentials per deployment. Never commit or package tokens.

## Enable on a test network

1. Run the standalone wiva-cloud/db/insights.sql against a disposable tenant database with the existing tenant schema. This migration is intentionally separate from prebuild. Apply it with a database administrator and grant only the backend role access. Check WIVA_TENANT_ID before starting the server.
2. Set WIVA_INSIGHTS_ENABLED=1 on the cloud server and configure WIVA_INSIGHTS_AGENTS as a server-only JSON object mapping each network alias to an independently generated random token of at least 32 bytes. Do not share keys between networks or tenants. Cloud browser submissions require an active viewer or admin session. Reload after sign-in.
3. For LAN-only measurement set WIVA_INSIGHTS_ENABLED=1 on the Agent and restart. To forward aggregates also set WIVA_INSIGHTS_URL to the HTTPS cloud origin followed by /api/insights and WIVA_INSIGHTS_TOKEN to the matching secret. Use the Windows service environment, never client JavaScript. For rollback, disable the flag, revoke the token and restart both backends.
4. Open a page without video, select consent, start playback, simulate a stall and return. Declining prevents client metrics. Use the privacy control outside playback to withdraw or send a predefined issue category. Withdrawal stops further collection and cannot identify or erase contributions already aggregated.
5. Inspect local Diagnostics and the authenticated cloud /admin/insights dashboard. Measurements include the current UTC hour and the preceding 23 hourly buckets. Empty means no samples. Verify duplicate retries, opt-out, CPU, disk and traffic on a pilot before expanding.

## Metric semantics

- Startup measures play to playing, not a click or proof of a painted frame. Waiting after playback contributes to interruption time. Pause, seeking and background transitions end timing. A short stall between client flushes is included. Dropped frames depend on browser support.
- Repeated presses mean three presses on the same control in 1.2 seconds. Horizontal overflow is sampled once per observed pathname after up to one second. Standard admin, setup and watch paths are grouped. Custom paths may be grouped under other pages. No path or button text is transmitted.
- Reports count events, not unique users. Untrusted LAN clients can skew counts. Do not use them for billing, enforcement or causal attribution.
- Client delivery every 30 seconds and on hide is best effort. Only batches accepted by the Agent are queued on disk. Direct cloud browser submissions do not have offline storage. The Agent retains 168 hourly buckets and retries frozen batches every five minutes while the store is open. Uptake after a restart requires a submission or a diagnostics request. Cloud pruning runs on subsequent writes for the same tenant after 720 hourly buckets. Schedule independent cleanup for inactive deployments. A disabled installation retains existing data unless explicitly purged.
- Node 24 test command from repo root: node --test electron-broadcaster/scripts/insights.test.mjs. Both independent Next applications bundle identical components. The parity test guards against drift.
