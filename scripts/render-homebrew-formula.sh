#!/bin/sh
# Print the Homebrew formula for a release from its SHA256SUMS.txt.
#   scripts/render-homebrew-formula.sh v0.1.0 SHA256SUMS.txt > Formula/browser-relay.rb
set -eu
[ "$#" -eq 2 ] || { echo "usage: $0 VERSION SHA256SUMS.txt" >&2; exit 1; }
version=${1#v}
sums=$2
repo=machineyearningengineer/browser-relay
printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "Expected MAJOR.MINOR.PATCH" >&2; exit 1; }
sha() {
  digest=$(awk -v f="browser-relay-$1.tar.gz" '$2 == f || $2 == "*"f { print $1 }' "$sums")
  [ -n "$digest" ] || { echo "No checksum for browser-relay-$1.tar.gz in $sums" >&2; exit 1; }
  printf '%s' "$digest"
}
darwin_arm64=$(sha darwin-arm64)
darwin_x64=$(sha darwin-x64)
linux_arm64=$(sha linux-arm64)
linux_x64=$(sha linux-x64)
cat <<RUBY
class BrowserRelay < Formula
  desc "Share a browser with your AI agent, take over for a step, hand back the same tab"
  homepage "https://github.com/$repo"
  version "$version"
  license "MIT"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/$repo/releases/download/v#{version}/browser-relay-darwin-arm64.tar.gz"
      sha256 "$darwin_arm64"
    else
      url "https://github.com/$repo/releases/download/v#{version}/browser-relay-darwin-x64.tar.gz"
      sha256 "$darwin_x64"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/$repo/releases/download/v#{version}/browser-relay-linux-arm64.tar.gz"
      sha256 "$linux_arm64"
    else
      url "https://github.com/$repo/releases/download/v#{version}/browser-relay-linux-x64.tar.gz"
      sha256 "$linux_x64"
    end
  end

  # The archive bundles its own Node runtime and Rust helpers.
  def install
    libexec.install Dir["*"]
    bin.install_symlink libexec/"bin/browser-relay"
  end

  def caveats
    <<~EOS
      Run browser-relay up to start the default session as a service and
      add it to your agents. Homebrew replaces the whole install on upgrade,
      so a running service keeps the old version until it restarts: after
      brew upgrade, run browser-relay down, then browser-relay up.
    EOS
  end

  test do
    assert_match "browser-relay #{version}", shell_output("#{bin}/browser-relay --version")
  end
end
RUBY
