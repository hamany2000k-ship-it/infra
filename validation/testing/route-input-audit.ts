/**
 * Route-input audit — finds handler parameters that reach the application UNVALIDATED.
 *
 * `ZodValidationPipe` validates a parameter only when its declared type is a `createZodDto()` class
 * (§4's deliberately narrow scope). The flip side, verified: `@Body() body: SomeInterface` or
 * `@Body() body: SomeClass` is accepted — every field, every type, every extra key — with NO warning of any
 * kind. A forgotten `createZodDto()` is therefore invisible in review, in tests, and in production.
 *
 * This audit makes it visible. It is a TEST/CI tool (like `tracing/testing/`, `config/testing/`): call it
 * from one e2e/unit test over the real application graph, and a handler that takes a `@Body()` or a
 * whole-object `@Query()`/`@Param()` that is not a Zod DTO fails the build:
 *
 * ```ts
 * const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
 * assertRouteInputsValidated(app);          // throws, listing every offender
 * ```
 *
 * A parameter counts as handled when its declared type IS a Zod DTO, or when the parameter carries its OWN
 * pipe (`@Body(new ParseArrayPipe(...))`, `@Param('id', ParseUUIDPipe)`) — that is an explicit decision by
 * the author. Named primitives (`@Param('id') id: string`) are only reported with `includeNamedPrimitives`.
 * The one exception (E-V14): an own `ZodValidationPipe` on a non-DTO type validates NOTHING — the pipe acts only on
 * `createZodDto()` classes — so `@Body(new ZodValidationPipe()) b: SomeInterface` is reported, with a note saying why.
 *
 * It ALSO proves the pipe is switched on (E-V13). Declared types alone say nothing about whether `ValidationModule` was
 * ever imported: an application that forgot it (or lost it in a refactor) had a green audit while every invalid body
 * returned 201 (reproduced). `assertRouteInputsValidated` therefore also fails when no `ZodValidationPipe` is registered
 * (`isValidationPipeRegistered`); pass `requireGlobalPipe: false` only for an application that wires the pipe some other way.
 *
 * Where it runs: the APPLICATION'S own test folder (e.g. `src/app.validation-audit.spec.ts`), never inside `infrastructure/` —
 * a test under a lower layer that imports `AppModule` is a lower-layer → higher-layer dependency (principle 10). This file only
 * needs the booted application it is handed, so it imports nothing above it.
 *
 * WebSocket gateways are part of the same surface (review H-4/M4): a `@SubscribeMessage()` handler's `@MessageBody()` is a
 * public input exactly like `@Body()`, and the audit reads it through the same walker, reported as source `message`. Nest's
 * gateway metadata keys are plain strings here and pinned to `@nestjs/websockets`' own constants by a unit test — this file
 * never imports `@nestjs/websockets`, so an application with no WebSocket gateway needs not install it (principle 10: no new
 * dependency for a test tool).
 *
 * It reads Nest's own route metadata; it never calls a handler, never starts a server and never logs.
 */
import type { INestApplicationContext } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import type { ZodDto } from '../dto/create-zod-dto.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';

// Nest's metadata keys and `RouteParamtypes` values. Pinned to Nest's own constants by a unit test
// (importing `@nestjs/common/constants` here would be a deep import into framework internals).
const ROUTE_ARGS_METADATA = '__routeArguments__';
const PATH_METADATA = 'path';
const DESIGN_PARAM_TYPES = 'design:paramtypes';
const BODY = 3;
const QUERY = 4;
const PARAM = 5;
// `@nestjs/websockets`: `GATEWAY_METADATA`, `MESSAGE_MAPPING_METADATA` and `WsParamtype.PAYLOAD` (`@MessageBody()`); `@ConnectedSocket()`
// (0) and `@Ack()` (13) are not input surfaces.
const GATEWAY_METADATA = 'websockets:is_gateway';
const MESSAGE_MAPPING_METADATA = 'websockets:message_mapping';
const WS_PAYLOAD = 3;

/** Where a parameter's value comes from: an HTTP request part, or the payload of a WebSocket message. */
export type RouteInputSource = 'body' | 'query' | 'param' | 'message';

const HTTP_KINDS: Readonly<Record<number, RouteInputSource>> = {
  [BODY]: 'body',
  [QUERY]: 'query',
  [PARAM]: 'param',
};
const WS_KINDS: Readonly<Record<number, RouteInputSource>> = {
  [WS_PAYLOAD]: 'message',
};
const DECORATOR_NAMES: Readonly<Record<RouteInputSource, string>> = {
  body: 'Body',
  query: 'Query',
  param: 'Param',
  message: 'MessageBody',
};

export interface UnvalidatedRouteInput {
  controller: string;
  handler: string;
  /** Position of the parameter in the handler's signature. */
  index: number;
  source: RouteInputSource;
  /** `@Query('page')` / `@Param('id')` → the selected key; whole-object parameters have none. */
  key?: string;
  /** The parameter's declared type as Nest sees it (`Object` for an interface). */
  declaredType: string;
  /** Why this is a finding when the reason is not simply "not a DTO" (E-V14: an own ZodValidationPipe on a non-DTO type). */
  note?: string;
}

export interface RouteInputAuditOptions {
  /** Also report named primitive selectors such as `@Param('id') id: string`. Default false. */
  includeNamedPrimitives?: boolean;
  /** Return true to accept a specific finding on purpose (a webhook that verifies a signature, a raw upload). */
  ignore?: (finding: UnvalidatedRouteInput) => boolean;
  /** `assertRouteInputsValidated` also fails when no `ZodValidationPipe` is registered. Default true (E-V13). */
  requireGlobalPipe?: boolean;
}

interface ParamMetadata {
  index: number;
  data?: unknown;
  pipes?: unknown[];
}

const isZodDtoClass = (type: unknown): boolean =>
  typeof type === 'function' && (type as Partial<ZodDto>).isZodDto === true;

/** An own pipe that is (an instance of) THIS module's pipe — it adds nothing on a non-DTO type (E-V14). */
const isZodValidationPipe = (pipe: unknown): boolean =>
  pipe === ZodValidationPipe || pipe instanceof ZodValidationPipe;

function methodNames(proto: object): string[] {
  const names = new Set<string>();
  for (
    let p: object | null = proto;
    p !== null && p !== Object.prototype;
    p = Object.getPrototypeOf(p) as object | null
  )
    for (const n of Object.getOwnPropertyNames(p))
      if (n !== 'constructor') names.add(n);
  return [...names];
}

/** One body / query / param parameter of one route handler, as Nest's metadata describes it. */
export interface RouteParam {
  controller: string;
  handler: string;
  index: number;
  source: RouteInputSource;
  /** The selected key for `@Query('page')` / `@Param('id')`; whole-object parameters have none. */
  key?: string;
  /** The parameter's declared type (`Object` for an interface, the class for a DTO). */
  declared: unknown;
  /** Pipes attached to this parameter alone (`@Body(new X())`). */
  pipes: unknown[];
}

type HandlerOwner = new (...args: never[]) => object;

/** Reads the body / query / param / message parameters of every handler of `owner` that `isHandler` accepts. */
function scanHandlers(
  owner: HandlerOwner,
  kinds: Readonly<Record<number, RouteInputSource>>,
  isHandler: (handler: unknown) => boolean,
  out: RouteParam[],
): void {
  const proto = owner.prototype as Record<string, unknown>;
  for (const name of methodNames(proto)) {
    if (!isHandler(proto[name])) continue;
    const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, owner, name) as
      Record<string, ParamMetadata> | undefined;
    if (!args) continue;
    const types =
      (Reflect.getMetadata(DESIGN_PARAM_TYPES, proto, name) as
        unknown[] | undefined) ?? [];

    for (const [slot, meta] of Object.entries(args)) {
      const source = kinds[Number(slot.split(':')[0])];
      if (source === undefined) continue; // @Req/@Res/@Headers/@Ip/@ConnectedSocket/@Ack/custom decorators — not a validation surface
      const named = typeof meta.data === 'string' && meta.data.length > 0;
      out.push({
        controller: owner.name,
        handler: name,
        index: meta.index,
        source,
        ...(named ? { key: meta.data as string } : {}),
        declared: types[meta.index],
        pipes: Array.isArray(meta.pipes) ? meta.pipes : [],
      });
    }
  }
}

/**
 * Every body / query / param / message parameter of every route of every controller AND every `@SubscribeMessage()` handler of
 * every WebSocket gateway, sorted. Internal to the audits (NOT exported from `index.ts`): `findUnvalidatedRouteInputs` and
 * `findUnboundedRouteSchemas` read the same graph through this one walker so they can never disagree about what a public
 * input is. (The field is still called `controller` for the gateway class.)
 */
export function collectRouteParams(app: INestApplicationContext): RouteParam[] {
  const params: RouteParam[] = [];
  const seen = new Set<unknown>(); // a class provided by two modules is one class
  const modules = app.get(ModulesContainer, { strict: false });

  for (const module of modules.values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as HandlerOwner | null;
      if (typeof controller !== 'function' || seen.has(controller)) continue;
      seen.add(controller);
      scanHandlers(
        controller,
        HTTP_KINDS,
        (handler) =>
          typeof handler === 'function' &&
          Reflect.getMetadata(PATH_METADATA, handler) !== undefined,
        params,
      );
    }
    for (const wrapper of module.providers.values()) {
      const gateway = wrapper.metatype as HandlerOwner | null;
      if (
        typeof gateway !== 'function' ||
        seen.has(gateway) ||
        Reflect.getMetadata(GATEWAY_METADATA, gateway) !== true
      )
        continue;
      seen.add(gateway);
      scanHandlers(
        gateway,
        WS_KINDS,
        (handler) =>
          typeof handler === 'function' &&
          Reflect.getMetadata(MESSAGE_MAPPING_METADATA, handler) === true,
        params,
      );
    }
  }
  return params.sort((a, b) =>
    `${a.controller}.${a.handler}.${a.index}`.localeCompare(
      `${b.controller}.${b.handler}.${b.index}`,
    ),
  );
}

/**
 * True when a `ZodValidationPipe` is registered anywhere in the application's provider graph — which is exactly what
 * `ValidationModule` does through `APP_PIPE`. False means NO handler parameter is being validated at all, whatever its type.
 */
export function isValidationPipeRegistered(
  app: INestApplicationContext,
): boolean {
  const modules = app.get(ModulesContainer, { strict: false });
  for (const module of modules.values())
    for (const wrapper of module.providers.values())
      if (
        wrapper.metatype === ZodValidationPipe ||
        wrapper.instance instanceof ZodValidationPipe
      )
        return true;
  return false;
}

export function findUnvalidatedRouteInputs(
  app: INestApplicationContext,
  options: RouteInputAuditOptions = {},
): UnvalidatedRouteInput[] {
  const findings: UnvalidatedRouteInput[] = [];
  for (const param of collectRouteParams(app)) {
    const named = param.key !== undefined;
    if (isZodDtoClass(param.declared)) continue;
    // A pipe OTHER than ours is an explicit decision by the author (ParseUUIDPipe, ParseArrayPipe…). Ours does nothing here.
    const hasOtherPipe = param.pipes.some((pipe) => !isZodValidationPipe(pipe));
    if (hasOtherPipe) continue;
    if (named && !options.includeNamedPrimitives) continue;
    const finding: UnvalidatedRouteInput = {
      controller: param.controller,
      handler: param.handler,
      index: param.index,
      source: param.source,
      ...(named ? { key: param.key } : {}),
      declaredType:
        typeof param.declared === 'function'
          ? param.declared.name || 'anonymous'
          : 'unknown',
      ...(param.pipes.length > 0
        ? {
            note: 'it carries its own ZodValidationPipe, which only validates createZodDto() classes',
          }
        : {}),
    };
    if (!options.ignore?.(finding)) findings.push(finding);
  }
  return findings;
}

/** Throws one Error listing every problem — the shape a CI failure should have. */
export function assertRouteInputsValidated(
  app: INestApplicationContext,
  options: RouteInputAuditOptions = {},
): void {
  const problems: string[] = [];
  if (options.requireGlobalPipe !== false && !isValidationPipeRegistered(app))
    problems.push(
      'No ZodValidationPipe is registered: NOTHING is being validated, whatever the parameter types say. Import ValidationModule in AppModule (it registers the pipe through APP_PIPE).',
    );
  const findings = findUnvalidatedRouteInputs(app, options);
  if (findings.length > 0) {
    const lines = findings.map(
      (f) =>
        `  ${f.controller}.${f.handler}() parameter #${f.index} @${DECORATOR_NAMES[f.source]}(${f.key ? `'${f.key}'` : ''}) is typed ${f.declaredType} — not a createZodDto() class${f.note ? ` (${f.note})` : ''}`,
    );
    problems.push(
      `${findings.length} route input(s) reach the application unvalidated:\n${lines.join('\n')}`,
    );
  }
  if (problems.length > 0) throw new Error(problems.join('\n\n'));
}
