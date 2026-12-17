import { create, type DescMessage } from '@bufbuild/protobuf';
import type { Transport, UnaryResponse } from '@connectrpc/connect';
import { GetE2eeCapabilityResponseSchema } from '@patches/proto/es';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setAmbientAccessToken } from './ambient-token.js';
import { E2EE_CAPABILITY_STATE } from './wire/enums.js';

const capturedAuthHeaders: Array<string | null> = [];

function readAuthorizationHeader(header: unknown): string | null {
  if (header instanceof Headers) return header.get('authorization');
  if (Array.isArray(header)) {
    const match = header.find(
      (entry): entry is [string, string] =>
        Array.isArray(entry) &&
        typeof entry[0] === 'string' &&
        entry[0].toLowerCase() === 'authorization' &&
        typeof entry[1] === 'string',
    );
    return match?.[1] ?? null;
  }
  if (typeof header === 'object' && header !== null) {
    for (const [key, value] of Object.entries(header as Record<string, unknown>)) {
      if (key.toLowerCase() === 'authorization' && typeof value === 'string') return value;
    }
  }
  return null;
}

vi.mock('./transport.js', () => ({
  createGrpcTransport: (): Transport => ({
    unary: <I extends DescMessage, O extends DescMessage>(
      method: Parameters<Transport['unary']>[0],
      _signal: Parameters<Transport['unary']>[1],
      _timeoutMs: Parameters<Transport['unary']>[2],
      header: unknown,
    ): Promise<UnaryResponse<I, O>> => {
      capturedAuthHeaders.push(readAuthorizationHeader(header));
      return Promise.resolve({
        stream: false as const,
        service: method.parent,
        method,
        header: new Headers(),
        trailer: new Headers(),
        message: create(GetE2eeCapabilityResponseSchema, {
          capability: {
            state: E2EE_CAPABILITY_STATE.ENABLED,
            supportedProtocolVersions: ['patches-e2ee-v1'],
          },
        }),
      } as unknown as UnaryResponse<I, O>);
    },
    stream: vi.fn(),
  }),
}));

const { PatchesApi } = await import('./client.js');

describe('PatchesApi.getE2eeCapability auth header forwarding', () => {
  afterEach(() => {
    capturedAuthHeaders.length = 0;
    setAmbientAccessToken(undefined);
  });

  it('forwards an explicit Bearer token when supplied as the second argument', async () => {
    const api = new PatchesApi({ target: '127.0.0.1:50051', insecure: true });
    const response = await api.getE2eeCapability({}, 'explicit-token');

    expect(response.capability?.state).toBe(E2EE_CAPABILITY_STATE.ENABLED);
    expect(capturedAuthHeaders[0]).toBe('Bearer explicit-token');
  });

  it('falls back to the ambient access token when called with one argument', async () => {
    setAmbientAccessToken('ambient-token');
    const api = new PatchesApi({ target: '127.0.0.1:50051', insecure: true });
    await api.getE2eeCapability({});

    expect(capturedAuthHeaders[0]).toBe('Bearer ambient-token');
  });

  it('omits authorization header when signed out and no token is supplied', async () => {
    const api = new PatchesApi({ target: '127.0.0.1:50051', insecure: true });
    await api.getE2eeCapability({});

    expect(capturedAuthHeaders[0]).toBeNull();
  });
});
