import 'reflect-metadata';

import { existsSync } from 'node:fs';
import { type Server as HttpServer } from 'node:http';
import { basename, dirname, join } from 'node:path';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions } from '@nestjs/microservices';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { readDotEnvFile } from '@patches/config';

import { Logger as PinoLoggerService } from 'nestjs-pino';
import { validateEnv } from './config/env.schema.js';
import { embeddedWorkerEnabled, startEmbeddedWorker } from './embedded-worker.js';
import { createGrpcMicroservice } from './grpc-options.js';
import { webVitalsCorsMiddleware } from './modules/observability/web-vitals-cors.js';
import { ReadinessState } from './modules/system/readiness-state.js';
import { configureProxyTrust, mountConnectEdge } from './transport/connect/connect.middleware.js';

/**
 * Initialize OpenTelemetry instrumentation if enabled.
 * Must run before any other instrumented code is loaded.
 */
async function initializeTelemetryIfEnabled(): Promise<void> {
  if (process.env.OTEL_ENABLED === 'true') {
    await import('@patches/observability/instrumentation').then((m) => m.initializeTelemetry());
  }
}

/**
 * Load `.env` from the repo root in development so a fresh clone works with just
 * `cp .env.example .env` — never overrides a variable the shell/process manager
 * already set, and never runs in production (Fly.io/CI set real env vars, and a
 * dev-only `.env` file has no business affecting a production boot).
 *
 * The repo root is found by walking up from this module looking for
 * `pnpm-workspace.yaml` rather than hard-coding a relative depth: the same source
 * runs from `src/` under `nest start` and from `dist/` in production, and those
 * happen to sit at the same depth today, but searching is what actually makes
 * that not matter (same technique as `modules/system/server-build.ts`).
 */
export function loadDotEnv(): void {
  if (process.env.NODE_ENV === 'production') return;

  const startDir = typeof __dirname === 'string' ? __dirname : process.cwd();
  let current = startDir;
  for (;;) {
    // nestjs-doctor-ignore-next-line performance/no-sync-io -- boot-path only, runs before the event loop serves traffic
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) break;
    const parent = dirname(current);
    if (parent === current) return; // no repo root found; nothing to load
    current = parent;
  }

  const values = readDotEnvFile(join(current, '.env'));
  for (const [key, value] of Object.entries(values)) {
    process.env[key] ??= value;
  }
}

/**
 * Host interface for Nest's always-on HTTP listener (`/healthz`, Connect edge, optional
 * federation surface). Matches `GRPC_HOST` so local development (`127.0.0.1`) stays
 * loopback-only instead of silently binding every network interface (`::`/`0.0.0.0`), while
 * container/Fly deployments (`GRPC_HOST=0.0.0.0`) remain reachable from the edge proxy.
 */
export function httpBindHost(grpcHost: string): string {
  return grpcHost;
}

/**
 * The loopback address the Connect edge dials for its internal gRPC calls (ADR 0016 §3).
 * `GRPC_HOST` is `0.0.0.0` in production (so the gRPC server itself binds every interface for
 * Fly's proxy) — that's never a valid address to *connect to*, so the proxy always targets
 * `127.0.0.1` instead in that case (`::1` for `::`), and `GRPC_HOST` verbatim otherwise
 * (dev's `127.0.0.1`, or a test's bound loopback address).
 */
export function grpcLoopbackUrl(grpcHost: string, grpcPort: number): string {
  const host = grpcHost === '0.0.0.0' ? '127.0.0.1' : grpcHost === '::' ? '::1' : grpcHost;
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${String(grpcPort)}`;
}

const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EAI_AGAIN',
]);

function redactConnectionCredentials(text: string): string {
  return text.replace(
    /((?:postgres(?:ql)?|https?|redis|amqps?):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    '$1[REDACTED]$3',
  );
}

function readErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

function readErrorEndpoint(error: unknown): { address: string; formatted: string } | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as { address?: unknown; port?: unknown };
  const address =
    typeof record.address === 'string' && record.address.length > 0 ? record.address : undefined;
  if (address === undefined) return undefined;
  const port =
    typeof record.port === 'number' && Number.isFinite(record.port) ? record.port : undefined;
  if (port !== undefined) {
    return {
      address,
      formatted: address.includes(':')
        ? `[${address}]:${String(port)}`
        : `${address}:${String(port)}`,
    };
  }
  return { address, formatted: address };
}

function collectErrorDetails(
  error: unknown,
  codes: Set<string>,
  summaries: string[],
  seen: Set<unknown>,
): void {
  if (seen.has(error)) return;
  if (typeof error === 'object' && error !== null) {
    seen.add(error);
  }

  const code = readErrorCode(error);
  if (code !== undefined) codes.add(code);

  if (error instanceof AggregateError) {
    const innerErrors = Array.isArray(error.errors) ? (error.errors as readonly unknown[]) : [];
    for (const inner of innerErrors) {
      collectErrorDetails(inner, codes, summaries, seen);
    }
  }

  if (error instanceof Error) {
    if (error.cause !== undefined) {
      collectErrorDetails(error.cause, codes, summaries, seen);
    }
    const message = error.message.trim();
    const endpoint = readErrorEndpoint(error);
    if (message.length > 0) {
      const summary =
        endpoint !== undefined && !message.includes(endpoint.address)
          ? `${message} (${endpoint.formatted})`
          : message;
      if (!summaries.includes(summary)) summaries.push(summary);
    } else if (code !== undefined) {
      const summary = endpoint !== undefined ? `${code} ${endpoint.formatted}` : code;
      if (!summaries.includes(summary)) summaries.push(summary);
    }
  } else if (typeof error === 'string' && error.trim().length > 0) {
    const trimmed = error.trim();
    if (!summaries.includes(trimmed)) summaries.push(trimmed);
  }
}

/**
 * Formats startup failures for stderr without leaking connection credentials. Unwraps Node's
 * dual-stack `AggregateError` (whose `.message` is often empty when `localhost` fails on both
 * `::1` and `127.0.0.1`) and appends an actionable hint for port collisions and unreachable
 * dependencies such as PostgreSQL.
 */
export function formatBootstrapError(error: unknown): string {
  const codes = new Set<string>();
  const summaries: string[] = [];
  collectErrorDetails(error, codes, summaries, new Set());

  let base: string;
  if (
    error instanceof AggregateError &&
    error.message.trim().length === 0 &&
    summaries.length > 0
  ) {
    const header = `${error.name}: ${summaries.join('; ')}`;
    if (error.stack !== undefined && error.stack.startsWith(error.name)) {
      base = header + error.stack.slice(error.name.length);
    } else {
      base = header;
    }
  } else if (error instanceof Error) {
    base = error.stack ?? (error.message.length > 0 ? error.message : error.name);
    const missingSummaries = summaries.filter((summary) => !base.includes(summary));
    if (missingSummaries.length > 0) {
      base = `${base}\nCaused by: ${missingSummaries.join('; ')}`;
    }
  } else {
    base = String(error);
  }

  const hint = codes.has('EADDRINUSE')
    ? 'Hint: configured bind address/port is already in use. Stop the conflicting process or override GRPC_PORT, HTTP_PORT, or METRICS_PORT.'
    : [...codes].some((code) => UNREACHABLE_ERROR_CODES.has(code))
      ? 'Hint: required service dependency is unreachable (e.g. PostgreSQL). Verify DATABASE_URL and ensure PostgreSQL is running (`mise run compose -- up -d`).'
      : undefined;

  return redactConnectionCredentials(hint === undefined ? base : `${base}\n${hint}`);
}

export interface ServerRuntimeApp {
  startAllMicroservices(): Promise<unknown>;
  listen(port: number, hostname?: string): Promise<unknown>;
  close(): Promise<void>;
  enableShutdownHooks(): unknown;
}

export interface ServerRuntimeResources {
  readonly app: ServerRuntimeApp;
  readonly health: { setStatus(status: 'SERVING' | 'NOT_SERVING'): void };
  readonly readiness: { setServing(serving: boolean): void };
  readonly connectEdge: { close(): void };
  readonly log: (message: string) => void;
  readonly warn?: (message: string) => void;
  readonly startMetrics?: () => Promise<() => Promise<void>>;
  readonly startEmbeddedWorker?: () => { stop(): Promise<void> };
  readonly registerSignal?: (signal: 'SIGTERM' | 'SIGINT', handler: () => void) => void;
  readonly removeSignal?: (signal: 'SIGTERM' | 'SIGINT', handler: () => void) => void;
}

export interface StartServerRuntimeOptions {
  readonly grpcUrl: string;
  readonly httpHost: string;
  readonly httpPort: number;
  readonly publicOrigin: string;
  readonly nodeEnv: string;
  readonly instanceName: string;
  readonly federationEnabled: boolean;
  readonly metricsEnabled: boolean;
  readonly metricsPort: number;
}

/**
 * Starts the server's gRPC, HTTP, optional metrics, and optional embedded-worker listeners
 * with deterministic rollback on partial boot failure and clean teardown on `SIGTERM`/`SIGINT`.
 *
 * Without rollback, an `EADDRINUSE` failure on `HTTP_PORT` or `METRICS_PORT` after gRPC has
 * bound leaves the gRPC microservice and database pool open so the process hangs forever with
 * `process.exitCode = 1`. Similarly, stopping the metrics server on shutdown prevents its open
 * HTTP handle from pinning the event loop alive after `SIGTERM`.
 */
export async function startServerRuntime(
  resources: ServerRuntimeResources,
  options: StartServerRuntimeOptions,
): Promise<void> {
  const {
    app,
    health,
    readiness,
    connectEdge,
    log,
    warn = log,
    registerSignal = (signal, handler) => {
      process.once(signal, handler);
    },
    removeSignal = (signal, handler) => {
      process.off(signal, handler);
    },
  } = resources;

  let stopMetrics: (() => Promise<void>) | undefined;
  let embeddedWorker: { stop(): Promise<void> } | undefined;
  let draining = false;

  const stopServing = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (draining) return;
    draining = true;
    log(`received ${signal}, draining`);
    health.setStatus('NOT_SERVING');
    readiness.setServing(false);
    connectEdge.close();
    if (stopMetrics !== undefined) {
      const stop = stopMetrics;
      stopMetrics = undefined;
      void stop().catch((error: unknown) => {
        warn(`metrics server shutdown failed: ${formatBootstrapError(error)}`);
      });
    }
    if (embeddedWorker !== undefined) {
      const worker = embeddedWorker;
      embeddedWorker = undefined;
      void worker.stop().catch((error: unknown) => {
        warn(`embedded worker shutdown failed: ${formatBootstrapError(error)}`);
      });
    }
  };

  const onSigterm = (): void => {
    removeSignal('SIGINT', onSigint);
    stopServing('SIGTERM');
  };
  const onSigint = (): void => {
    removeSignal('SIGTERM', onSigterm);
    stopServing('SIGINT');
  };

  // Drain order matters (A-044): Node runs signal listeners in registration order, so the
  // health flip to NOT_SERVING (and connectEdge/metrics/embedded-worker teardown) is
  // registered *before* Nest's shutdown hooks — otherwise the gRPC server is already closing
  // by the time the check reports unhealthy. Nest's hooks then run
  // `onModuleDestroy`/`onApplicationShutdown` and close gRPC (grpc-js `tryShutdown` waits for
  // in-flight calls) and the HTTP server (spec §124). fly.toml's `kill_timeout` must exceed
  // this drain (see infra/fly/fly.toml).
  registerSignal('SIGTERM', onSigterm);
  registerSignal('SIGINT', onSigint);
  app.enableShutdownHooks();

  try {
    await app.startAllMicroservices();
    log(
      `patches gRPC server listening on ${options.grpcUrl} (env=${options.nodeEnv}, instance=${options.instanceName})`,
    );

    await app.listen(options.httpPort, options.httpHost);
    log(
      `patches HTTP listener on ${options.httpHost}:${String(options.httpPort)} — /healthz, Connect edge` +
        (options.federationEnabled ? ', federation surface' : '') +
        ` (origin=${options.publicOrigin})`,
    );

    if (options.metricsEnabled && resources.startMetrics !== undefined) {
      stopMetrics = await resources.startMetrics();
      log(`metrics server listening on :${String(options.metricsPort)}`);
    }

    // Only advertise SERVING once every configured listener has actually bound so a partial
    // startup failure never briefly reports healthy on gRPC before tearing down.
    health.setStatus('SERVING');
    readiness.setServing(true);

    // Scale-to-zero: run the job worker on this same Machine so it can stop when idle (see
    // `embedded-worker.ts`). Off by default; the dedicated `worker` process group is unaffected.
    if (resources.startEmbeddedWorker !== undefined) {
      embeddedWorker = resources.startEmbeddedWorker();
    }
  } catch (startupError: unknown) {
    removeSignal('SIGTERM', onSigterm);
    removeSignal('SIGINT', onSigint);
    health.setStatus('NOT_SERVING');
    readiness.setServing(false);

    try {
      connectEdge.close();
    } catch (cleanupError: unknown) {
      warn(
        `connect edge cleanup failed after startup error: ${formatBootstrapError(cleanupError)}`,
      );
    }

    if (stopMetrics !== undefined) {
      const stop = stopMetrics;
      stopMetrics = undefined;
      try {
        await stop();
      } catch (cleanupError: unknown) {
        warn(
          `metrics server cleanup failed after startup error: ${formatBootstrapError(cleanupError)}`,
        );
      }
    }

    if (embeddedWorker !== undefined) {
      const worker = embeddedWorker;
      embeddedWorker = undefined;
      try {
        await worker.stop();
      } catch (cleanupError: unknown) {
        warn(
          `embedded worker cleanup failed after startup error: ${formatBootstrapError(cleanupError)}`,
        );
      }
    }

    try {
      await app.close();
    } catch (cleanupError: unknown) {
      warn(`application cleanup failed after startup error: ${formatBootstrapError(cleanupError)}`);
    }

    throw startupError;
  }
}

async function bootstrap(): Promise<void> {
  await initializeTelemetryIfEnabled();
  loadDotEnv();

  // This must stay a dynamic import after `loadDotEnv()`: `app.module.ts` validates
  // FEDERATION_ENABLED at module-evaluation time, and ESM static imports run before any
  // function body. A static AppModule import here would therefore make fresh-clone `.env`
  // loading too late for both the federation flag and required auth-envelope secrets.
  const { AppModule } = await import('./app.module.js');

  // Validated before Nest exists: the bind address is needed to construct the
  // microservice, and a malformed environment must abort the boot outright.
  const env = validateEnv(process.env);

  const url = `${env.GRPC_HOST}:${String(env.GRPC_PORT)}`;
  const httpHost = httpBindHost(env.GRPC_HOST);
  // S-001 (`docs/operations/capacity.md`): per-connection gRPC limits — real grpc-core channel
  // args, config-driven so an operator can retune without a code change.
  const { options, health } = createGrpcMicroservice(url, {
    reflection: env.GRPC_REFLECTION,
    channelOptions: {
      'grpc.max_concurrent_streams': env.GRPC_MAX_CONCURRENT_STREAMS,
      'grpc.max_connection_age_ms': env.GRPC_MAX_CONNECTION_AGE_MS,
      'grpc.max_connection_idle_ms': env.GRPC_MAX_CONNECTION_IDLE_MS,
      'grpc.keepalive_time_ms': env.GRPC_KEEPALIVE_TIME_MS,
      'grpc.keepalive_timeout_ms': env.GRPC_KEEPALIVE_TIMEOUT_MS,
      'grpc.max_send_message_length': env.GRPC_MAX_MESSAGE_BYTES,
      'grpc.max_receive_message_length': env.GRPC_MAX_MESSAGE_BYTES,
    },
  });

  // A full Nest HTTP application (the NestJS "hybrid app" pattern, `docs/research/
  // nestjs-grpc-protobuf.md` §"Hybrid app"), not `NestFactory.createMicroservice` — gRPC is
  // attached via `connectMicroservice` below and stays the primary transport. `app.listen()`
  // below is now **always** called (ADR 0016 §4 — this changed deliberately from the
  // previous "only when FEDERATION_ENABLED" behaviour): the HTTP listener now also serves
  // `/healthz` and the Connect edge (`/patches.v1.*`, web/RN clients) on every node. What
  // stays conditional on `FEDERATION_ENABLED` is `FederationHttpModule` itself
  // (`app.module.ts`) — webfinger/actor/inbox/outbox are absent from the DI graph, not
  // merely unrouted, when federation is off, which is what actually preserves spec §176's
  // "zero new network surface" intent for that surface specifically.
  //
  // `bodyParser: false`: Nest's default Express body parser would otherwise consume the
  // request stream for any `application/json`-ish request before `expressConnectMiddleware`
  // (mounted by `mountConnectEdge` below) gets a chance to read it itself
  // (`docs/research/connect-es.md` §4) — the federation HTTP surface already relied on no
  // body parser running ahead of its own raw body collector (`FederationHttpModule`), so
  // disabling it globally here just makes that reliance explicit instead of accidental.
  //
  // `abortOnError: false`: lets startup failures (such as an unreachable PostgreSQL instance)
  // reject into `bootstrap().catch(...)` so buffered logs flush and `formatBootstrapError()`
  // prints an actionable, credential-redacted diagnostic before exiting with code 1.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    bodyParser: false,
    abortOnError: false,
  });

  let connectEdge: ReturnType<typeof mountConnectEdge> | undefined;
  let enteredRuntime = false;
  try {
    // `PinoLogger` itself is TRANSIENT-scoped (nestjs-pino) and lacks `log()`, so it can be
    // neither `app.get()`-ed nor passed to `useLogger()`. The library's `Logger` wrapper is a
    // singleton `LoggerService` over the shared pino instance — the documented app logger.
    const appLogger = app.get(PinoLoggerService);
    app.useLogger(appLogger);
    // `inheritAppConfig: true` is load-bearing: a hybrid app's connected microservices do NOT
    // get the `APP_FILTER`/`APP_INTERCEPTOR` providers (RpcExceptionsFilter, request-context
    // + logging interceptors) unless told to inherit them — without it every AppError surfaced
    // to gRPC clients as INTERNAL "Internal server error" (found on the first Fly deploy; the
    // in-process test server uses `createMicroservice` and never hit it).
    app.connectMicroservice<MicroserviceOptions>(options, { inheritAppConfig: true });

    // `TRUST_PROXY_HEADERS` (A-039) now also governs Express's own peer-IP derivation
    // (`req.ip`), which the Connect edge forwards as `x-forwarded-for` for internal gRPC calls
    // (ADR 0016 §7) — set *before* `mountConnectEdge` so its `contextValues` hook reads the
    // already-trust-proxy-aware value.
    configureProxyTrust(app, env.TRUST_PROXY_HEADERS);
    connectEdge = mountConnectEdge(app, {
      grpcUrl: grpcLoopbackUrl(env.GRPC_HOST, env.GRPC_PORT),
      webOrigins: env.WEB_ORIGINS,
      grpcMaxMessageBytes: env.GRPC_MAX_MESSAGE_BYTES,
    });
    // B-182: same `webOrigins` allow-list as the Connect edge, scoped to its own route instead
    // of `/patches.v1.*` — see `web-vitals-cors.ts`'s doc comment for why this route needs its
    // own CORS preflight handling at all.
    app.use(webVitalsCorsMiddleware(env.WEB_ORIGINS));

    // S-001 (`docs/operations/capacity.md`): raw Node `http.Server` tuning for the always-on
    // HTTP listener — the only edge with a directly internet-facing socket (gRPC sits behind
    // Fly's TCP proxy). Must be set before `app.listen()` below to take effect.
    const httpServer: HttpServer = app.getHttpServer();
    httpServer.maxConnections = env.HTTP_MAX_CONNECTIONS;
    httpServer.requestTimeout = env.HTTP_REQUEST_TIMEOUT_MS;
    httpServer.headersTimeout = env.HTTP_HEADERS_TIMEOUT_MS;
    httpServer.keepAliveTimeout = env.HTTP_KEEPALIVE_TIMEOUT_MS;

    // `ReadinessState` (A-043) mirrors the gRPC health status into Nest's DI graph so
    // `HealthService` — resolved by `HealthController`, now always reachable at
    // `GET /healthz` since the HTTP adapter is always-on — can read it. Every
    // `health.setStatus` call is paired with a `readiness.setServing` call so the two never
    // disagree.
    const readiness = app.get(ReadinessState);

    enteredRuntime = true;
    await startServerRuntime(
      {
        app,
        health,
        readiness,
        connectEdge,
        log: (message) => {
          appLogger.log(message);
        },
        warn: (message) => {
          appLogger.warn(message);
        },
        ...(env.METRICS_ENABLED === 'true'
          ? {
              startMetrics: async () => {
                const { startMetricsServer, stopMetricsServer } =
                  await import('@patches/observability/metrics-server');
                await startMetricsServer(env.METRICS_PORT);
                return stopMetricsServer;
              },
            }
          : {}),
        ...(embeddedWorkerEnabled(process.env)
          ? {
              startEmbeddedWorker: () =>
                startEmbeddedWorker({
                  entrypoint: process.env.WORKER_ENTRYPOINT ?? 'worker/dist/main.js',
                  log: (message) => {
                    appLogger.log(message);
                  },
                }),
            }
          : {}),
      },
      {
        grpcUrl: url,
        httpHost,
        httpPort: env.HTTP_PORT,
        publicOrigin: env.PUBLIC_ORIGIN,
        nodeEnv: env.NODE_ENV,
        instanceName: env.INSTANCE_NAME,
        federationEnabled: env.FEDERATION_ENABLED,
        metricsEnabled: env.METRICS_ENABLED === 'true',
        metricsPort: env.METRICS_PORT,
      },
    );
  } catch (error: unknown) {
    if (!enteredRuntime) {
      connectEdge?.close();
      await app.close();
    }
    throw error;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && basename(invokedPath) === 'main.js') {
  bootstrap().catch((error: unknown) => {
    // If `NestFactory.create` failed while `bufferLogs: true` was active (before
    // `app.useLogger(...)` ran), flush Nest's static log buffer so buffered startup
    // diagnostics and the error below are emitted instead of staying trapped in memory.
    Logger.flush();
    // The logger may not exist yet (config failures happen first), so this is the
    // one place the server writes directly to stderr.
    new Logger('Bootstrap').error(formatBootstrapError(error));
    process.exitCode = 1;
  });
}
