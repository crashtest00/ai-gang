// How the harness is pointed at one session's skills (Concurrent Sessions
// REQ-04). The runtime chooses the folder a session's skills live in
// (setup/runtime/launch.ts); where in it the harness looks, and the argument
// that names it, are the harness's and are only here.
import path from 'node:path';

// Where the harness looks for skills, under a directory it is given and under
// its user's home alike.
export const SKILLS_PATH = path.join('.claude', 'skills');

// The argument is in its `=` form, so the list it takes cannot swallow the
// prompt's `-` after it.
export function skillsArgument(folder: string): string {
  return `--add-dir=${folder}`;
}
