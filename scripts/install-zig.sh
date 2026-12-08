#!/bin/sh
# Downloads the pinned zig (checked against its SHA-256) into the given directory and prints the path of its binary:
# `bun run build:zero-native` cross-compiles the bedrock SQLite of the Zero host with it (CI and releases).
#   ZIG=$(scripts/install-zig.sh "$RUNNER_TEMP") bun run build:zero-native --all
set -eu
version=0.16.0
case "$(uname -m)" in
  x86_64) arch=x86_64; sha=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00 ;;
  *) echo "install-zig: no pinned zig for $(uname -m)" >&2; exit 1 ;;
esac
dir=${1:?usage: install-zig.sh <directory>}
name="zig-$arch-linux-$version"
if [ ! -x "$dir/$name/zig" ]; then
  curl -sSfL --retry 3 -o "$dir/$name.tar.xz" "https://ziglang.org/download/$version/$name.tar.xz"
  echo "$sha  $dir/$name.tar.xz" | sha256sum -c - >&2
  tar -xJf "$dir/$name.tar.xz" -C "$dir"
  rm "$dir/$name.tar.xz"
fi
echo "$dir/$name/zig"
