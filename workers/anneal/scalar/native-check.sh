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
readonly source=/anneal-ci/anneal-source
readonly scalar="$source/trusted/cargo-anneal/assets/scalar"
# Only this private mount namespace sees the pinned, non-setuid build.
mount --bind /anneal-ci/bwrap /usr/bin/bwrap
home=$(mktemp -d /tmp/reviewer.XXXXXXXX)
chown nobody:nogroup "$home"
caller=(setpriv --reuid=nobody --regid=nogroup --clear-groups env -i
  PATH=/usr/bin:/bin HOME="$home" LANG=C.UTF-8)
cd "$home"
if [[ $1 == correspondence ]]; then
  exec "${caller[@]}" timeout 2400 /anneal-ci/anneal-audit --anneal-root "$source" \
    --require-correspondence --correspondence-only --lean "$tools/lean/bin/lean" \
    --prebuilt-dir "$tools/share/anneal/prebuilt"
fi
[[ $1 == scalar ]]
"${caller[@]}" bwrap --ro-bind / / --unshare-all --unshare-user --disable-userns --die-with-parent -- /usr/bin/true
mkdir /input /tmp/controls
# The caller owns /out and its home, so it could plant a link there before root opens a
# file. Root writes only to these two directories and moves the logs in at the end.
work=$(mktemp -d /tmp/work.XXXXXXXX)
chmod 755 "$work"
logs=$(mktemp -d /tmp/logs.XXXXXXXX)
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
  harness="$work/$trial.rs"
  cat lib.rs > "$harness"
  echo 'fn main() { println!("{}", zero()); }' >> "$harness"
  "${caller[@]}" "$tools/rust/bin/rustc" --edition=2024 -C opt-level=0 \
    -Cdebug-assertions=no -Coverflow-checks=no -Cpanic=unwind -Zmir-preserve-ub=yes \
    "$harness" -o "$home/$trial"
  "${caller[@]}" timeout 10 "$home/$trial" > "$logs/observed"
  verify=0
  "${caller[@]}" timeout 1200 /anneal-ci/cargo-anneal verify --request /input/request.json \
    --artifacts /out/artifacts --receipt-out /out/receipt.json --timing-sidecar-out /out/timing.json \
    --capture "$tools/bin/anneal-rustc-capture" --sysroot "$tools/rust" --lean "$tools/lean/bin/lean" \
    --child-timeout-secs 900 --prebuilt-dir "$tools/share/anneal/prebuilt" \
    > "$logs/stdout" 2> "$logs/stderr" || verify=$?
  inspect=0
  "${caller[@]}" timeout 300 /anneal-ci/cargo-anneal inspect /out/receipt.json --format json \
    --unknown-fields deny --verify-artifacts /out/artifacts --require-exact-artifacts \
    --require-untainted --require-containment --require-kernel-replay 1 \
    --allowed-axioms=propext,Classical.choice,Quot.sound \
    --allow-anneal-unstable=capture_alpha,mir_ast,mir_semantics \
    > "$logs/inspection.json" 2> "$logs/inspect.err" || inspect=$?
  echo "$trial verify=$verify inspect=$inspect"
  head -c 1024 "$logs/stderr"
  head -c 512 "$logs/inspect.err"
  expected=0
  if [[ $trial == changed ]]; then expected=1; fi
  [[ $verify == "$expected" && $inspect == "$expected" ]]
  cd /
  umount /input
  # Close the directory to the caller first, then refuse any name it already took.
  chown root:root /out
  chmod 700 /out
  for name in observed stdout stderr inspection.json inspect.err; do
    [[ ! -e /out/$name && ! -L /out/$name ]]
    mv -T "$logs/$name" "/out/$name"
  done
  mv /out "/tmp/controls/$trial"
done
