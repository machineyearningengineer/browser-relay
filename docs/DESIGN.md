# Design decisions

One Rust actor owns each browser's control state. Clients can disappear independently. The service accepts commands on a private agent socket and a separate viewer socket. Driver code runs outside the actor. The CLI, MCP adapter and web viewer use Node. The default Playwright driver uses Chromium's change-driven screencast. One unacknowledged frame per viewer bounds visual backlog. Input is ordered. Normal browsing doesn't require a viewer.

## What transfers from other projects

- [Rex program resume](https://www.superlogical.com/rex/docs/build/program-resume) distinguishes a resume description from permission to execute. Reconnect by session name and verify state before driving.
- [Mosh](https://mosh.org/) synchronizes current state. [Mosshi](https://github.com/BasisResearch/mosshi) keeps agent sessions host-side and checks before resending. Keep the latest frame, identify the last action, never automatically resend clicks.
- [T3 remote environments](https://github.com/pingdotgg/t3code/blob/main/docs/internals/05_remote.md) separate host identity from the route. Use existing SSH host verification and Unix sockets. Opening a new route does not create a new browser.
- [agent-browser](https://github.com/vercel-labs/agent-browser), [Playwright MCP](https://github.com/microsoft/playwright-mcp) and [Stagehand](https://github.com/browserbase/stagehand) favor observation before action. Use short references, declarative operations and compact structured page state.
- [Dots](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot), [Browserbase](https://docs.browserbase.com/features/session-live-view), [Browser Use](https://browser-use.com/features/live-view) and [Steel](https://github.com/steel-dev/steel-browser) make the human view part of the session. [Cua](https://cua.ai/docs/cua-sdk/guides/desktop) illustrates why a whole desktop needs its own isolation and input model. This viewer covers browser page content only.

## Measure before changing the route

Run `node bench.js` for the synthetic 1280 × 800 capture benchmark. It reports median and p95 for 30 warm observations plus frame counts over two idle and two changing seconds. It measures raw driver capture and excludes transport, decoding and viewer latency. Desktop SSH forwards application messages, not terminal redraws. Loss on TCP can still delay a frame. Measure actual long-distance input-to-paint latency and recovery before adding a second transport such as WebRTC. The current viewer caps delivery near 20 fps.
