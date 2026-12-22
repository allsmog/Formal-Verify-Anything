// Shared data constants only. Offline inspection must not load the runner.
export const RUN_KIND = 'fva.anneal.native-run/1';
export const LOCK_NAME = '.fva-anneal.lock';
// Every finding diagnose() can write, by run kind.
export const FINDINGS = Object.freeze({
  base: Object.freeze(['altered-snapshot', 'incomplete-output', 'native-run-completed', 'native-not-verified', 'receipt-subject-mismatch']),
  variant: Object.freeze(['altered-snapshot', 'incomplete-output', 'variant-certified-zero', 'variant-rejected-needs-attribution', 'variant-inconclusive']),
});
