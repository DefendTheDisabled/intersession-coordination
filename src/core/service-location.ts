/**
 * Where the local service registers, so ISC can reach the service it runs under (CP-int-015).
 * Paths only: no credential and no I/O.
 *
 * An agent shell is told by the host itself: acf-opencode sets `OPENCODE_SERVICE_FILE` to the
 * registration its own service wrote, so ISC never repeats the host's rules for where that file
 * lives. It counts only beside the `ISC_HOST_PID` ISC's plugin exports, which the registration
 * must then carry.
 * Any other caller names its state home, and the source channel's file there is used.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** With a PID: the registration file the shell's own service names, or null when it names none; a relative name refuses. */
export function shellRegistration(env: NodeJS.ProcessEnv): string | null {
  const file = env.OPENCODE_SERVICE_FILE;
  if (!file) return null;
  if (!isAbsolute(file)) throw new Error("OPENCODE_SERVICE_FILE must be an absolute path");
  return file;
}

/** Without a PID: the source channel's registration in the caller's declared state home (the host's default when unset). */
export function declaredRegistration(env: NodeJS.ProcessEnv, home: () => string = homedir): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg && !isAbsolute(xdg)) throw new Error("XDG_STATE_HOME must be an absolute path");
  return join(xdg || join(home(), ".local", "state"), "opencode", "service-local.json");
}
