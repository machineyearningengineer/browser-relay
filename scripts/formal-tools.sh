#!/bin/sh
# Pinned tools for the P4 model (spec/p4) and the actor fuzz target.
#   sh scripts/formal-tools.sh quint   Quint, its Rust evaluator, Apalache and a Java 21 runtime
#   sh scripts/formal-tools.sh fuzz    a pinned nightly and cargo-fuzz
#   sh scripts/formal-tools.sh fuzz-run [seconds]   fuzz the actor (fuzz/) from the seeds
# Everything lands under target/formal and is checked against pinned digests,
# so Quint never downloads an unverified binary at check time. Print the
# environment with `sh scripts/formal-tools.sh env`.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
home="$root/target/formal"
quint_home="$home/quint"
evaluator=v0.8.0
apalache=0.62.4
apalache_sha=8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2
jre=21.0.13.1_2
jre_tag=jdk-21.0.13.1%2B2
nightly=nightly-2026-08-21
cargo_fuzz=0.13.2

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
fetch() { # url sha256 file
  curl -fsSL --retry 3 "$1" -o "$3.part"
  got=$(sha256 "$3.part")
  if [ "$got" != "$2" ]; then
    rm -f "$3.part"
    echo "Checksum mismatch for $1: $got" >&2
    exit 1
  fi
  mv "$3.part" "$3"
}

platform() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64)
      triple=aarch64-apple-darwin sha=cc016a73031f8717f7c7b9f2a54eb21b15d58b2a1f1ee7f1750a225e00a76672
      jre_os=aarch64_mac jre_sha=848feb1906c7de79de4f8391636042193fbd46eff86e26299506c4656f62c260 ;;
    Darwin-x86_64)
      triple=x86_64-apple-darwin sha=7d0bf5d2955ec1644025c9ff0fa97f4b50c158bf3167c55d0a882a3dee51efbb
      jre_os=x64_mac jre_sha=10cee6ba4cd83fd4613a3f0bb3ef9dddd68c68d5f3ccfcc7e456707c9e1eafe0 ;;
    Linux-x86_64)
      triple=x86_64-unknown-linux-gnu sha=774020b648a887f511d040fd564a8223c62a996b80f8dc50ea24d8630235be51
      jre_os=x64_linux jre_sha=18f44fab9065217f3ba61d0eef8a7b5f3c3713aa7293001b0d4ac10ede3850f0 ;;
    Linux-aarch64)
      triple=aarch64-unknown-linux-gnu sha=bba4edec6fc51a0491cc54add445b7204819cbcb013bd32222f5e97c00f126ef
      jre_os=aarch64_linux jre_sha=52bc58323d9266538a6361a3cf8365fc1186dd9510d7f33f623681c4aabb7e72 ;;
    *) echo "No pinned Quint tools for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
  esac
}

# Apalache needs Java 21. Keep a pinned runtime here instead of changing the system.
java_home() {
  if [ "$(uname -s)" = Darwin ]; then echo "$home/jre/Contents/Home"; else echo "$home/jre"; fi
}

install_quint() {
  npm ci --prefix "$root/spec/tools" --no-audit --no-fund --ignore-scripts --loglevel=error
  platform
  # Quint looks for these exact paths before it tries to download anything.
  dir="$quint_home/rust-evaluator-$evaluator"
  if [ ! -x "$dir/quint_evaluator" ]; then
    mkdir -p "$dir"
    fetch "https://github.com/quint-co/quint/releases/download/evaluator/$evaluator/quint_evaluator-$triple.tar.gz" "$sha" "$dir/evaluator.tar.gz"
    tar -xzf "$dir/evaluator.tar.gz" -C "$dir"
    rm "$dir/evaluator.tar.gz"
    chmod +x "$dir/quint_evaluator"
  fi
  dist="$quint_home/apalache-dist-$apalache"
  if [ ! -x "$dist/apalache/bin/apalache-mc" ]; then
    mkdir -p "$dist"
    fetch "https://github.com/apalache-mc/apalache/releases/download/v$apalache/apalache.tgz" "$apalache_sha" "$dist/apalache.tgz"
    tar -xzf "$dist/apalache.tgz" -C "$dist"
    rm "$dist/apalache.tgz"
  fi
  test -x "$dist/apalache/bin/apalache-mc"
  if [ ! -x "$(java_home)/bin/java" ]; then
    rm -rf "$home/jre"
    mkdir -p "$home/jre"
    fetch "https://github.com/adoptium/temurin21-binaries/releases/download/$jre_tag/OpenJDK21U-jre_${jre_os}_hotspot_$jre.tar.gz" "$jre_sha" "$home/jre.tar.gz"
    tar -xzf "$home/jre.tar.gz" -C "$home/jre" --strip-components 1
    rm "$home/jre.tar.gz"
  fi
  "$(java_home)/bin/java" -version 2>&1 | grep -q '"21\.'
}

install_fuzz() {
  rustup toolchain install "$nightly" --profile minimal --no-self-update >/dev/null
  if [ "$("$home/cargo/bin/cargo-fuzz" --version 2>/dev/null)" != "cargo-fuzz $cargo_fuzz" ]; then
    cargo install cargo-fuzz --version "$cargo_fuzz" --locked --root "$home/cargo"
  fi
}

# New corpus entries go to a temporary directory; only crashes land in fuzz/artifacts.
run_fuzz() {
  install_fuzz
  corpus=$(mktemp -d)
  # Session directories go here too, so a crash that skips the harness's cleanup
  # leaves nothing behind.
  scratch=$(mktemp -d)
  trap 'rm -rf "$corpus" "$scratch"' EXIT
  # The toolchain's own bin first, so cargo-fuzz never picks up another rustc.
  toolchain=$(dirname "$(rustup which --toolchain "$nightly" rustc)")
  cd "$root"
  TMPDIR="$scratch" PATH="$toolchain:$home/cargo/bin:$PATH" cargo fuzz run actor "$corpus" fuzz/seeds/actor \
    -- -dict=fuzz/actor.dict -max_len=2048 -max_total_time="${1:-60}" -timeout=10
}

print_env() {
  echo "export QUINT_HOME='$quint_home'"
  echo "export JAVA_HOME='$(java_home)'"
  echo "export PATH='$(java_home)/bin:$root/spec/tools/node_modules/.bin:$home/cargo/bin':\"\$PATH\""
  echo "export P4_NIGHTLY='$nightly'"
}

case "${1:-}" in
  quint) install_quint ;;
  fuzz) install_fuzz ;;
  fuzz-run) run_fuzz "${2:-60}" ;;
  env) print_env ;;
  *) echo "Usage: $0 quint|fuzz|fuzz-run [seconds]|env" >&2; exit 2 ;;
esac
