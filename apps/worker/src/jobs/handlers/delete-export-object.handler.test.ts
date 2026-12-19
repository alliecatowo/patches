import type { StorageClient } from '@patches/media';
import { describe, expect, it, vi } from 'vitest';

import { DeleteExportObjectHandler } from './delete-export-object.handler.js';

const objectKey =
  'exports/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.tar.gz';
const context = { jobId: '1', attempt: 1 };

function handlerWith(deleteObject: StorageClient['deleteObject']): DeleteExportObjectHandler {
  return new DeleteExportObjectHandler({ deleteObject } as StorageClient);
}

describe('DeleteExportObjectHandler', () => {
  it('deletes the replaced archive', async () => {
    const deleteObject = vi.fn().mockResolvedValue(undefined);

    await handlerWith(deleteObject).handle({ objectKey }, context);

    expect(deleteObject).toHaveBeenCalledWith(objectKey);
  });

  it('propagates a storage failure so the outbox retries the job', async () => {
    const deleteObject = vi.fn().mockRejectedValue(new Error('storage unavailable'));

    await expect(handlerWith(deleteObject).handle({ objectKey }, context)).rejects.toThrow(
      'storage unavailable',
    );
  });

  it('refuses a key outside the export prefix', async () => {
    const deleteObject = vi.fn();

    await expect(
      handlerWith(deleteObject).handle({ objectKey: 'media/abc/original' }, context),
    ).rejects.toThrow();

    expect(deleteObject).not.toHaveBeenCalled();
  });
});
