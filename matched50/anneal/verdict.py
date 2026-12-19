"""Read and classify a direct cargo-anneal invocation, including its native inspection."""
import hashlib
import json
from pathlib import Path
import sys

name, verify, inspect, elapsed = sys.argv[1:]
receipt = Path("/out/receipt.json").read_bytes()
r = json.loads(receipt)
i = json.loads(Path("/out/inspection.json").read_bytes())
actual = r.get('status')
control = name.endswith('-mutant')
digest = lambda file: hashlib.sha256(Path(file).read_bytes()).hexdigest()
src = digest('/input/lib.rs')
cap = Path('/out/artifacts/capture/capture.json')
match = cap.exists() and digest('/out/artifacts/rust/lib.rs') == src
if match:
    capture = json.loads(cap.read_bytes())
    match = (capture['program']['scope']['roots'] == ['subject'] and
             len(capture['program']['bodies']) == 1 and
             capture['source_files'][0]['sha256'] == src)
valid = (match and i['receipt_sha256'] == hashlib.sha256(receipt).hexdigest()
         and i['status'] == actual and not i['tainted'] and not i['invariant_violations']
         and not i['unrecognized_fields'] and r['elaboration_sandbox'] == 'linux_bwrap')
if control:
    success = (valid and verify == inspect == '1' and actual == 'proof_failed' and r['phase'] == 'audit'
               and 'Spec.answer' in r['detail'] and 'rfl' in r['detail'] and 'Proof.lean:15:' in r['hint']
               and not any(m in r['detail'] for m in ('unknown tactic','unknown identifier','timeout','maximum recursion','heartbeats')))
else:
    success = (valid and verify == inspect == '0' and actual == 'selected_unit_verified'
               and r['audit']['replay'] and not i['policy_violations'] and i['artifact_verification']['exact_match'])
print('NATIVE ' + json.dumps(dict(name=name, status=actual, ok=bool(success), ms=int(elapsed), source=src,
      spec=digest('/input/Spec.lean'), receipt=i['receipt_sha256'], declarations=(r.get('audit') or {}).get('replayedDeclarations'))))
sys.exit(0 if success else 1)
