/** 同步接口的 zod 校验（请求体）；字段定义与 shared/sync 的 SyncRequest 保持一致 */
import { z } from 'zod';

export const syncRequestSchema = z.object({
  deviceId: z.string().min(1).max(100),
  lastSyncAt: z
    .number()
    .int()
    .nonnegative()
    .refine((value) => value <= Date.now() + 5 * 60_000, '同步游标不能来自未来')
    .default(0),
  events: z
    .array(
      z.object({
        eventId: z.string().min(1).max(200),
        wordId: z.string().min(1).max(300),
        grade: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
        reviewedAt: z
          .number()
          .int()
          .positive()
          .refine((value) => value <= Date.now() + 5 * 60_000, '复习时间不能来自未来'),
        deviceId: z.string().min(1).max(100),
      })
    )
    .max(500)
    .default([]),
  settingChanges: z
    .array(
      z.object({
        key: z.string().min(1).max(100),
        value: z.string().max(10_000),
        updatedAt: z
          .number()
          .int()
          .positive()
          .refine((value) => value <= Date.now() + 5 * 60_000, '设置时间不能来自未来'),
      })
    )
    .max(100)
    .optional(),
});
