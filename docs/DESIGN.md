# Design decisions

One Rust actor owns each browser's control state. Clients can disappear independently. The service accepts commands on a private agent socket and separate viewer and approval sockets. Driver code runs outside the actor. The CLI, MCP adapter and web viewer use Node. The TypeScript driver speaks CDP over inherited pipes to Chromium. It attaches a separate screencast session only while someone watches. One unacknowledged frame per viewer bounds visual backlog. Input is ordered. Normal browsing doesn't require a viewer.

## Reach the browser

The driver talks CDP through two layers. `transport.ts` moves whole messages and reports when the channel is gone. `pipeTransport` frames them with NUL bytes on the inherited pipes of a launched Chromium, and `webSocketTransport` carries text frames to a browser-level `ws:` or `wss:` URL, never naming that URL in an error because it can hold a bearer token. After the channel is lost, every further request fails at once. `connect()` turns either into a CDP client with numbered requests, per-request timeouts, at most 64 in flight per session and events by method name. Neither layer exits the process or stops a browser. `pipe.ts` owns a launched Chromium's lifetime: its flags, its exit, and ending Relay when the pipe is lost unexpectedly. A borrowed or cloud browser gets its own lifecycle over the same client.

Reading a public page needs none of this. `reader.ts` is a separate, read-only path, off until a person turns it on, that tries a plain fetch, then hosted Kitesurf if a person set it up, and otherwise names full Chrome as the next step. It is not a driver or a backend, because Kitesurf cannot hold a page's requests until the action policy decides ([limits](PROTOCOL.md#read-a-public-page-without-the-browser)).

## What transfers from other projects

- [Rex program resume](https://www.superlogical.com/rex/docs/build/program-resume) distinguishes a resume description from permission to execute. Reconnect by session name and verify state before driving.
- [Mosh](https://mosh.org/) synchronizes current state. [Mosshi](https://github.com/BasisResearch/mosshi) keeps agent sessions host-side and checks before resending. Keep the latest frame, identify the last action, never automatically resend clicks.
- [T3 remote environments](https://github.com/pingdotgg/t3code/blob/main/docs/internals/05_remote.md) separate host identity from the route. Use verified SSH hosts or mutually pinned TLS peers and Unix sockets. Opening a new route does not create a new browser.
- [agent-browser](https://github.com/vercel-labs/agent-browser) and [Stagehand](https://github.com/browserbase/stagehand) favor observation before action. Use short references, declarative operations and compact structured page state.
- [Dots](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot), [Browserbase](https://docs.browserbase.com/features/session-live-view), [Browser Use](https://browser-use.com/features/live-view) and [Steel](https://github.com/steel-dev/steel-browser) make the human view part of the session. [Cua](https://cua.ai/docs/cua-sdk/guides/desktop) illustrates why a whole desktop needs its own isolation and input model. This viewer covers browser page content only.

## Connections and shared control

The browser host owns the session. Pairing identifies a viewer, a socket determines its role, and the current epoch determines which commands can still run. Several people can watch. One agent holds the driver slot after inspection, and one human can interrupt. While a human drives, the others lose the picture. The edge glow follows the host's busy signal. A synthetic cursor would imply a pointer location for operations such as inspection that have none.

[Latch](https://github.com/machineyearningengineer/latch) separates operator access from agent capabilities, checks grants again after a pause and propagates revocation to live streams. The SDK keeps a workflow bound to one epoch. A stale read fails even after control returns. Run trusted code beside the agent. A host that accepts untrusted code must separately isolate it and bound CPU, memory, time and calls. The SDK step limit and abort signal only govern browser access. Aborting cannot undo an admitted action.

Prefer a local Unix socket for agents on the host. The existing SSH forwards carry WebSocket messages. They do not run a terminal. A hosted route is not built and nothing in Relay connects to one. If one is built, use a host-initiated authenticated connection with independent control and media streams. Keep ordered control reliable and drop superseded pictures. A new network route must pair independently of network membership, propagate revocation, and fail closed without falling back to a different browser.

## Resume a session

[terminal-browser](https://github.com/zenbu-labs/terminal-browser) makes a named browser accessible from the terminal. Here the terminal uses the same viewer socket, private frames and ownership rules as the web client. It never receives a debugging handle.

[Rex session restore](https://www.superlogical.com/rex/docs/features/session-restore) and the [AI SDK's resumable streams](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams) separate the work from a client connection. Relay keeps the browser on its host. Reconnect by name, check the last action ticket and inspect the current document. Never replay input to reconstruct state.

## Reuse browser automation

[agent-browser](https://agent-browser.dev/streaming) already provides a native CDP daemon, short references, a dashboard and interactive streaming. In a synthetic test with 0.45.0 a viewer clicked a counter, then the CLI read and clicked it again while the viewer stayed connected. Shared input works. Exclusive handoff still requires a coordinator. Keep any backend command, stream and debugging endpoints private to the driver so clients cannot bypass ownership. A driver must pass the same takeover, stale action, privacy and disconnect tests before replacing the default.

[Steel](https://steel.dev/docs/observability/hand-control-to-a-human) verifies a page condition after a human step. [Browser Use](https://docs.browser-use.com/cloud/agent/human-in-the-loop) separates a checkpoint from browser lifetime. [Browserless](https://docs.browserless.io/baas/monitor-sessions/hybrid-automation) separates viewer expiry from session expiry. Treat handback as permission to inspect. Verify the intended result before taking another action. A disappearing viewer never signals completion.

[browser-handoff](https://github.com/synacktraa/browser-handoff) distinguishes a request that nobody opened from an unfinished human step. Its passthrough mode can reuse a hosted viewer. Only delegate viewing where the host can enforce the same ownership rules. [Steel’s screencast source](https://github.com/steel-dev/steel-browser/blob/60ad2f1e11458f2843bc877864b4edefe9e9efee/api/src/plugins/browser-socket/page-screencast.ts) paces frame acknowledgements upstream. Our driver currently acknowledges every frame before coalescing delivery. Measure encoder CPU and input latency on busy pages before changing that timing.

## Budget for persistent sessions

The Rust core locks the session and a free numbered slot under `~/.browser-relay` before starting the driver. Shutdown and process exit release the locks. Stale slot files are harmless. The cap applies to standard session directories. It counts services, so use OS limits for memory, CPU or tab budgets.

The shell and full Chromium use the same persistent profile sequentially. The [restart test](../direct.test.ts) checks a persistent synthetic cookie, local storage and an unsaved draft. The cookie and local storage survived switching builds on Linux. On macOS the cookie disappeared across builds, so a recorded session refuses that switch. Choose a new name to change builds on macOS. An older unmarked profile should start with its original engine explicitly. Native Chrome has a separate profile. No live document, authenticator or sign-in state is exported to another engine.

Each running session owns a Chromium profile, a driver and a relay. Closing the last viewer stops the screencast. The browser keeps running so a human can resume the same page. Budget memory for each concurrent session and its tabs, including the browser process tree. On Linux check for separate Chromium scopes and use proportional set size to account for shared memory. Measure with representative sites before setting concurrency limits.

Prefer an existing feed or HTTP extraction for simple public lookups. A stateless renderer such as [Kitesurf](https://developers.cloudflare.com/browser-run/kitesurf/) targets one-shot workloads. Reserve persistent sessions for interactive flows, sign-in and handoff. Browser Relay has no Workers dependency.

## Measure before changing the route

Run `BROWSER_RELAY_MOCK_KEYCHAIN=1 node dist/bench-workflow.js` on the browser host. It starts a disposable session and prints a command to measure five calls over a persistent socket. Run that command beside the browser, then restart the fixture and repeat from a second machine with the agent socket privately forwarded and the printed port unchanged. The test inspects, fills, inspects, clicks and verifies the result. It skips three warmups and reports 30 samples. Press Enter on the host to clean up. Keep trusted workflows near the browser when round trips dominate. The existing SDK can run there without embedding a language runtime.

Run `BROWSER_RELAY_MOCK_KEYCHAIN=1 node dist/bench.js` for the synthetic 1280 × 800 capture benchmark. It reports median and p95 for 30 warm observations (including raw CDP accessibility JSON before filtering) plus frame counts over two idle and two changing seconds. It measures raw driver capture and excludes transport, decoding and viewer latency. Desktop SSH forwards application messages, not terminal redraws. Loss on TCP can still delay a frame. Measure actual long-distance input-to-paint latency and recovery before adding a second transport such as WebRTC. The current viewer caps delivery near 20 fps.
