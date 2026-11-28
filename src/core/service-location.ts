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
import { join } from "node:path";

/**
 * Whether a path names the same place from any current folder and drive. On POSIX that is any
 * path from `/`. On Windows it is a path from a drive's root (`C:\x`), a share (`\\server\share\x`),
 * or the device namespace (`\\?\`, `\\.\`) followed by a drive, a share (`UNC\server\share`) or a
 * volume (`Volume{GUID}`): Node's `isAbsolute` also accepts `\x` and `/x`, which name a folder on
 * whichever drive is current, and a bare `\\?\` or `\\.\` resolves to the current drive's root, so a
 * home or root named that way would be one place for one command and another for the next. Any
 * other device name (`\\.\pipe\x`) is no folder at all.
 */
export function fullyQualified(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return path.startsWith("/");
  return /^[A-Za-z]:[\\/]/.test(path)
    || /^[\\/]{2}[?.][\\/](?:[A-Za-z]:[\\/]|UNC[\\/][^\\/]+[\\/]+[^\\/]|Volume\{[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}\}[\\/])/i.test(path)
    || /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]/.test(path);
}

/** How a message names the rule `fullyQualified` applies. */
export const FULL_PATH = process.platform === "win32" ? "a full path with its drive or share" : "an absolute path";

/** With a PID: the registration file the shell's own service names, or null when it names none; a relative name refuses. */
export function shellRegistration(env: NodeJS.ProcessEnv): string | null {
  const file = env.OPENCODE_SERVICE_FILE;
  if (!file) return null;
  if (!fullyQualified(file)) throw new Error(`OPENCODE_SERVICE_FILE must be ${FULL_PATH}`);
  return file;
}

/**
 * True for a loopback host as a parsed URL spells it: `localhost`, any IPv4 address in 127.0.0.0/8, or IPv6 `[::1]`.
 * The URL parser has already written an IPv4 address in its four-number form and an IPv6 one in its shortest form.
 * A service may listen on any loopback address it is configured for, not only 127.0.0.1.
 */
export const loopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "[::1]" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(hostname);

/**
 * Without a PID: the source channel's registration in the caller's declared state home (the host's default when
 * unset). An `XDG_STATE_HOME` or home folder that is not a full path would name another folder from each folder (or,
 * on Windows, drive) a command runs in, so either is refused.
 */
export function declaredRegistration(env: NodeJS.ProcessEnv, home: () => string = homedir): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg && !fullyQualified(xdg)) throw new Error(`XDG_STATE_HOME must be ${FULL_PATH}`);
  const base = xdg || join(home(), ".local", "state");
  if (!fullyQualified(base)) throw new Error(`the home folder is not ${FULL_PATH}, so the state folder is unknown; set XDG_STATE_HOME`);
  return join(base, "opencode", "service-local.json");
}
