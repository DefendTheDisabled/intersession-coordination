/**
 * Access for what ISC creates. A root is for one user and that user's sessions, so on
 * Linux and other POSIX systems the folders ISC creates are 0700 and its files 0600,
 * whatever the umask. Existing folders and files keep their modes. On Windows, Node and
 * Bun ignore these modes (beyond the read-only bit); access there follows the folder's
 * inherited permissions.
 */
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
export const POSIX = process.platform !== "win32";
