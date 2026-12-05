/**
 * Validation error formatting — Config spec §7.9, §11.5.
 *
 * Errors are shown by ENVIRONMENT VARIABLE NAME (the person fixing the problem opens
 * `.env`, not the schema source), and redaction is unconditional: a path listed in a
 * namespace's `secretPaths` never has its received value rendered, regardless of
 * whether the underlying Zod issue or a thrown message happened to include it.
 */
import type { ZodIssue } from 'zod';
import type { ConfigRegistryImpl } from '../schema/registry.js';
import { scrub } from '../schema/secret-paths.js';
import type { MergedEntry } from '../store/config.store.js';
import { pathToEnvName } from '../util/env-name.js';

const MAX_SHOWN = 60;
const shorten = (s: string): string =>
  s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;

/** Zod 4 issue codes. Never reuse Zod's own message for a secret path — see formatZodIssues. */
const SAFE_SECRET_MESSAGES: Record<string, string> = {
  too_small: 'value is too short',
  too_big: 'value is too long',
  invalid_format: 'value has an invalid format',
  invalid_type: 'value has an invalid type',
  invalid_value: 'value is not one of the allowed values',
  invalid_union: 'value matches none of the allowed shapes',
  not_multiple_of: 'value is not a valid multiple',
  custom: 'value is invalid',
};

const MISSING_VALUE_CODES: ReadonlySet<string> = new Set([
  'invalid_type',
  'invalid_value',
  'invalid_union',
]);

export function formatZodIssues(args: {
  namespace: string;
  issues: readonly ZodIssue[];
  registry: ConfigRegistryImpl;
  merged: ReadonlyMap<string, MergedEntry>;
  /** Every known secret value, for the final belt-and-braces scrub. */
  secretValues: readonly string[];
}): string[] {
  const { namespace, issues, registry, merged, secretValues } = args;
  return issues.map((issue) => {
    // Zod 4 paths are PropertyKey[]; config keys are only ever strings or array indices.
    const path = issue.path.map((p) =>
      typeof p === 'symbol' ? p.toString() : p,
    );
    const envName = pathToEnvName([namespace, ...path]);
    const isSecret = registry.isSecretIssuePath(namespace, path);
    const hasIndex = path.some((p) => typeof p === 'number');
    const raw = hasIndex
      ? undefined
      : merged.get([namespace, ...path].join('.'));

    let text: string;
    // `input` is only present because the validator parses with `reportInput: true`; it is
    // used ONLY to tell "nothing was supplied" from "the wrong thing was supplied" and is
    // never rendered (Zod 3 exposed this as `issue.received === 'undefined'`). Zod 4 reports a
    // missing value as `invalid_type` for primitives/objects but as `invalid_value` for
    // enums/literals and `invalid_union` for unions, so all three count as "not set".
    if (issue.input === undefined && MISSING_VALUE_CODES.has(issue.code)) {
      text = 'required (env var not set)';
    } else if (isSecret) {
      // Never reuse Zod's own message here: enum/literal messages embed the received value.
      text = `${SAFE_SECRET_MESSAGES[issue.code] ?? 'value is invalid'} (received [REDACTED])`;
    } else if (issue.code === 'invalid_type' && raw) {
      const hint =
        issue.expected === 'number' || issue.expected === 'boolean'
          ? ' (env vars are always strings — check for stray quotes)'
          : '';
      text = `expected ${issue.expected}, received string "${shorten(raw.value)}"${hint}`;
    } else {
      text = issue.message.startsWith(`${envName}: `)
        ? issue.message.slice(envName.length + 2)
        : issue.message;
    }
    return scrub(`${envName}: ${text}`, secretValues);
  });
}

/** The exact banner shape from §7.9 / §11.5. */
export function formatFailureBanner(errors: readonly string[]): string {
  return [
    '❌ ConfigModule — configuration errors detected:',
    ...errors.map((e) => `  • ${e}`),
    '',
    'Application startup aborted.',
  ].join('\n');
}
