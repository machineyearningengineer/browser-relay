# Contributing

Run the [quick start](docs/INSTALL.md) with development dependencies, then run these checks.

```sh
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --release --locked
npm run browsers
npm test
```

The test installer downloads pinned Chrome for Testing and headless shell builds into the ignored bin directory. On other platforms supply bin/chrome and bin/chrome-headless-shell. The test scripts set `BROWSER_RELAY_TEST_PROFILE=1`, which keeps their throwaway profiles out of the macOS Keychain and the Linux keyring. Set it on the command when you run a single test file, as in `BROWSER_RELAY_TEST_PROFILE=1 node --test dist/cdp.test.js`. Never export it in a shell where you run `serve`: a kept profile would switch password stores and lose its saved cookies.

Use synthetic pages, temporary profiles and disposable authenticators. The tests cover takeover, late reads, ticket replay, crash recovery, a second driver, a private device invitation and a cooperating passkey test site. Do not test with other people's sessions. When adding a driver, document capabilities and run takeover and disconnect tests with it. Keep driver-specific behavior behind the [protocol](docs/PROTOCOL.md).
