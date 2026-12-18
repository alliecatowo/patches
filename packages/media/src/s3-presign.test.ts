import { describe, expect, it } from 'vitest';

import { S3StorageClient } from './s3-storage-client.js';

// Exercise the real signing middleware without sending a request to storage.
describe('direct upload signing', () => {
  it('binds type and length without asserting a checksum for a body the signer never sees', async () => {
    const storage = new S3StorageClient({
      endpoint: 'http://127.0.0.1:9000',
      region: 'us-east-1',
      bucket: 'patches-media',
      accessKeyId: 'test',
      secretAccessKey: 'synthetic',
    });

    const { url } = await storage.presignPut('media/example/original', {
      contentType: 'image/png',
      contentLength: 4096,
      expiresInSeconds: 60,
    });

    const query = new URL(url).searchParams;
    expect(query.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
      expect.arrayContaining(['content-length', 'content-type', 'host']),
    );
    expect(query.get('X-Amz-Expires')).toBe('60');
    expect([...query.keys()].filter((key) => /^x-amz-(sdk-)?checksum-/i.test(key))).toEqual([]);
  });
});
