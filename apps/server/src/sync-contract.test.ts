import { describe, expect, it } from 'vitest';
import { syncRequestSchema } from './sync-contract';

const base = {
  deviceId: 'device-1',
  lastSyncAt: 0,
  events: [],
};

describe('同步请求校验', () => {
  it('接受当前时间附近的正常请求', () => {
    expect(() =>
      syncRequestSchema.parse({
        ...base,
        events: [
          {
            eventId: 'device-1-1',
            wordId: 'cet4_full-apple',
            grade: 3,
            reviewedAt: Date.now(),
            deviceId: 'device-1',
          },
        ],
      })
    ).not.toThrow();
  });

  it('拒绝明显来自未来的复习时间', () => {
    expect(() =>
      syncRequestSchema.parse({
        ...base,
        events: [
          {
            eventId: 'device-1-1',
            wordId: 'cet4_full-apple',
            grade: 3,
            reviewedAt: Date.now() + 60 * 60_000,
            deviceId: 'device-1',
          },
        ],
      })
    ).toThrow(/未来/);
  });

  it('限制单次事件数量，防止超大请求', () => {
    const events = Array.from({ length: 501 }, (_, index) => ({
      eventId: `device-1-${index}`,
      wordId: `word-${index}`,
      grade: 3,
      reviewedAt: Date.now(),
      deviceId: 'device-1',
    }));
    expect(() => syncRequestSchema.parse({ ...base, events })).toThrow();
  });
});
