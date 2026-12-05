/**
 * `WebhookVerificationGuard` — HTTP spec §10. The reusable PATTERN, not a concrete provider integration — Stripe/Twilio/GitHub
 * each define their own signature scheme, so `verifySignature()` is abstract; a concrete webhook controller extends this class and
 * implements it, then applies the result the normal Nest way: `@UseGuards(SomeConcreteWebhookGuard)`.
 *
 * Reads `req.rawBody` (see `middleware/body-parser.config.ts`), never `req.body` — most real signature schemes sign the raw bytes.
 * `rawBody` exists only for requests the body parsers handled (JSON / `+json` / form) AND, when `http.rawBody.paths` is set, whose
 * path is under one of those prefixes. If it is `undefined`, return `false` — never "skip the check".
 *
 * Extension points beyond `verifySignature`:
 *   - `resolveSecret(req)` — default: the single shared `security.webhookSigning.secret`. Override to use a PER-PROVIDER (or
 *     rotating — return the current secret and try the previous one inside `verifySignature`) secret.
 *   - `onRejected(req, reason)` — default no-op. Override to log/alert/count rejected deliveries (a burst of invalid signatures is
 *     an attack or a mis-rotated secret) and to dedupe delivery ids with Security's `ReplayProtectionStore` (HTTP cannot import
 *     Security — a subclass living in a domain can). Exceptions thrown from it are swallowed.
 *
 * A missing secret is a deployment error, not a bad request: it answers 503 (and `onRejected('missing-secret')`) instead of
 * quietly 403-ing every legitimate delivery. Security's schema leaves the secret optional until a webhook is actually used.
 * A rejected signature answers 403 (Nest's default for a guard returning `false`).
 *
 * Helpers for the common HMAC scheme: `webhook/webhook-signature.util.ts` (`hmacSha256Hex`, `safeEqualHex`,
 * `isTimestampWithinTolerance`).
 */
import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { CONFIG_SERVICE, type ConfigService } from '../../config/index.js';
import type { RequestWithRawBody } from '../middleware/body-parser.config.js';

export type WebhookRejectionReason =
  'missing-secret' | 'invalid-signature' | 'verification-error';

const SECRET_PATH = 'security.webhookSigning.secret';
const TOLERANCE_PATH = 'security.webhookSigning.toleranceSeconds';
const DEFAULT_TOLERANCE_SECONDS = 300;

@Injectable()
export abstract class WebhookVerificationGuard implements CanActivate {
  constructor(
    @Inject(CONFIG_SERVICE) protected readonly config: ConfigService,
  ) {}

  /** Returns true iff the request's signature is valid. Receives the raw body bytes (may be `undefined` — treat that as
   *  verification failure), the secret, and the replay-protection tolerance window. */
  protected abstract verifySignature(
    req: RequestWithRawBody,
    secret: string,
    toleranceSeconds: number,
  ): boolean | Promise<boolean>;

  protected resolveSecret(
    _req: RequestWithRawBody,
  ): string | undefined | Promise<string | undefined> {
    return this.config.has(SECRET_PATH)
      ? this.config.get<string | undefined>(SECRET_PATH)
      : undefined;
  }

  protected onRejected(
    _req: RequestWithRawBody,
    _reason: WebhookRejectionReason,
  ): void | Promise<void> {
    /* no-op by default */
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithRawBody>();

    const secret = await this.resolveSecret(req);
    if (secret === undefined || secret === '') {
      await this.notify(req, 'missing-secret');
      throw new ServiceUnavailableException(
        'Webhook signing secret is not configured',
      );
    }
    const toleranceSeconds = this.config.has(TOLERANCE_PATH)
      ? this.config.get<number>(TOLERANCE_PATH)
      : DEFAULT_TOLERANCE_SECONDS;

    let valid: boolean;
    try {
      valid =
        (await this.verifySignature(req, secret, toleranceSeconds)) === true;
    } catch {
      await this.notify(req, 'verification-error'); // a throwing verifier must fail CLOSED, not surface as a 500 oracle
      return false;
    }
    if (!valid) await this.notify(req, 'invalid-signature');
    return valid;
  }

  private async notify(
    req: RequestWithRawBody,
    reason: WebhookRejectionReason,
  ): Promise<void> {
    try {
      await this.onRejected(req, reason);
    } catch {
      /* observability must never change the verdict */
    }
  }
}
