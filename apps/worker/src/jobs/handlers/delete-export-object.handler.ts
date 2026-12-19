import { Inject, Injectable } from '@nestjs/common';
import { deleteExportObjectPayloadSchema, type JobType } from '@patches/database';
import { type StorageClient } from '@patches/media';

import { STORAGE_CLIENT } from '../../storage/storage.module.js';
import { type JobContext, type JobHandler } from '../job-handler.js';

/**
 * `DELETE_EXPORT_OBJECT`: deletes an export archive that `EXPORT_ACCOUNT` replaced. A storage
 * failure propagates so the outbox retries it with backoff; a dead-lettered row keeps the
 * `objectKey`, so the leftover object is still identifiable. Idempotent: deleting a missing
 * object is a no-op (`StorageClient.deleteObject`).
 */
@Injectable()
export class DeleteExportObjectHandler implements JobHandler {
  readonly type: JobType = 'DELETE_EXPORT_OBJECT';

  constructor(@Inject(STORAGE_CLIENT) private readonly storage: StorageClient) {}

  async handle(payload: unknown, _ctx: JobContext): Promise<void> {
    const { objectKey } = deleteExportObjectPayloadSchema.parse(payload);
    await this.storage.deleteObject(objectKey);
  }
}
