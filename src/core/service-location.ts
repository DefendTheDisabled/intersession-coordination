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
 * Why a path would not name one fixed folder, or null when it does. A home, root or settings folder must name the
 * same place from any current folder and drive, or one command would use one folder and the next another.
 * - On POSIX that is a path from `/`. On Windows it is a path from a drive's root (`C:\x`) or from a share with a
 *   real server and share name (`\\server\share\x`). Node's `isAbsolute` also accepts `\x` and `/x`, which name a
 *   folder on whichever drive is current, and `C:x`, which is relative to that drive's current folder.
 * - The Windows device namespace (`\\?\`, `\\.\`) is refused as a whole: ISC does not handle it, since its
 *   prefixes skip Windows' own path handling and can name a pipe, a volume or, bare, the current drive's root.
 *   The same folder can be given as `C:\…` or `\\server\share\…`; a volume with neither needs a drive letter or
 *   a mount folder first.
 * - A `.` or `..` part is refused on every system, so the path used is the one spelled: ISC resolves no dots, and
 *   systems resolve them differently (in the device spelling `\\?\UNC\server\share\..\other` it leaves the share).
 */
export function fullPathProblem(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const win = platform === "win32";
  if (path.length === 0) return "it is empty";
  if (win && /^[\\/]{2}[?.](?:[\\/]|$)/.test(path)) {
    return "ISC does not handle device-namespace paths; give the folder as C:\\… or \\\\server\\share\\…";
  }
  if (win ? !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(path) : !path.startsWith("/")) {
    return win
      ? "it does not start at a drive's root or a share, so it names another folder from another current folder or drive; give it as C:\\… or \\\\server\\share\\…"
      : "it does not start at /, so it names another folder from another current folder";
  }
  if (path.split(win ? /[\\/]/ : "/").some((part) => part === "." || part === "..")) {
    return "it has a . or .. part, which ISC does not resolve; give the folder's path without it";
  }
  return null;
}

/** Whether `path` names one fixed folder (`fullPathProblem` gives why not). */
export const fullyQualified = (path: string, platform: NodeJS.Platform = process.platform): boolean =>
  fullPathProblem(path, platform) === null;

/** How a message names the rule `fullyQualified` applies. */
export const FULL_PATH = process.platform === "win32" ? "a full path with its drive or share" : "an absolute path";

/** The refusal of a value `fullyQualified` rejects: what it must be, what it is and why it is not. */
export const fullPathRefusal = (label: string, value: string, platform: NodeJS.Platform = process.platform): string =>
  `${label} must be ${FULL_PATH}, not '${value}': ${fullPathProblem(value, platform) ?? "it names no fixed folder"}`;

/** With a PID: the registration file the shell's own service names, or null when it names none; a relative name refuses. */
export function shellRegistration(env: NodeJS.ProcessEnv): string | null {
  const file = env.OPENCODE_SERVICE_FILE;
  if (!file) return null;
  if (!fullyQualified(file)) throw new Error(fullPathRefusal("OPENCODE_SERVICE_FILE", file));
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
 * acf-opencode's own state folder as the service computes it, `<XDG_STATE_HOME or ~/.local/state>/opencode`: the
 * service writes its registration there, and ISC keeps its default root there. An `XDG_STATE_HOME` or a home folder
 * that is not a full path would name another folder from each folder (or, on Windows, drive) a command runs in, so
 * either is refused. The home folder is checked as it is, before anything is joined to it: joined, a home of `C:` or
 * `\\server` would seem to gain the root or share it lacks.
 */
export function stateFolder(env: NodeJS.ProcessEnv, home: () => string = homedir): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg) {
    if (!fullyQualified(xdg)) throw new Error(fullPathRefusal("XDG_STATE_HOME", xdg));
    return join(xdg, "opencode");
  }
  const base = home();
  if (!fullyQualified(base)) throw new Error(`the home folder is not ${FULL_PATH}, so the state folder is unknown; set XDG_STATE_HOME`);
  return join(base, ".local", "state", "opencode");
}

/**
 * The name a source-run acf-opencode service gives its registration. A build of another channel names its own file
 * (a compiled ACF build `service-acf.json`, for example), and acf-opencode now says which: its shells get the file in
 * `OPENCODE_SERVICE_FILE`, its server info reports it, and `opencode service path` prints it. ISC uses this name only
 * where nothing says which file: a caller without a PID, and a console on an acf-opencode too old to report one.
 */
export const SOURCE_RUN_REGISTRATION = "service-local.json";

/**
 * Without a PID: the source channel's registration in the caller's declared state home (the host's default when unset).
 * This is that route's own rule, not a fallback: a shell with a PID never comes here, whatever its environment holds.
 */
export function declaredRegistration(env: NodeJS.ProcessEnv, home: () => string = homedir): string {
  return join(stateFolder(env, home), SOURCE_RUN_REGISTRATION);
}
