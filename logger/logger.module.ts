/**
 * LoggerModule.forRoot() — Logger spec §5, §12, §34, §37.
 *
 * `global: true`, matching Config's and Tracing's own pattern: every module in
 * the graph needs `LOGGER_SERVICE`. Reads its own settings from Config
 * (`ConfigModule.forFeature('logging', …)`, this module's own namespace — see
 * config/logging.schema.ts) and reads trace context from Tracing's plain,
 * no-DI `getTraceContext()` function (Tracing spec §4.2) — never a DI
 * dependency on `TRACING_SERVICE` for something this cheap and this hot-path.
 *
 * File and Sentry transports (§20, §24 — see SPEC-ERRATA.md E-L9, E-L10) are
 * registered here CONDITIONALLY, on `logging.file.enabled` /
 * `logging.sentry.enabled`, and always `critical: false` (§25's table only
 * ever hard-wires Console) — neither one existing, or either one failing to
 * come up, must never stop the app from booting or make Console's own health
 * look unhealthy because of it.
 *
 * Every transport registration carries its own level routing (`minLevel` / `levels` / `filter`):
 * File gets `logging.file.minLevel`, Sentry gets `logging.sentry.minLevel` minus AUDIT (an audit
 * record never goes to a third party) minus access-log lines, and a host-supplied transport may
 * declare `levels: ['audit']` to act as a dedicated audit sink.
 *
 * The module also owns the per-request middleware: `LoggerMiddleware` (request LogContext) and
 * `AccessLogMiddleware` (one line per request, written when the response finishes).
 */
import {
  Inject,
  Injectable,
  Module,
  RequestMethod,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
  type OnApplicationShutdown,
  type OnModuleInit,
  type Provider,
} from '@nestjs/common';
import type { AppConfig } from '../config/index.js';
import {
  CONFIG_SERVICE,
  ConfigModule,
  type ConfigService,
} from '../config/index.js';
import { getTraceContext } from '../tracing/index.js';
import type { LoggingConfig } from './config/logging.schema.js';
import {
  LOGGING_SECRET_PATHS,
  loggingConfigSchema,
} from './config/logging.schema.js';
import { emergencyLog } from './bootstrap/emergency-logger.js';
import {
  LOG_LEVEL_ORDER,
  type LogLevel,
  type LoggerModuleOptions,
  type LoggerRuntime,
} from './logger.port.js';
import {
  ACCESS_LOG_MODULE,
  AccessLogMiddleware,
} from './nest/access-log.middleware.js';
import { LoggerMiddleware } from './nest/logger.middleware.js';
import { LoggerServiceImpl, type LevelHolder } from './logger.service.js';
import {
  LOGGER_DISPATCHERS,
  LOGGER_LEVEL_HOLDER,
  LOGGER_OBSERVATION,
  LOGGER_OPTIONS,
  LOGGER_REDACTOR,
  LOGGER_RUNTIME,
  LOGGER_SAMPLER,
  LOGGER_SERVICE,
  LOGGER_TRANSPORTS,
} from './logger.tokens.js';
import { LoggerObservation } from './observation/logger.observation.js';
import { LogRedactor } from './redaction/log-redactor.js';
import { LogSampler } from './sampling/log-sampler.js';
import type { ServiceIdentity } from './serialization/entry-builder.js';
import { ConsoleTransport } from './transports/console/console.transport.js';
import { FileTransport } from './transports/file/file.transport.js';
import { SentryTransport } from './transports/sentry/sentry.transport.js';
import { TransportDispatcher } from './transports/transport-dispatcher.js';
import type { TransportRegistration } from './transports/transport.interface.js';

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

/** §12 — production default `json`, development/test default `pretty`, UNLESS
 *  `logging.format` was explicitly set (Config §5.7: an explicit value always
 *  outranks a derived one). */
function resolveConsoleMode(
  format: LoggingConfig['format'],
  env: AppConfig['env'],
): 'json' | 'pretty' {
  return (
    format ?? (env === 'development' || env === 'test' ? 'pretty' : 'json')
  );
}

/**
 * Subscribes to Config's hot-reload of `logging.level` (Config spec §10.1's
 * exact whitelisted leaf) and applies it to the shared `LevelHolder` — see
 * `logger.service.ts`'s own header for why a shared holder, not a copied field,
 * is what makes this reach every already-created child logger. Injects
 * `LOGGER_RUNTIME`, not `LOGGER_SERVICE` (§37's own worked example injects
 * `LOGGER_SERVICE` typed as `LoggerRuntime` — a mismatch corrected here; see
 * SPEC-ERRATA.md E-L6).
 */
@Injectable()
class LogLevelManager implements OnModuleInit {
  constructor(
    @Inject(CONFIG_SERVICE) private readonly config: ConfigService,
    @Inject(LOGGER_RUNTIME) private readonly runtime: LoggerRuntime,
  ) {}
  onModuleInit(): void {
    this.config.onChange<LoggingConfig['level']>('logging.level', (level) =>
      this.runtime.setLevel(level),
    );
  }
}

/**
 * Builds every registered transport for this run — Console always, File and
 * Sentry only when their own `enabled` flag is set, plus whatever
 * `LoggerModuleOptions.transports` the host app supplied. Split out of the
 * `LOGGER_TRANSPORTS` provider itself only because it's genuinely async now
 * (`SentryTransport.create()` awaits a dynamic `import()`) — Nest's
 * `useFactory` supports an async factory directly, so this is still one DI
 * provider, just backed by a named function instead of an inline arrow.
 */
async function buildTransportRegistrations(
  config: ConfigService,
  options: LoggerModuleOptions,
  redactor: LogRedactor,
): Promise<TransportRegistration[]> {
  const logging = config.getNamespace<LoggingConfig>('logging');
  const app = config.getNamespace<AppConfig>('app');

  const registrations: TransportRegistration[] = [
    {
      // §25 — the guaranteed-available fallback: always critical.
      transport: new ConsoleTransport({
        mode: resolveConsoleMode(logging.format, app.env),
      }),
      critical: true,
    },
  ];

  if (logging.file.enabled) {
    registrations.push({
      transport: new FileTransport({
        appPath: logging.file.appPath,
        errorPath: logging.file.errorPath,
        // `maxSizeMb`, not `maxSizeMB` — see logging.schema.ts's own header for why the
        // capitalization here is load-bearing, not cosmetic.
        maxSizeBytes: logging.file.maxSizeMb * 1024 * 1024,
        maxFiles: logging.file.maxFiles,
        compress: logging.file.compress,
        datePattern: logging.file.datePattern,
      }),
      critical: false, // §25 — File is never critical, only Console is.
      minLevel: logging.file.minLevel,
    });
  }

  if (logging.sentry.enabled) {
    // `create()` never throws (sentry.transport.ts) — `undefined` means the SDK failed to
    // load or initialize (not installed, bad DSN, unreachable at boot, …); degrade to
    // Console(+File) rather than fail application bootstrap over it. `onFailure` still
    // reports it via `emergencyLog` — this module's own last-resort reporting path,
    // deliberately independent of everything else in Logger (emergency-logger.ts) — so a
    // silently-disabled Sentry transport doesn't go unnoticed by whoever operates this.
    const sentry = await SentryTransport.create(
      {
        dsn: logging.sentry.dsn as string, // guaranteed present — logging.schema.ts's own superRefine
        environment: logging.sentry.environment ?? app.env,
        release: logging.sentry.release ?? app.version,
        // The SAME redactor the log entries went through, applied once more in Sentry's beforeSend.
        scrubText: (text) => redactor.redactText(text),
      },
      (err) =>
        emergencyLog(
          'Sentry transport failed to initialize — continuing without it',
          err,
        ),
    );
    if (sentry)
      registrations.push({
        transport: sentry,
        critical: false,
        // From `logging.sentry.minLevel` up, but never AUDIT (compliance records stay on-platform).
        levels: levelsFrom(logging.sentry.minLevel).filter(
          (l) => l !== 'audit',
        ),
        // Access-log lines are not errors: a 5xx is already reported by whoever threw it.
        filter: (entry) => entry.module !== ACCESS_LOG_MODULE,
      });
  }

  for (const extra of options.transports ?? []) {
    registrations.push({
      transport: extra,
      critical: extra.critical ?? false,
      levels: extra.levels,
      minLevel: extra.minLevel,
    });
  }
  return registrations;
}

const levelsFrom = (min: LogLevel): LogLevel[] =>
  LOG_LEVEL_ORDER.slice(LOG_LEVEL_ORDER.indexOf(min));

@Module({})
export class LoggerModule implements NestModule, OnApplicationShutdown {
  constructor(
    @Inject(LOGGER_DISPATCHERS)
    private readonly dispatchers: TransportDispatcher[],
    @Inject(LOGGER_OPTIONS) private readonly options: LoggerModuleOptions,
  ) {}

  /** Request-scoped LogContext first, then the access log that reads it. Express 5 wildcard syntax. */
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(LoggerMiddleware, AccessLogMiddleware)
      .forRoutes({ path: '{*splat}', method: RequestMethod.ALL });
  }

  /**
   * §34 — runs in Nest's LAST shutdown phase: flush and close every transport (bounded by
   * `shutdownTimeoutMs`, default 5000 ms).
   *
   * The order against Tracing is guaranteed by lifecycle PHASES, not by module import order:
   * Nest runs all `onModuleDestroy`, then all `beforeApplicationShutdown` (Tracing's bounded SDK
   * flush lives there), then all `onApplicationShutdown` (this). Whatever Tracing logs while
   * flushing therefore still reaches a transport. Module order inside a phase is an
   * implementation detail and nothing here relies on it.
   *
   * Consequence for other modules: work that must still LOG during shutdown (draining a queue,
   * closing a DB pool) belongs in `onModuleDestroy`/`beforeApplicationShutdown`. A line logged
   * from another module's `onApplicationShutdown` can race this hook and is counted as a
   * `transport_closed` drop if it loses.
   */
  async onApplicationShutdown(): Promise<void> {
    const timeoutMs =
      this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    await Promise.all(this.dispatchers.map((d) => d.close(timeoutMs)));
  }

  static forRoot(options: LoggerModuleOptions = {}): DynamicModule {
    const providers: Provider[] = [
      { provide: LOGGER_OPTIONS, useValue: options },
      {
        provide: LOGGER_OBSERVATION,
        useFactory: () => new LoggerObservation(),
      },
      {
        provide: LOGGER_REDACTOR,
        useFactory: (config: ConfigService) => {
          const { redact } = config.getNamespace<LoggingConfig>('logging');
          return new LogRedactor(redact.paths, { pii: redact.pii });
        },
        inject: [CONFIG_SERVICE],
      },
      {
        provide: LOGGER_SAMPLER,
        useFactory: (config: ConfigService) =>
          new LogSampler(
            config.getNamespace<LoggingConfig>('logging').sampling,
          ),
        inject: [CONFIG_SERVICE],
      },
      {
        provide: LOGGER_TRANSPORTS,
        useFactory: (
          config: ConfigService,
          redactor: LogRedactor,
        ): Promise<TransportRegistration[]> =>
          buildTransportRegistrations(config, options, redactor),
        inject: [CONFIG_SERVICE, LOGGER_REDACTOR],
      },
      {
        provide: LOGGER_DISPATCHERS,
        useFactory: (
          registrations: TransportRegistration[],
          observation: LoggerObservation,
        ) => registrations.map((r) => new TransportDispatcher(r, observation)),
        inject: [LOGGER_TRANSPORTS, LOGGER_OBSERVATION],
      },
      {
        // The single shared, mutable level cell every logger instance (root + every
        // child) reads from — see logger.service.ts's own header for why.
        provide: LOGGER_LEVEL_HOLDER,
        useFactory: (config: ConfigService): LevelHolder => ({
          current: config.getNamespace<LoggingConfig>('logging').level,
        }),
        inject: [CONFIG_SERVICE],
      },
      {
        provide: LOGGER_SERVICE,
        useFactory: (
          dispatchers: TransportDispatcher[],
          redactor: LogRedactor,
          sampler: LogSampler,
          observation: LoggerObservation,
          levelHolder: LevelHolder,
          config: ConfigService,
        ) => {
          const logging = config.getNamespace<LoggingConfig>('logging');
          const app = config.getNamespace<AppConfig>('app');
          const identity: ServiceIdentity = {
            service: app.name,
            environment: app.env,
            instanceId: app.instanceId,
          };
          return new LoggerServiceImpl({
            dispatchers,
            identity,
            redactor,
            sampler,
            limit: {
              sizeLimitBytes: logging.metadata.sizeLimitBytes,
              sizeLimitPolicy: logging.metadata.sizeLimitPolicy,
            },
            observation,
            levelHolder,
            getTraceContext,
          });
        },
        inject: [
          LOGGER_DISPATCHERS,
          LOGGER_REDACTOR,
          LOGGER_SAMPLER,
          LOGGER_OBSERVATION,
          LOGGER_LEVEL_HOLDER,
          CONFIG_SERVICE,
        ],
      },
      { provide: LOGGER_RUNTIME, useExisting: LOGGER_SERVICE },
      LogLevelManager,
    ];

    return {
      module: LoggerModule,
      global: true,
      imports: [
        ConfigModule.forFeature('logging', loggingConfigSchema, {
          secretPaths: LOGGING_SECRET_PATHS,
        }),
      ],
      providers: [...providers, LoggerMiddleware, AccessLogMiddleware],
      exports: [LOGGER_SERVICE, LOGGER_RUNTIME],
    };
  }
}
