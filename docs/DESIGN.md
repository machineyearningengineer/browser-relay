# Design decisions

One Rust actor owns each browser's control state. Clients can disappear independently. The service accepts commands on a private agent socket and a separate viewer socket. Driver code runs outside the actor. The CLI, MCP adapter and web viewer use Node. The default Playwright driver uses Chromium's change-driven screencast. One unacknowledged frame per viewer bounds visual backlog. Input is ordered. Normal browsing doesn't require a viewer.

## What transfers from other projects

- [Rex program resume](https://www.superlogical.com/rex/docs/build/program-resume) distinguishes a resume description from permission to execute. Reconnect by session name and verify state before driving.
- [Mosh](https://mosh.org/) synchronizes current state. [Mosshi](https://github.com/BasisResearch/mosshi) keeps agent sessions host-side and checks before resending. Keep the latest frame, identify the last action, never automatically resend clicks.
- [T3 remote environments](https://github.com/pingdotgg/t3code/blob/main/docs/internals/05_remote.md) separate host identity from the route. Use existing SSH host verification and Unix sockets. Opening a new route does not create a new browser.
- [agent-browser](https://github.com/vercel-labs/agent-browser), [Playwright MCP](https://github.com/microsoft/playwright-mcp) and [Stagehand](https://github.com/browserbase/stagehand) favor observation before action. Use short references, declarative operations and compact structured page state.
- [Dots](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot), [Browserbase](https://docs.browserbase.com/features/session-live-view), [Browser Use](https://browser-use.com/features/live-view) and [Steel](https://github.com/steel-dev/steel-browser) make the human view part of the session. [Cua](https://cua.ai/docs/cua-sdk/guides/desktop) illustrates why a whole desktop needs its own isolation and input model. This viewer covers browser page content only.

## Reuse browser automation

[agent-browser](https://agent-browser.dev/streaming) already provides a native CDP daemon, short references, a dashboard and interactive streaming. In a synthetic test with 0.45.0 a viewer clicked a counter, then the CLI read and clicked it again while the viewer stayed connected. Shared input works. Exclusive handoff still requires a coordinator. Keep any backend command, stream and debugging endpoints private to the driver so clients cannot bypass ownership. A driver must pass the same takeover, stale action, privacy and disconnect tests before replacing the default.

[Steel](https://steel.dev/docs/observability/hand-control-to-a-human) verifies a page condition after a human step. [Browser Use](https://docs.browser-use.com/cloud/agent/human-in-the-loop) separates a checkpoint from browser lifetime. [Browserless](https://docs.browserless.io/baas/monitor-sessions/hybrid-automation) separates viewer expiry from session expiry. Treat handback as permission to inspect. Verify the intended result before taking another action. A disappearing viewer never signals completion.

[browser-handoff](https://github.com/synacktraa/browser-handoff) distinguishes a request that nobody opened from an unfinished human step. Its passthrough mode can reuse a hosted viewer. Only delegate viewing where the host can enforce the same ownership rules. [Steel’s screencast source](https://github.com/steel-dev/steel-browser/blob/60ad2f1e11458f2843bc877864b4edefe9e9efee/api/src/plugins/browser-socket/page-screencast.ts) paces frame acknowledgements upstream. Our driver currently acknowledges every frame before coalescing delivery. Measure encoder CPU and input latency on busy pages before changing that timing.

## Budget for persistent sessions

Each running session owns a Chromium profile, a driver and a relay. Closing the last viewer stops the screencast. The browser keeps running so a human can resume the same page. Budget memory for each concurrent session and its tabs, including the browser process tree. On Linux check for separate Chromium scopes and use proportional set size to account for shared memory. Measure with representative sites before setting concurrency limits.

Prefer an existing feed or HTTP extraction for simple public lookups. A stateless renderer such as [Kitesurf](https://developers.cloudflare.com/browser-run/kitesurf/) targets one-shot workloads. Reserve persistent sessions for interactive flows, sign-in and handoff. Browser Relay has no Workers dependency.

## Measure before changing the route

Run `node bench.js` for the synthetic 1280 × 800 capture benchmark. It reports median and p95 for 30 warm observations (including raw CDP accessibility JSON before filtering through a Playwright CDP session) plus frame counts over two idle and two changing seconds. It measures raw driver capture and excludes transport, decoding and viewer latency. Desktop SSH forwards application messages, not terminal redraws. Loss on TCP can still delay a frame. Measure actual long-distance input-to-paint latency and recovery before adding a second transport such as WebRTC. The current viewer caps delivery near 20 fps.
