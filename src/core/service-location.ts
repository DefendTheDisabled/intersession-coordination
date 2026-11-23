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

/**
 * True for a loopback host as a parsed URL spells it: `localhost`, any IPv4 address in 127.0.0.0/8, or IPv6 `[::1]`.
 * The URL parser has already written an IPv4 address in its four-number form and an IPv6 one in its shortest form.
 * A service may listen on any loopback address it is configured for, not only 127.0.0.1.
 */
export const loopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "[::1]" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(hostname);

/** Without a PID: the source channel's registration in the caller's declared state home (the host's default when unset). */
export function declaredRegistration(env: NodeJS.ProcessEnv, home: () => string = homedir): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg && !isAbsolute(xdg)) throw new Error("XDG_STATE_HOME must be an absolute path");
  return join(xdg || join(home(), ".local", "state"), "opencode", "service-local.json");
}
