#!/usr/bin/env bash
# Disposable Linux runner only. The outer job supplies read-only pinned tools
# and sources. No network, model runtime, runner environment or signing keys.
set -euo pipefail
# The compiler records its absolute sysroot in each capture. Reproduce the
# control path in our private mount namespace. The mount root inherits the
# protected directory's owner and mode instead of the host /opt permissions.
mount --bind /anneal-ci /opt
mount -o remount,bind,ro /opt
readonly tools=/opt/anneal
# Only this private mount namespace sees the pinned, non-setuid build.
mount --bind /anneal-ci/bwrap /usr/bin/bwrap
home=$(mktemp -d /tmp/reviewer.XXXXXXXX)
chown nobody:nogroup "$home"
caller=(setpriv --reuid=nobody --regid=nogroup --clear-groups env -i
  PATH=/usr/bin:/bin HOME="$home" LANG=C.UTF-8)
cd "$home"
"${caller[@]}" bwrap --ro-bind / / --unshare-all --unshare-user --disable-userns --die-with-parent -- /usr/bin/true
mkdir /input
failures=0
for sample in /anneal-ci/cases/*; do
  trial=$(basename "$sample")
  mount --bind "$sample" /input
  mount -o remount,ro,bind /input
  mkdir /out
  chown nobody:nogroup /out
  cd /input
  started=$(date +%s%3N)
  verify=0
  "${caller[@]}" timeout 1200 /anneal-ci/cargo-anneal verify --request /input/request.json \
    --artifacts /out/artifacts --receipt-out /out/receipt.json --timing-sidecar-out /out/timing.json \
    --capture "$tools/bin/anneal-rustc-capture" --sysroot "$tools/rust" --lean "$tools/lean/bin/lean" \
    --child-timeout-secs 900 --prebuilt-dir "$tools/share/anneal/prebuilt" \
    > /out/stdout 2> /out/stderr || verify=$?
  inspect=0
  "${caller[@]}" timeout 300 /anneal-ci/cargo-anneal inspect /out/receipt.json --format json \
    --unknown-fields deny --verify-artifacts /out/artifacts --require-exact-artifacts \
    --require-untainted --require-containment --require-kernel-replay 1 \
    --allowed-axioms=propext,Classical.choice,Quot.sound \
    --allow-anneal-unstable=capture_alpha,mir_ast,mir_semantics \
    > /out/inspection.json 2> /out/inspect.err || inspect=$?
  elapsed=$(( $(date +%s%3N) - started ))
  if ! python3 /anneal-ci/verdict.py "$trial" "$verify" "$inspect" "$elapsed"; then
    failures=$(( failures + 1 ))
    head -c 2048 /out/stderr
    head -c 512 /out/inspect.err
    if [[ -f /out/receipt.json ]]; then
      python3 -c 'import json; r=json.load(open("/out/receipt.json")); print(str(r.get("detail"))[:2400],r.get("hint"))'
    fi
  fi
  cd /
  umount /input
  # Each trial uses its own fresh output directory.
  mv /out "$home/${trial}-evidence"
done
[[ "$failures" -eq 0 ]]
