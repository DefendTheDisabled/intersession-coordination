import { FRAME_BYTES, KEYS } from "./core/limits.js";
import { json } from "./core/facts.js";

export const SAMPLER_STATUS: ReadonlySet<string> =
  new Set(["platform", "input", "memory", "snapshot-layout", "environment-layout", "snapshot", "sampler"]);
const INVALID_FRAMES = 16;
// Per sampler: KEYS first crossings, one overflow crossing, one ready, and at most
// one report of each status. A low warning line can legitimately burst in one read.
export const MAX_STREAM_FRAMES = KEYS + 2 + SAMPLER_STATUS.size + INVALID_FRAMES;

/** A stream chunk may contain any number of fragments. Own exactly one bounded frame. */
export function frames(line: (value: unknown) => boolean, broken: (reason: string) => void) {
  const frame = new Uint8Array(FRAME_BYTES);
  let length = 0, lines = 0, invalid = 0, stopped = false;
  const fail = (reason: string) => {
    if (stopped) return;
    stopped = true;
    broken(`${reason}: ${lines} lines, ${invalid} invalid, ${length} bytes buffered`);
  };
  return {
    read(chunk: Uint8Array) {
      if (stopped) return;
      for (const byte of chunk) {
        if (byte !== 10) {
          frame[length++] = byte;
          if (length >= FRAME_BYTES) return fail("oversize frame");
          continue;
        }
        if (++lines > MAX_STREAM_FRAMES) return fail("frame flood");
        // Trim only the Windows line terminator; the JSON decoder checks UTF-8 and syntax.
        const end = length > 0 && frame[length - 1] === 13 ? length - 1 : length;
        if (!line(json(frame.subarray(0, end))) && ++invalid > INVALID_FRAMES) return fail("invalid frames");
        length = 0;
      }
    },
    end() { if (length) fail("unterminated frame"); },
    stop() { stopped = true; },
  };
}
