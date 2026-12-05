/**
 * `isZodErrorLike()` / `summarizeZodIssues()` — E-V18. The contract must agree with the three private copies it
 * replaces (Errors' `isZodErrorLike`, Queue's `isZodLikeError` / `summarizeZodIssues`, Idempotency's `isZodErrorLike`) so a
 * module can adopt it with zero change in behaviour.
 */
import { z, ZodError } from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod/v3';
import { isZodErrorLike, summarizeZodIssues } from './index.js';

const failure = (
  schema: { parse: (v: unknown) => unknown },
  input: unknown,
): unknown => {
  let caught: unknown;
  try {
    schema.parse(input);
  } catch (e) {
    caught = e;
  }
  return caught;
};

describe('isZodErrorLike', () => {
  it('recognises an error from classic Zod 4, from zod/mini, from Zod 3 (zod/v3) and from a structurally-identical foreign copy', () => {
    const classic = failure(z.object({ n: z.number() }), { n: 'x' });
    const mini = failure(zm.object({ n: zm.number() }), { n: 'x' });
    const v3 = failure(z3.object({ n: z3.number() }), { n: 'x' });
    const foreign = {
      name: 'ZodError',
      issues: [{ path: ['a'], code: 'custom' }],
    };
    expect(classic).toBeInstanceOf(ZodError);
    // zod/mini throws a `$ZodError`, which is NOT an `instanceof` the classic ZodError — the very reason this check is structural.
    expect(mini).not.toBeInstanceOf(ZodError);
    expect([classic, mini, v3, foreign].map((e) => isZodErrorLike(e))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it.each([
    [undefined],
    [null],
    ['ZodError'],
    [42],
    [[]],
    [new Error('x')],
    [{}],
    [{ name: 'ZodError' }],
    [{ name: 'ZodError', issues: 'no' }],
    [{ name: 'Error', issues: [] }],
    [Object.assign(new Error('x'), { issues: [] })],
  ])('rejects %p', (value) => {
    expect(isZodErrorLike(value)).toBe(false);
  });

  it('is a type guard — after the check `issues` is readable without a cast', () => {
    const e: unknown = failure(z.string(), 1);
    if (isZodErrorLike(e)) expect(e.issues.length).toBe(1);
    else throw new Error('expected a ZodError');
  });
});

describe('summarizeZodIssues', () => {
  it('emits `path:code` only — never a message, never a received value', () => {
    const secret = 'PATIENT-9F3A-secret-value';
    // Zod 4 echoes a client-chosen KEY NAME in `unrecognized_keys` (and record `invalid_key`) issues — the leak this helper avoids.
    const e = failure(
      z.strictObject({ color: z.enum(['red', 'green']), n: z.number() }),
      { color: secret, n: secret, [secret]: 1 },
    );
    if (!isZodErrorLike(e)) throw new Error('expected a ZodError');
    const out = summarizeZodIssues(e);
    expect(out.sort()).toEqual([
      '(root):unrecognized_keys',
      'color:invalid_value',
      'n:invalid_type',
    ]);
    expect(JSON.stringify(out)).not.toContain(secret);
    expect((e as unknown as Error).message).toContain(secret); // the very leak this helper exists to avoid
  });

  it('collapses array indexes to [] (an index is request-controlled: it would explode log cardinality) and names the root', () => {
    const e = failure(
      z.object({ items: z.array(z.object({ id: z.string() })) }),
      { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    );
    if (!isZodErrorLike(e)) throw new Error('expected a ZodError');
    expect(summarizeZodIssues(e)).toEqual([
      'items.[].id:invalid_type',
      'items.[].id:invalid_type',
      'items.[].id:invalid_type',
    ]);
    const root = failure(z.string(), 1);
    if (!isZodErrorLike(root)) throw new Error('expected a ZodError');
    expect(summarizeZodIssues(root)).toEqual(['(root):invalid_type']);
  });

  it('caps the number of entries (default 20) and each path segment and code (40 characters)', () => {
    const many = {
      name: 'ZodError' as const,
      issues: Array.from({ length: 500 }, () => ({
        path: ['a'],
        code: 'custom',
      })),
    };
    expect(summarizeZodIssues(many)).toHaveLength(20);
    expect(summarizeZodIssues(many, 3)).toHaveLength(3);
    expect(summarizeZodIssues(many, 0)).toEqual([]);
    const long = {
      name: 'ZodError' as const,
      issues: [{ path: ['k'.repeat(90)], code: 'c'.repeat(90) }],
    };
    expect(summarizeZodIssues(long)).toEqual([
      `${'k'.repeat(40)}:${'c'.repeat(40)}`,
    ]);
  });

  it('tolerates malformed issues instead of throwing (it runs inside an error handler)', () => {
    const weird = {
      name: 'ZodError' as const,
      issues: [{}, { path: 'not-an-array', code: 5 }, { path: ['a', 2] }],
    };
    expect(summarizeZodIssues(weird)).toEqual([
      '(root):invalid',
      '(root):invalid',
      'a.[]:invalid',
    ]);
  });

  it('matches the output format Queue already logs, so Queue can adopt it unchanged', () => {
    const e = failure(z.object({ a: z.object({ b: z.array(z.number()) }) }), {
      a: { b: ['x'] },
    });
    if (!isZodErrorLike(e)) throw new Error('expected a ZodError');
    expect(summarizeZodIssues(e)).toEqual(['a.b.[]:invalid_type']);
  });
});
