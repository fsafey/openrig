#!/usr/bin/env bash
# Keep Chrome in a disposable networkless container. The macOS test sandbox
# prevents the nested Chrome processes from completing startup.
set -euo pipefail
cd "$(dirname "$0")/.."
testbed="openrig-testbed:$(git rev-parse HEAD)"
browser="mcr.microsoft.com/playwright/python@sha256:38dd67fc654b56b3cba611e4c8eb71cd33750e1cd29eea2a5dc00b484817a75f"
# Use only the testbed's Node binary and the committed Studio tree. No host mounts.
tmp=$(mktemp -d)
trap 'rm -f "$tmp/node"; rmdir "$tmp"' EXIT
docker run --rm --pull=never --network none --entrypoint /bin/cat "$testbed" /usr/local/bin/node > "$tmp/node"
chmod 755 "$tmp/node"
{
  COPYFILE_DISABLE=1 tar --format=ustar -cf - -C "$tmp" node
  git archive HEAD packages/studio
} | docker run --rm -i --pull=missing --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 512 --memory 4g --cpus 4 \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g --shm-size 512m -e HOME=/tmp/home -w /tmp \
  "$browser" bash -ec '
    tar --no-same-owner --ignore-zeros -xf -
    mkdir "$HOME"
    cd packages/studio
    export CHROME_BIN=$(echo /ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell)
    test -x "$CHROME_BIN"
    /tmp/node --version
    exec timeout --kill-after=15s 600s /tmp/node --test --test-timeout=480000 test/browser-harnesses.test.mjs test/home-ask-navigation.test.mjs
  '
