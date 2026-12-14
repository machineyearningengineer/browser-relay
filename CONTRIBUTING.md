# Contributing

Run the [quick start](README.md#quick-start) with development dependencies, then run these checks.

```sh
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --release --locked
npm test
```

Use synthetic pages, temporary profiles and disposable authenticators. The tests cover takeover, late reads, ticket replay, crash recovery, a second driver, a private device invitation and a cooperating passkey test site. Do not test with other people's sessions. When adding a driver, document capabilities and run takeover and disconnect tests with it. Keep driver-specific behavior behind the [protocol](docs/PROTOCOL.md).
