/**
 * Architectural contract for `infrastructure/http` (HTTP spec §14-§15). Static scans; every rule has a POSITIVE CONTROL (a snippet
 * that must trip it) so a dead matcher cannot pass silently — the pattern Resilience's, Errors' and Security's boundary specs use.
 *
 *   - siblings are imported ONLY through their public index (`../../config`, `../../logger`, `../../tracing`) — never a deep path,
 *     and never a Layer-2+ module (Security, Errors, Resilience, Health …: HTTP talks to them through tokens/metadata only);
 *   - no `process.env` (Config owns the environment), no `console.*` (Logger owns output);
 *   - DI tokens are `Symbol()`s declared only in `http.tokens.ts`;
 *   - `index.ts` never exports the internal tokens or the Express wiring helpers.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = import.meta.dirname;

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

const production = walk(ROOT)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
  .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
  .map((rel) => ({ rel, text: readFileSync(path.join(ROOT, rel), 'utf8') }));

/** Strip comments so prose that mentions `process.env` or an import path does not trip a rule. */
const code = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const importSpecifiers = (text: string): string[] =>
  [...code(text).matchAll(/(?:import|export)\s[^;]*?from\s+'([^']+)'/g)].map(
    (m) => m[1] as string,
  );

const ALLOWED_SIBLINGS = new Set(['config', 'logger', 'tracing']);

/** Offending specifiers of a file: anything that leaves `http/` must be EXACTLY `<up>config|logger|tracing`. */
const siblingViolations = (rel: string, text: string): string[] => {
  const depth = rel.split('/').length - 1; // 0 = file at http/ root
  const up = '../'.repeat(depth + 1); // the path prefix that leaves `http/`
  // `module: nodenext` requires an explicit extension on a relative import, so the public entry is `<module>/index.js` (the bare
  // `<module>` form is accepted too). Anything deeper (`logger/logger.service.js`) is a deep import.
  const entry = (s: string): string =>
    s.slice(up.length).replace(/\/index(?:\.js)?$/, '');
  return importSpecifiers(text).filter(
    (s) => s.startsWith(up) && !ALLOWED_SIBLINGS.has(entry(s)),
  );
};

describe('http module boundary', () => {
  it('finds the production files (guards against an empty scan)', () => {
    expect(production.length).toBeGreaterThan(20);
  });

  describe('sibling imports go through public indexes of Config, Logger and Tracing only', () => {
    it('no production file deep-imports a sibling or reaches a higher layer', () => {
      const offenders = production.flatMap(({ rel, text }) =>
        siblingViolations(rel, text).map((s) => `${rel} → ${s}`),
      );
      expect(offenders).toEqual([]);
    });

    it('POSITIVE CONTROL: a deep import and a higher-layer import are both flagged', () => {
      expect(
        siblingViolations(
          'health/x.ts',
          "import { a } from '../../logger/nest/logger.middleware';",
        ),
      ).toHaveLength(1);
      expect(
        siblingViolations('health/x.ts', "import { a } from '../../security';"),
      ).toHaveLength(1);
      expect(
        siblingViolations('x.ts', "import { a } from '../errors/index.js';"),
      ).toHaveLength(1);
      expect(
        siblingViolations('health/x.ts', "import { a } from '../../config';"),
      ).toHaveLength(0);
    });
  });

  describe('no ambient environment or console access', () => {
    const offenders = (re: RegExp) =>
      production
        .filter(({ text }) => re.test(code(text)))
        .map(({ rel }) => rel);
    it('no process.env', () => expect(offenders(/process\.env/)).toEqual([]));
    it('no console.*', () => expect(offenders(/\bconsole\./)).toEqual([]));
    it('POSITIVE CONTROL: the matchers trip on offending code and ignore comments', () => {
      expect(/process\.env/.test(code('const a = process.env.X;'))).toBe(true);
      expect(/\bconsole\./.test(code('console.log(1)'))).toBe(true);
      expect(
        /process\.env/.test(
          code('// process.env is forbidden\n/* process.env */'),
        ),
      ).toBe(false);
    });
  });

  describe('DI tokens', () => {
    it('Symbol() is only used in http.tokens.ts', () => {
      const offenders = production
        .filter(
          ({ rel, text }) =>
            rel !== 'http.tokens.ts' && /\bSymbol\s*\(/.test(code(text)),
        )
        .map(({ rel }) => rel);
      expect(offenders).toEqual([]);
    });
  });

  describe('public barrel', () => {
    const index = code(production.find(({ rel }) => rel === 'index.ts')!.text);
    it('never exports the internal tokens or the Express wiring helpers', () => {
      for (const internal of [
        'REQUEST_CONTEXT_STORE',
        'runWithRequestContext',
        'createTimeoutMiddleware',
        'applyBodyParsers',
        'buildCorsOptions',
        'normalizeBodyParserErrors',
        'createDrainMiddleware',
        'markDraining',
        'ReadinessGate',
        'HealthController',
      ]) {
        expect(index).not.toContain(internal);
      }
    });
    it('exports the documented public surface', () => {
      for (const name of [
        'HttpModule',
        'configureHttpPlatform',
        'installGracefulShutdown',
        'getRequestContext',
        'REQUEST_CONTEXT_SERVICE',
        'READINESS_PROVIDER',
        'WebhookVerificationGuard',
        'isShuttingDown',
        'getHttpMetricsSnapshot',
      ]) {
        expect(index).toContain(name);
      }
    });
  });
});
