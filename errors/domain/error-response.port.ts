/**
 * The wire contract — Errors spec §5. Fixed by the architecture document
 * (§3.8): exactly these four fields, forever (§16, §21 Anti-Pattern #7 — no
 * `correlationId` alongside `traceId`; that already travels on HTTP's own
 * response header).
 */
export interface ErrorResponseBody {
  code: string;
  message: string;
  /** Optional for EVERY code. Present when the source carried structured information for the client: field-level
   *  issues (`ValidationError`, a request-origin ZodError) or a 4xx `AppError`'s own `details`. An HttpException
   *  (e.g. `BadRequestException` → `VALIDATION_ERROR`) has none, so the same `code` can arrive with or without it —
   *  branch on `code`, never on the presence of `details`. */
  details?: unknown;
  /** Omitted, never a literal `"undefined"`, whenever `getTraceContext()` has none (§5, §20). */
  traceId?: string;
}

export type { FieldError } from './app-error.js';
