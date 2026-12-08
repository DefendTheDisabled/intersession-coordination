export const INTERVAL_MS = 5_000;
export const FRAME_BYTES = 2 * 1024;
export const RECORD_BYTES = 4 * 1024;
export const ENV_BYTES = 256 * 1024;
// An outlier cannot retain consuming space in every process-cache entry and throughout run grouping.
export const COMMAND_BYTES = 256;
export const MIB = 1024 * 1024;
export const MAX_LINE_MIB = Math.floor(Number.MAX_SAFE_INTEGER / MIB);
export const KEYS = 1_000;
export const WAITING = 8;
