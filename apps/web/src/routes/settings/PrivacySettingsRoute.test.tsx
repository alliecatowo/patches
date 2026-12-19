import type { PatchesApi } from '@patches/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../api/client.js', () => ({
  api: {
    node: {
      getNodePolicy: vi.fn().mockResolvedValue({
        policy: { privacyNoticeSummary: '', privacyNoticeUrl: '', privacyNoticeVersion: 1 },
      }),
    },
    privacy: {
      getPrivacyPrefs: vi.fn().mockResolvedValue({}),
      getExportStatus: vi.fn().mockResolvedValue({}),
    },
  } as unknown as PatchesApi,
}));

const { PrivacySettingsRoute } = await import('./PrivacySettingsRoute.js');

describe('PrivacySettingsRoute DM disclosure (#178)', () => {
  it('promises encryption only where the node offers DMs, and states the metadata limit', async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <PrivacySettingsRoute />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const statement = await screen.findByText(/Where this node offers direct messages/);
    expect(statement).toHaveTextContent(
      'Where this node offers direct messages, they are end-to-end encrypted: this node cannot read them, but it can see who you message and when. There is no unencrypted fallback.',
    );
  });
});
