/** 同步接口的 zod 校验（请求体）；字段定义与 shared/sync 的 SyncRequest 保持一致 */
import { z } from 'zod';

export const syncRequestSchema = z.object({
  deviceId: z.string().min(1),
  lastSyncAt: z.number().int().nonnegative().default(0),
  events: z
    .array(
      z.object({
        eventId: z.string().min(1),
        wordId: z.string().min(1),
        grade: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
        reviewedAt: z.number().int(),
        deviceId: z.string().min(1),
      })
    )
    .default([]),
  settingChanges: z
    .array(
      z.object({
        key: z.string().min(1),
        value: z.string(),
        updatedAt: z.number().int(),
      })
    )
    .optional(),
});
