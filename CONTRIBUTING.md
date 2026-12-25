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

`npm test` and the release build can each take longer than two minutes, a common limit for one command. Run them in the background and wait for them to exit.

Changes to the session actor also run the P4 model checks. They install pinned Quint, Java and cargo-fuzz under target/formal; [spec/p4](spec/p4/README.md) explains them.

```sh
sh scripts/formal-tools.sh quint
eval "$(sh scripts/formal-tools.sh env)"
quint test spec/p4/p4.qnt
cargo test --locked --features p4 p4::
sh scripts/formal-tools.sh fuzz-run 60
```

The test installer downloads pinned Chrome for Testing and headless shell builds into the ignored bin directory. On other platforms supply bin/chrome and bin/chrome-headless-shell. The test scripts set `BROWSER_RELAY_MOCK_KEYCHAIN=1`, which keeps their throwaway profiles out of the macOS Keychain and the Linux keyring. Set it on the command when you run a single test file, as in `BROWSER_RELAY_MOCK_KEYCHAIN=1 node --test dist/cdp.test.js`. Never export it in a shell where you run `serve` or `duplex --passkeys`: a kept profile would switch password stores and lose its saved cookies. The service `up` installs always runs without it.

Use synthetic pages, temporary profiles and disposable authenticators. The tests cover takeover, late reads, ticket replay, crash recovery, a second driver, a private device invitation and a cooperating passkey test site. Do not test with other people's sessions. When adding a driver, document capabilities and run takeover and disconnect tests with it. Keep driver-specific behavior behind the [protocol](docs/PROTOCOL.md).
