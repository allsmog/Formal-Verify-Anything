import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when Node was started with this module. Node reports the real path of a module
 * but keeps the path that the user typed, so both sides are resolved. Comparing them
 * unresolved makes a script that is reached through a link do nothing and exit 0.
 */
export function isMain(moduleUrl) {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl)); }
  catch { return false; }
}
