#!/usr/bin/env bash
# Disposable Linux runner only. The outer job supplies read-only pinned tools
# and sources. No network, model runtime, runner environment or signing keys.
set -euo pipefail
readonly tools=/opt/anneal
readonly source=/opt/anneal-source
readonly scalar="$source/trusted/cargo-anneal/assets/scalar"
caller=(setpriv --reuid=nobody --regid=nogroup --clear-groups env -i
  PATH=/usr/bin:/bin HOME=/tmp/reviewer LANG=C.UTF-8)
mkdir -p /tmp/reviewer
chown nobody:nogroup /tmp/reviewer
cd /tmp/reviewer
if [[ $1 == correspondence ]]; then
  exec "${caller[@]}" timeout 2400 /opt/anneal-audit --anneal-root "$source" \
    --require-correspondence --correspondence-only --lean "$tools/lean/bin/lean" \
    --prebuilt-dir "$tools/share/anneal/prebuilt"
fi
[[ $1 == scalar ]]
"${caller[@]}" bwrap --ro-bind / / --unshare-all --die-with-parent -- /usr/bin/true
mkdir /input /tmp/controls
for trial in base changed; do
  cp "$scalar"/{request.json,lib.rs,Proof.lean,Spec.lean} /input/
  if [[ $trial == changed ]]; then
    sed -i 's/^    0$/    1/' /input/lib.rs
  fi
  chmod 644 /input/*
  mount --bind /input /input
  mount -o remount,ro,bind /input
  mkdir /out
  chown nobody:nogroup /out
  cd /input
  # Keep the behavior probe outside both the proof inputs and retained tree.
  harness="/tmp/reviewer/$trial.rs"
  cat lib.rs > "$harness"
  echo 'fn main() { println!("{}", zero()); }' >> "$harness"
  "${caller[@]}" "$tools/rust/bin/rustc" --edition=2024 -C opt-level=0 \
    -Cdebug-assertions=no -Coverflow-checks=no -Cpanic=unwind -Zmir-preserve-ub=yes \
    "$harness" -o "/tmp/reviewer/$trial"
  "${caller[@]}" timeout 10 "/tmp/reviewer/$trial" > /out/observed
  verify=0
  "${caller[@]}" timeout 1200 /opt/cargo-anneal verify --request /input/request.json \
    --artifacts /out/artifacts --receipt-out /out/receipt.json --timing-sidecar-out /out/timing.json \
    --capture "$tools/bin/anneal-rustc-capture" --sysroot "$tools/rust" --lean "$tools/lean/bin/lean" \
    --child-timeout-secs 900 --prebuilt-dir "$tools/share/anneal/prebuilt" \
    > /out/stdout 2> /out/stderr || verify=$?
  inspect=0
  "${caller[@]}" timeout 300 /opt/cargo-anneal inspect /out/receipt.json --format json \
    --unknown-fields deny --verify-artifacts /out/artifacts --require-exact-artifacts \
    --require-untainted --require-containment --require-kernel-replay 1 \
    --allowed-axioms=propext,Classical.choice,Quot.sound \
    --allow-anneal-unstable=capture_alpha,mir_ast,mir_semantics \
    > /out/inspection.json 2> /out/inspect.err || inspect=$?
  echo "$trial verify=$verify inspect=$inspect"
  head -c 1024 /out/stderr
  head -c 512 /out/inspect.err
  expected=0
  if [[ $trial == changed ]]; then expected=1; fi
  [[ $verify == "$expected" && $inspect == "$expected" ]]
  cd /
  umount /input
  mv /out "/tmp/controls/$trial"
done
