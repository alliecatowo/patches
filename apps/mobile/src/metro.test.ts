import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

type Context = {
  originModulePath: string;
  resolveRequest: (context: Context, name: string, platform: string) => string;
};

const root = fileURLToPath(new URL('../', import.meta.url));
const config = createRequire(import.meta.url)('../metro.config.js') as {
  resolver: { resolveRequest: Context['resolveRequest'] };
};

class FailedToResolvePathError extends Error {
  constructor(readonly candidates: { file: { filePathPrefix: string } }) {
    super('Missing source');
  }
}

describe('Metro source resolution', () => {
  it.each([
    ['index.ts', './src/polyfills.js', 'fallback'],
    ['src/test.ts', './App.js', 'real JS'],
    ['src/test.ts', '../outside.js', 'outside source'],
    ['node_modules/x/test.js', '../../src/App.js', 'dependency'],
    ['src/test.ts', './App.js', 'both missing'],
    ['src/test.ts', './App.js', 'unrelated error'],
  ] as const)('%s importing %s (%s)', (origin, name, mode) => {
    const originModulePath = path.resolve(root, origin);
    const filePathPrefix = path.resolve(path.dirname(originModulePath), name);
    const error =
      mode === 'unrelated error'
        ? new Error('cannot access file')
        : new FailedToResolvePathError({ file: { filePathPrefix } });
    const resolveRequest = vi.fn((_context: Context, id: string, platform: string) => {
      expect(platform).toBe('ios');
      if (mode === 'real JS') return id;
      if (id === name) throw error;
      if (mode === 'both missing') throw new Error('secondary failure');
      return id;
    });
    const run = () =>
      config.resolver.resolveRequest({ originModulePath, resolveRequest }, name, 'ios');
    if (mode === 'fallback') expect(run()).toBe('./src/polyfills');
    else if (mode === 'real JS') expect(run()).toBe(name);
    else expect(run).toThrow(error);
    expect(resolveRequest).toHaveBeenCalledTimes(
      mode === 'fallback' || mode === 'both missing' ? 2 : 1,
    );
  });
});
