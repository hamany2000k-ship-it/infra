import {
  ServiceUnavailableException,
  type ExecutionContext,
} from '@nestjs/common';
import type { RequestWithRawBody } from '../middleware/body-parser.config.js';
import {
  hmacSha256Hex,
  isTimestampWithinTolerance,
  safeEqualHex,
} from './webhook-signature.util.js';
import {
  WebhookVerificationGuard,
  type WebhookRejectionReason,
} from './webhook-verification.guard.js';

const SECRET = 'x'.repeat(40);

class HmacGuard extends WebhookVerificationGuard {
  rejections: WebhookRejectionReason[] = [];
  protected verifySignature(
    req: RequestWithRawBody,
    secret: string,
    toleranceSeconds: number,
  ): boolean {
    const header = req.headers['x-signature'];
    if (!req.rawBody || typeof header !== 'string') return false;
    const parts = Object.fromEntries(
      header.split(',').map((p) => p.split('=') as [string, string]),
    );
    if (!isTimestampWithinTolerance(Number(parts.t), toleranceSeconds))
      return false;
    return safeEqualHex(
      hmacSha256Hex(secret, `${parts.t}.`, req.rawBody),
      parts.v1 ?? '',
    );
  }
  protected override onRejected(
    _req: RequestWithRawBody,
    reason: WebhookRejectionReason,
  ): void {
    this.rejections.push(reason);
  }
}

const configWith = (values: Record<string, unknown>) =>
  ({
    has: (p: string) => values[p] !== undefined,
    get: (p: string) => values[p],
  }) as never;

const ctx = (req: Partial<RequestWithRawBody>): ExecutionContext =>
  ({ switchToHttp: () => ({ getRequest: () => req }) }) as never;

function signed(
  body: string,
  secret = SECRET,
  t = Math.floor(Date.now() / 1000),
): Partial<RequestWithRawBody> {
  const raw = Buffer.from(body);
  return {
    rawBody: raw,
    headers: {
      'x-signature': `t=${t},v1=${hmacSha256Hex(secret, `${t}.`, raw)}`,
    },
  };
}

const CONFIGURED = {
  'security.webhookSigning.secret': SECRET,
  'security.webhookSigning.toleranceSeconds': 300,
};

describe('WebhookVerificationGuard (§10)', () => {
  it('accepts a correctly signed, fresh delivery', async () => {
    const guard = new HmacGuard(configWith(CONFIGURED));
    expect(await guard.canActivate(ctx(signed('{"id":1}')))).toBe(true);
    expect(guard.rejections).toEqual([]);
  });

  it('rejects a tampered body (signature no longer matches)', async () => {
    const guard = new HmacGuard(configWith(CONFIGURED));
    const req = signed('{"id":1}');
    req.rawBody = Buffer.from('{"id":2}');
    expect(await guard.canActivate(ctx(req))).toBe(false);
    expect(guard.rejections).toEqual(['invalid-signature']);
  });

  it('rejects a signature made with a different secret', async () => {
    const guard = new HmacGuard(configWith(CONFIGURED));
    expect(await guard.canActivate(ctx(signed('{}', 'y'.repeat(40))))).toBe(
      false,
    );
  });

  it('rejects a replayed (stale) delivery outside the tolerance window', async () => {
    const guard = new HmacGuard(configWith(CONFIGURED));
    expect(
      await guard.canActivate(
        ctx(signed('{}', SECRET, Math.floor(Date.now() / 1000) - 3600)),
      ),
    ).toBe(false);
  });

  it('rejects when rawBody is missing (wrong content type / path not in http.rawBody.paths) — never skips verification', async () => {
    const guard = new HmacGuard(configWith(CONFIGURED));
    const req = signed('{}');
    delete req.rawBody;
    expect(await guard.canActivate(ctx(req))).toBe(false);
  });

  it('a verifier that throws fails CLOSED (false), reported as verification-error', async () => {
    class Throwing extends HmacGuard {
      protected override verifySignature(): boolean {
        throw new Error('boom');
      }
    }
    const guard = new Throwing(configWith(CONFIGURED));
    expect(await guard.canActivate(ctx(signed('{}')))).toBe(false);
    expect(guard.rejections).toEqual(['verification-error']);
  });

  it('a missing secret is a deployment error: 503, not a silent 403 for every legitimate delivery', async () => {
    const guard = new HmacGuard(configWith({}));
    await expect(guard.canActivate(ctx(signed('{}')))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(guard.rejections).toEqual(['missing-secret']);
  });

  it('an empty-string secret counts as missing', async () => {
    const guard = new HmacGuard(
      configWith({ 'security.webhookSigning.secret': '' }),
    );
    await expect(guard.canActivate(ctx(signed('{}')))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('falls back to a 300 s tolerance when Security has not registered one', async () => {
    const guard = new HmacGuard(
      configWith({ 'security.webhookSigning.secret': SECRET }),
    );
    expect(await guard.canActivate(ctx(signed('{}')))).toBe(true);
  });

  it('resolveSecret() can be overridden for per-provider secrets', async () => {
    class PerProvider extends HmacGuard {
      protected override resolveSecret(): string {
        return 'p'.repeat(40);
      }
    }
    const guard = new PerProvider(configWith({}));
    expect(await guard.canActivate(ctx(signed('{}', 'p'.repeat(40))))).toBe(
      true,
    );
  });

  it('an exception thrown by onRejected cannot change the verdict', async () => {
    class Noisy extends HmacGuard {
      protected override onRejected(): void {
        throw new Error('metrics down');
      }
    }
    const guard = new Noisy(configWith(CONFIGURED));
    expect(await guard.canActivate(ctx(signed('{}', 'y'.repeat(40))))).toBe(
      false,
    );
  });
});
