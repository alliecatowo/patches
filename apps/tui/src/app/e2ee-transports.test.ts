import { create } from '@bufbuild/protobuf';
import { GetE2eeCapabilityResponseSchema } from '@patches/proto/es';
import { describe, expect, it, vi } from 'vitest';

import { E2EE_CAPABILITY_STATE } from '../api/wire/enums.js';
import { createEnrollmentTransport, type E2eeApiSurface } from './e2ee-transports.js';

describe('createEnrollmentTransport.getCapability', () => {
  it('fetches and forwards the Bearer access token to api.getE2eeCapability', async () => {
    const getE2eeCapability = vi.fn(() =>
      Promise.resolve(
        create(GetE2eeCapabilityResponseSchema, {
          capability: {
            state: E2EE_CAPABILITY_STATE.ENABLED,
            supportedProtocolVersions: ['patches-e2ee-v1'],
          },
        }),
      ),
    );
    const accessToken = vi.fn(() => Promise.resolve('bearer-token-123'));
    const api = { getE2eeCapability } as unknown as E2eeApiSurface;

    const transport = createEnrollmentTransport({ api, accessToken });
    const capability = await transport.getCapability();

    expect(accessToken).toHaveBeenCalledTimes(1);
    expect(getE2eeCapability).toHaveBeenCalledWith({}, 'bearer-token-123');
    expect(capability).toEqual({
      state: E2EE_CAPABILITY_STATE.ENABLED,
      supportedProtocolVersions: ['patches-e2ee-v1'],
    });
  });

  it('returns undefined when capability payload is missing', async () => {
    const getE2eeCapability = vi.fn(() =>
      Promise.resolve(create(GetE2eeCapabilityResponseSchema, {})),
    );
    const api = { getE2eeCapability } as unknown as E2eeApiSurface;

    const transport = createEnrollmentTransport({
      api,
      accessToken: () => Promise.resolve('bearer-token-456'),
    });

    await expect(transport.getCapability()).resolves.toBeUndefined();
    expect(getE2eeCapability).toHaveBeenCalledWith({}, 'bearer-token-456');
  });
});
