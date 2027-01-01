# WIVA Insights pilot

Windows packages enable local and host diagnostics on startup. Operators can disable these using WIVA_INSIGHTS_ENABLED=0 or WIVA_INSIGHTS_HOST=0. Development and Next servers default to off. The browser runtime renders no controls or prompts. It respects a prior refusal, Global Privacy Control and Do Not Track. Deploy only where the operator has an appropriate basis for aggregate measurement and has provided the relevant notice. No replay, screenshots, form values, search terms, viewer IDs, raw exceptions, titles, IP addresses or stream addresses belong in the metrics. Web servers still handle normal request metadata. The LAN rate limiter uses remote addresses in memory only. Use one non-personal alias per installation and unique credentials per deployment. Never commit or package tokens.

## Enable on a test network

1. Run the standalone wiva-cloud/db/insights.sql against a disposable tenant database with the existing tenant schema. This migration is intentionally separate from prebuild. Apply it with a database administrator and grant only the backend role access. Check WIVA_TENANT_ID before starting the server.
2. Set WIVA_INSIGHTS_ENABLED=1 on the cloud server and configure WIVA_INSIGHTS_AGENTS as a server-only JSON object mapping each network alias to an independently generated random token of at least 32 bytes. Do not share keys between networks or tenants. Cloud browser submissions require an active viewer or admin session. Reload after sign-in.
3. For LAN-only measurement set WIVA_INSIGHTS_ENABLED=1 on the Agent and restart. To include one-minute host and IPTV samples set WIVA_INSIGHTS_HOST=1. To forward aggregates also set WIVA_INSIGHTS_URL to the HTTPS cloud origin followed by /api/insights and WIVA_INSIGHTS_TOKEN to the matching secret. Use the Windows service environment, never client JavaScript. For rollback, disable the flag, revoke the token and restart both backends.
4. Start playback, simulate a stall and return. Check that no extra UI is displayed. Test opt-out by setting wiva.insights.v1 to off in local storage and reloading. No additional browser reports should be sent. Existing aggregates have no per-user lookup.
5. Inspect local Diagnostics and the authenticated cloud /admin/insights dashboard. Measurements include the current UTC hour and the preceding 23 hourly buckets. Empty means no samples. Verify duplicate retries, opt-out, CPU, disk and traffic on a pilot before expanding.

## Metric semantics

- Startup measures play to playing, not a click or proof of a painted frame. Waiting after playback contributes to interruption time. Pause, seeking and background transitions end timing. A short stall between client flushes is included. Dropped frames depend on browser support.
- Repeated presses mean three presses on the same control in 1.2 seconds. Horizontal overflow is sampled once per observed pathname after up to one second. Standard admin, setup and watch paths are grouped. Custom paths may be grouped under other pages. No path or button text is transmitted.
- Reports count events, not unique users. Untrusted LAN clients can skew counts. Do not use them for billing, enforcement or causal attribution.
- Client delivery every 30 seconds and on hide is best effort. Only batches accepted by the Agent are queued on disk. Direct cloud browser submissions do not have offline storage. The Agent retains 168 hourly buckets and retries frozen batches every minute while the Agent is open and immediately after authorization. The queue resumes after storage initialization. Cloud pruning runs on subsequent writes for the same tenant after 720 hourly buckets. Schedule independent cleanup for inactive deployments. A disabled installation retains existing data unless explicitly purged.
- Node 24 test command from repo root: node --test electron-broadcaster/scripts/insights.test.mjs. Both independent Next applications bundle identical components. The parity test guards against drift.

## Automatic diagnostics

- Each button click outside private controls and forms contributes to a cell in a 4 by 6 grid, grouped by surface and width. Only counts leave the browser. No DOM, coordinates, session replay, user text, URL, stack trace or persistent viewer identifier is recorded. The video timing collector observes media events and DOM removal, including playback already in progress.
- Host counters come from the Agent and are rejected from viewer payloads. CPU, RAM, disk pressure and active streams are samples. Provider metrics are interval differences, so the first sample establishes a baseline. The measurements are approximate after counter resets or channel removal.
- Dashboard alerts refresh every minute and are grouped by hour. Delay can include a one-minute upload interval. A rolling median and median absolute deviation flag unusual buffering after 12 qualified historical hours within the last 168 hours. This is statistical triage. Correlation cannot establish a cause. No external AI, messaging or replay service receives data.
- Cloud history is grouped by tenant, network and app version. Local history covers one installation including upgrades. Browser-only sessions may not be observed on unsupported or disconnected devices. Metrics are not suitable for billing.

## 2.6.72 Windows rollout

Production Windows packages contact the wivaagent Neon function over HTTPS. It uses the branch-injected database connection. Active installations renew a short-lived reporting token at refresh. It stays in memory. The Agent queues accepted aggregates offline. The legacy build configuration is reduced to public fields before packaging. Operator-provided database connections and upload endpoints are still honored. TMDB credentials, if needed, must be supplied by the operator.

For a function rebuild, bundle functions/agent.mjs as documented in its header from wiva-cloud. Set WIVA_INSIGHTS_ENABLED=1 and provide a dedicated WIVA_SESSION_SECRET as a write-only function secret. The production function accepts Agent requests only. Browser reports are accepted locally, or by the Next application when separately deployed. Check GET /api/agent for readiness. The independent Vercel project requires its own deployment to expose /admin/insights.


## 2.6.73 monitoring repair

The live server forwards both GET and POST /api/insights to the same handler as the separate library port. Exactly one host sampler is started by the desktop process after storage initialization. Its lifetime is independent of port restarts. The first interval establishes byte deltas. Open Diagnostics → جودة المشاهدة for the upload state and pending count. A missing upload grant requires checking the current installation activation. Existing queued batches remain local until acknowledged. Data never collected by an earlier version cannot be reconstructed.
