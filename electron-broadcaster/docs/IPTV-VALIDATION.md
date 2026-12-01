# IPTV continuity and capacity validation

The agent reads an IPTV source on demand, creates a shared local adaptive HLS
relay, and distributes its segments over the LAN. Local/cloud aliases with the
same URL, effective headers and channel transfer quota share that ingest.
Viewer requests continue to enforce enabled-channel and entitlement checks.

Three local qualities are generated from one decoder input: 360p (200 kbit/s
video, 48 kbit/s audio), 480p (750/96), and 720p (1800/128). Actual transport
bandwidth includes HLS/HTTP overhead and encoder variation. The 360p profile
trades image detail for continuity. The player starts at the lowest quality and
adapts to measured delivery bandwidth.

Playback waits until every quality has at least 18 seconds locally available.
The relay retains 30 two-second segments per quality plus a bounded deletion
margin. Memory caching is limited to 24 segments/32 MiB per worker. Workers stop
after 60 seconds without demand; stalled output is retired after 90 seconds.
The number of simultaneous source workers is bounded (four by default). The
three renditions require CPU capacity, especially with multiple channels.

## Local measurements on 2026-12-01

These are bounded tests of the repaired local runtime on the development
Windows machine, rather than a guarantee for every installation or provider.

| Test | Result |
| --- | --- |
| 100 simulated local viewers, 47.077 seconds | 2,300 segments; 0 request errors; p95 962 ms; p99 1,746 ms; RSS about 232 MiB |
| 200 simulated local viewers, 46.904 seconds | 4,600 segments; 0 request errors; p95 990 ms; p99 1,378 ms; RSS about 239 MiB |
| 200 page requests | 0 errors; p95 310 ms |
| 200 viewer-state requests | 0 errors; p95 668 ms |
| Browser media limited to 500 kbit/s, 120 ms latency plus periodic jitter, 360p | 319.22 seconds wall time versus 318.995 seconds of video progress; one continuous played range; about 40 seconds forward buffer at the final sample |

Both load tests reported one shared ingest. Simulated clients used loopback
HTTP and do not test 200 physical Wi-Fi radios. The host's observed Wi-Fi link
rate was 217 Mbit/s; this is a negotiated rate, not measured usable throughput.
Two hundred 720p viewers need roughly 386 Mbit/s before network overhead, so
that Wi-Fi link cannot establish this capacity. Use a wired host and adequately
sized access points, then test real devices across the intended coverage area.

The source still needs one internet connection per active source. Viewer media
requests stay on the LAN, but LAN delivery is unicast: bandwidth grows with the
number and quality of viewers. A provider outage longer than the local buffer,
insufficient sustained Wi-Fi throughput, or CPU saturation can still interrupt
playback. A one-bar signal alone cannot establish whether delivery is adequate.

## Repeatable regression checks

- `npm run ci`: runtime/API, telemetry persistence, import, relay lifecycle,
  source changes, redirect handling, UI contracts/typecheck and production audit.
- `npm run test:iptv:player`: decoded-frame readiness, MSE/native selection,
  recovery without fragment cancellation and stale callback cleanup.
- `npm run test:iptv:adaptive`: actual bundled FFmpeg encodes three qualities,
  decodes H.264/AAC and silent input, and verifies an owned timestamp-hole fixture.
- CI additionally builds the web UI, exercises browser workflows, runs its
  load baseline, and builds a Windows package before automatic stable tagging.

All checked-in fixtures use owned generated media or reserved example domains.
No real provider URL, account, playlist or private runtime configuration belongs
in this validation document or the regression scripts.
