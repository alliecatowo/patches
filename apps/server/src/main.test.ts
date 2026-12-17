import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  formatBootstrapError,
  grpcLoopbackUrl,
  httpBindHost,
  startServerRuntime,
  type ServerRuntimeApp,
  type ServerRuntimeResources,
  type StartServerRuntimeOptions,
} from './main.js';

const savedKeys = process.env.AUTH_CODE_DELIVERY_KEYS;
const savedActiveKey = process.env.AUTH_CODE_DELIVERY_ACTIVE_KEY_ID;

afterEach(() => {
  if (savedKeys === undefined) delete process.env.AUTH_CODE_DELIVERY_KEYS;
  else process.env.AUTH_CODE_DELIVERY_KEYS = savedKeys;
  if (savedActiveKey === undefined) delete process.env.AUTH_CODE_DELIVERY_ACTIVE_KEY_ID;
  else process.env.AUTH_CODE_DELIVERY_ACTIVE_KEY_ID = savedActiveKey;
  vi.resetModules();
});

function createRuntimeHarness(
  overrides: {
    app?: Partial<ServerRuntimeApp>;
    startMetrics?: ServerRuntimeResources['startMetrics'];
    startEmbeddedWorker?: ServerRuntimeResources['startEmbeddedWorker'];
  } = {},
) {
  const events: string[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const signals = new Map<'SIGTERM' | 'SIGINT', Set<() => void>>([
    ['SIGTERM', new Set()],
    ['SIGINT', new Set()],
  ]);

  const startAllMicroservices = vi.fn(() => {
    events.push('app.startAllMicroservices');
    return Promise.resolve();
  });
  const listen = vi.fn((port: number, hostname?: string) => {
    events.push(`app.listen(${String(port)},${hostname ?? ''})`);
    return Promise.resolve();
  });
  const close = vi.fn(() => {
    events.push('app.close');
    return Promise.resolve();
  });
  const enableShutdownHooks = vi.fn(() => {
    events.push('app.enableShutdownHooks');
  });

  const app: ServerRuntimeApp = {
    startAllMicroservices,
    listen,
    close,
    enableShutdownHooks,
    ...overrides.app,
  };

  const setStatus = vi.fn((status: 'SERVING' | 'NOT_SERVING') => {
    events.push(`health.${status}`);
  });
  const health = { setStatus };

  const setServing = vi.fn((serving: boolean) => {
    events.push(`readiness.${String(serving)}`);
  });
  const readiness = { setServing };

  const edgeClose = vi.fn(() => {
    events.push('connectEdge.close');
  });
  const connectEdge = { close: edgeClose };

  const resources: ServerRuntimeResources = {
    app,
    health,
    readiness,
    connectEdge,
    log: (message) => {
      logs.push(message);
    },
    warn: (message) => {
      warnings.push(message);
    },
    ...(overrides.startMetrics !== undefined ? { startMetrics: overrides.startMetrics } : {}),
    ...(overrides.startEmbeddedWorker !== undefined
      ? { startEmbeddedWorker: overrides.startEmbeddedWorker }
      : {}),
    registerSignal: (signal, handler) => {
      events.push(`signal.register.${signal}`);
      signals.get(signal)?.add(handler);
    },
    removeSignal: (signal, handler) => {
      events.push(`signal.remove.${signal}`);
      signals.get(signal)?.delete(handler);
    },
  };

  const options: StartServerRuntimeOptions = {
    grpcUrl: '127.0.0.1:50051',
    httpHost: '127.0.0.1',
    httpPort: 8080,
    publicOrigin: 'http://localhost:50051',
    nodeEnv: 'development',
    instanceName: 'patches-dev',
    federationEnabled: false,
    metricsEnabled: overrides.startMetrics !== undefined,
    metricsPort: 9090,
  };

  const emitSignal = (signal: 'SIGTERM' | 'SIGINT'): void => {
    const handlers = [...(signals.get(signal) ?? [])];
    signals.get(signal)?.clear();
    for (const handler of handlers) {
      handler();
    }
  };

  return {
    spies: {
      startAllMicroservices,
      listen,
      close,
      enableShutdownHooks,
      setStatus,
      setServing,
      edgeClose,
    },
    resources,
    options,
    events,
    logs,
    warnings,
    signals,
    emitSignal,
  };
}

describe('server ESM bootstrap ordering', () => {
  it('does not evaluate AppModule before bootstrap has a chance to load dotenv', async () => {
    delete process.env.AUTH_CODE_DELIVERY_KEYS;
    delete process.env.AUTH_CODE_DELIVERY_ACTIVE_KEY_ID;
    vi.resetModules();

    // AppModule validates these required values at module-evaluation time. Importing main
    // successfully with them absent proves AppModule is no longer a static ESM dependency;
    // bootstrap loads the repo-root .env before dynamically importing it.
    await expect(import('./main.js')).resolves.toHaveProperty('loadDotEnv');
  });
});

describe('bind host and loopback resolution', () => {
  it('binds the HTTP listener to the configured GRPC_HOST rather than wildcarding local dev', () => {
    expect(httpBindHost('127.0.0.1')).toBe('127.0.0.1');
    expect(httpBindHost('0.0.0.0')).toBe('0.0.0.0');
    expect(httpBindHost('::1')).toBe('::1');
  });

  it('resolves wildcard bind hosts to loopback for the internal Connect gRPC proxy', () => {
    expect(grpcLoopbackUrl('127.0.0.1', 50051)).toBe('127.0.0.1:50051');
    expect(grpcLoopbackUrl('0.0.0.0', 50051)).toBe('127.0.0.1:50051');
    expect(grpcLoopbackUrl('::', 50051)).toBe('[::1]:50051');
    expect(grpcLoopbackUrl('::1', 50051)).toBe('[::1]:50051');
  });
});

describe('formatBootstrapError', () => {
  it('unwraps blank Node dual-stack AggregateError causes and adds a dependency hint', () => {
    const ipv6Err = Object.assign(new Error('connect ECONNREFUSED ::1:5432'), {
      code: 'ECONNREFUSED',
      address: '::1',
      port: 5432,
    });
    const ipv4Err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
      address: '127.0.0.1',
      port: 5432,
    });
    const aggregate = Object.assign(new AggregateError([ipv6Err, ipv4Err], ''), {
      code: 'ECONNREFUSED',
    });

    const formatted = formatBootstrapError(aggregate);
    expect(formatted).toContain('connect ECONNREFUSED ::1:5432');
    expect(formatted).toContain('connect ECONNREFUSED 127.0.0.1:5432');
    expect(formatted).toContain('required service dependency is unreachable');
    expect(formatted).toContain('DATABASE_URL');
  });

  it('adds a port-collision hint for EADDRINUSE startup failures', () => {
    const err = Object.assign(
      new Error('listen EADDRINUSE: address already in use 127.0.0.1:8080'),
      {
        code: 'EADDRINUSE',
        address: '127.0.0.1',
        port: 8080,
      },
    );

    const formatted = formatBootstrapError(err);
    expect(formatted).toContain('EADDRINUSE');
    expect(formatted).toContain('already in use');
    expect(formatted).toContain('HTTP_PORT');
  });

  it('redacts embedded connection string passwords', () => {
    const err = new Error(
      'Unable to connect to postgres://patches:super-secret-pass@127.0.0.1:5432/patches',
    );

    const formatted = formatBootstrapError(err);
    expect(formatted).not.toContain('super-secret-pass');
    expect(formatted).toContain('postgres://patches:[REDACTED]@127.0.0.1:5432/patches');
  });

  it('handles circular cause chains without appending unrelated hints', () => {
    const err = new Error('invalid configuration');
    (err as { cause?: unknown }).cause = err;

    const formatted = formatBootstrapError(err);
    expect(formatted).toContain('invalid configuration');
    expect(formatted).not.toContain('Hint:');
  });
});

describe('startServerRuntime', () => {
  it('binds HTTP to options.httpHost, enables shutdown hooks after drain handlers, and flips SERVING only after all listeners bind', async () => {
    const stopMetrics = vi.fn(() => Promise.resolve());
    const harness = createRuntimeHarness({
      startMetrics: vi.fn(() => {
        harness.events.push('metrics.start');
        return Promise.resolve(stopMetrics);
      }),
    });

    await startServerRuntime(harness.resources, harness.options);

    expect(harness.spies.listen).toHaveBeenCalledWith(8080, '127.0.0.1');
    expect(harness.logs.some((line) => line.includes('127.0.0.1:8080'))).toBe(true);
    expect(harness.events).toEqual([
      'signal.register.SIGTERM',
      'signal.register.SIGINT',
      'app.enableShutdownHooks',
      'app.startAllMicroservices',
      'app.listen(8080,127.0.0.1)',
      'metrics.start',
      'health.SERVING',
      'readiness.true',
    ]);
  });

  it('tears down already-bound resources and unregisters signals when HTTP listen fails with EADDRINUSE', async () => {
    const bindError = Object.assign(
      new Error('listen EADDRINUSE: address already in use 127.0.0.1:8080'),
      { code: 'EADDRINUSE' },
    );
    const harness = createRuntimeHarness({
      app: {
        listen: vi.fn(() => Promise.reject(bindError)),
      },
    });

    await expect(startServerRuntime(harness.resources, harness.options)).rejects.toBe(bindError);

    expect(harness.events).not.toContain('health.SERVING');
    expect(harness.events).not.toContain('readiness.true');
    expect(harness.events).toContain('signal.remove.SIGTERM');
    expect(harness.events).toContain('signal.remove.SIGINT');
    expect(harness.events).toContain('health.NOT_SERVING');
    expect(harness.events).toContain('readiness.false');
    expect(harness.spies.edgeClose).toHaveBeenCalledTimes(1);
    expect(harness.spies.close).toHaveBeenCalledTimes(1);
    expect(harness.signals.get('SIGTERM')?.size).toBe(0);
    expect(harness.signals.get('SIGINT')?.size).toBe(0);
  });

  it('tears down gRPC, HTTP, and connectEdge when optional metrics server startup fails', async () => {
    const metricsError = Object.assign(new Error('listen EADDRINUSE :::9090'), {
      code: 'EADDRINUSE',
    });
    const harness = createRuntimeHarness({
      startMetrics: vi.fn(() => Promise.reject(metricsError)),
    });

    await expect(startServerRuntime(harness.resources, harness.options)).rejects.toBe(metricsError);

    expect(harness.events).not.toContain('health.SERVING');
    expect(harness.spies.edgeClose).toHaveBeenCalledTimes(1);
    expect(harness.spies.close).toHaveBeenCalledTimes(1);
    expect(harness.signals.get('SIGTERM')?.size).toBe(0);
  });

  it('closes metrics server, connectEdge, and embedded worker once on SIGTERM drain', async () => {
    const stopMetrics = vi.fn(() => {
      harness.events.push('metrics.stop');
      return Promise.resolve();
    });
    const stopWorker = vi.fn(() => {
      harness.events.push('worker.stop');
      return Promise.resolve();
    });
    const harness = createRuntimeHarness({
      startMetrics: vi.fn(() => Promise.resolve(stopMetrics)),
      startEmbeddedWorker: vi.fn(() => ({ stop: stopWorker })),
    });

    await startServerRuntime(harness.resources, harness.options);
    harness.emitSignal('SIGTERM');
    await Promise.resolve();

    expect(harness.spies.setStatus).toHaveBeenLastCalledWith('NOT_SERVING');
    expect(harness.spies.setServing).toHaveBeenLastCalledWith(false);
    expect(harness.spies.edgeClose).toHaveBeenCalledTimes(1);
    expect(stopMetrics).toHaveBeenCalledTimes(1);
    expect(stopWorker).toHaveBeenCalledTimes(1);
    expect(harness.signals.get('SIGINT')?.size).toBe(0);
  });

  it('still completes remaining cleanup and rethrows the original error if a rollback step throws', async () => {
    const startupError = new Error('listen EADDRINUSE');
    const failingClose = vi.fn(() => Promise.reject(new Error('close failed')));
    const harness = createRuntimeHarness({
      app: {
        listen: vi.fn(() => Promise.reject(startupError)),
        close: failingClose,
      },
    });
    harness.spies.edgeClose.mockImplementation(() => {
      throw new Error('edge close failed');
    });

    await expect(startServerRuntime(harness.resources, harness.options)).rejects.toBe(startupError);

    expect(failingClose).toHaveBeenCalledTimes(1);
    expect(harness.warnings.some((line) => line.includes('connect edge cleanup failed'))).toBe(
      true,
    );
    expect(harness.warnings.some((line) => line.includes('application cleanup failed'))).toBe(true);
  });
});
