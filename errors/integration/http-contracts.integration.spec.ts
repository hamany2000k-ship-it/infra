/**
 * Cross-module metadata contracts for HTTP's health routes. HTTP may not import Security or API Infrastructure, so it
 * sets the same plain metadata KEYS their decorators set (`http/health/health.metadata.ts`). Nothing at compile time
 * ties a string to the decorator that owns it, so this spec — written from the side that may know every module,
 * reaching each only through its public `index.ts` — pins them: if either side renames its key, this fails in CI
 * instead of probes answering 401 or the envelope wrapping `/health/live` in production.
 *
 * Two layers, because Security and API Infrastructure are separate deliverables that may not be in the tree yet:
 *  1. ALWAYS: the keys HTTP sets are exactly the documented literals (so a rename on HTTP's side cannot go unnoticed);
 *  2. WHEN the sibling module exists in the tree: its real decorator is applied and the key it sets is compared with
 *     HTTP's. A missing sibling is reported as a skipped test — never as a passing one.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HEALTH_ROUTE_METADATA } from '../../http/index.js';

const INFRASTRUCTURE = path.resolve(import.meta.dirname, '..', '..');
const siblingEntry = (dir: string): string | undefined => {
  const entry = path.join(INFRASTRUCTURE, dir, 'index.ts');
  return existsSync(entry) ? entry : undefined;
};

/** Every string metadata key a decorator left on a class (design:* keys excluded). */
function metadataKeysOf(decorator: ClassDecorator): string[] {
  class Probe {}
  decorator(Probe);
  return Reflect.getMetadataKeys(Probe).filter(
    (k): k is string => typeof k === 'string' && !k.startsWith('design:'),
  );
}

describe('HTTP health-route metadata contracts — HTTP side', () => {
  it('sets exactly the keys Security and API Infrastructure document', () => {
    expect(HEALTH_ROUTE_METADATA).toEqual({
      public: 'security:isPublic',
      skipEnvelope: 'api:skipEnvelope',
    });
  });
});

const security = siblingEntry('security');
const apiInfrastructure = siblingEntry('api-infrastructure');

describe('HTTP health-route metadata contracts — sibling modules', () => {
  it.skipIf(security === undefined)(
    "`security:isPublic` is exactly the key Security's @Public() sets",
    async () => {
      const mod = (await import(pathToFileURL(security!).href)) as {
        Public: () => ClassDecorator;
      };
      expect(metadataKeysOf(mod.Public())).toEqual([
        HEALTH_ROUTE_METADATA.public,
      ]);
    },
  );

  it.skipIf(apiInfrastructure === undefined)(
    "`api:skipEnvelope` is exactly the key API Infrastructure's @SkipEnvelope() sets",
    async () => {
      const mod = (await import(pathToFileURL(apiInfrastructure!).href)) as {
        SkipEnvelope: () => ClassDecorator;
      };
      expect(metadataKeysOf(mod.SkipEnvelope())).toEqual([
        HEALTH_ROUTE_METADATA.skipEnvelope,
      ]);
    },
  );
});
