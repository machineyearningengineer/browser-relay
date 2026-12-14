#!/bin/sh
# Disposable test browsers. Production accepts ordinary installed Chromium.
set -eu
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=mac-arm64 ;;
  Darwin-x86_64) platform=mac-x64 ;;
  Linux-x86_64) platform=linux64 ;;
  *) echo 'Set bin/chrome and bin/chrome-headless-shell to your test binaries.' >&2; exit 1 ;;
esac
version=160.0.8195.19
mkdir -p bin
cache="$PWD/bin/$version"
for name in chrome chrome-headless-shell; do
  exe="$cache/$name-$platform/$name"
  if [ "$name" = chrome ] && [ "$platform" != linux64 ]; then
    exe="$cache/$name-$platform/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
  fi
  if [ ! -x "$exe" ]; then
    mkdir -p "$cache"
    curl -fsSL --retry 3 "https://storage.googleapis.com/chrome-for-testing-public/$version/$platform/$name-$platform.zip" -o "$cache/$name.zip"
    unzip -qo "$cache/$name.zip" -d "$cache"
    rm "$cache/$name.zip"
  fi
  test -x "$exe"
  ln -sfn "$exe" "bin/$name"
done
