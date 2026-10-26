/**
 * Centralized exit-code mapping — SPEC-ISC §6.5; CP-int-003.
 *
 * "Implementations do not invent per-command symbols." Every failure in ISC is
 * raised as an `IscError` carrying one of these six symbols, and exactly one place
 * (the CLI top level) turns it into an exit code and an error line.
 */
export type ExitSymbol = "SUCCESS" | "INTERNAL" | "USAGE" | "NOT_FOUND" | "LOCKED" | "VALIDATION";

export const EXIT_CODE: Record<ExitSymbol, number> = {
  SUCCESS: 0,
  INTERNAL: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  LOCKED: 4,
  VALIDATION: 5,
};

export class IscError extends Error {
  constructor(
    readonly code: Exclude<ExitSymbol, "SUCCESS">,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "IscError";
  }
}

export const fail = (
  code: Exclude<ExitSymbol, "SUCCESS">,
  message: string,
  details?: Record<string, unknown>,
): IscError => new IscError(code, message, details);

/**
 * A filesystem operation that fails AFTER a path passed its stated existence and
 * readability checks is `INTERNAL` (§6.5), except confirmed job-directory absence at
 * append-lock acquisition (`NOT_FOUND`). Before those checks, callers map absence
 * to `NOT_FOUND` themselves rather than routing through here.
 */
export function internal(op: string, err: unknown): IscError {
  const msg = err instanceof Error ? err.message : String(err);
  return fail("INTERNAL", `${op} failed: ${msg}`);
}
