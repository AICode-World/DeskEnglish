import { describe, expect, it } from 'vitest';
import { planStateUpdates, type StoredEvent } from './sync-apply';

/** 固定的复习时间，避免用例依赖当前时钟 */
const T0 = Date.UTC(2026, 0, 1, 9, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function event(wordId: string, grade: number, offsetDays: number): StoredEvent {
  return { wordId, grade, reviewedAt: T0 + offsetDays * DAY };
}

describe('同步状态重算', () => {
  it('每个受影响的词只产出一条状态', () => {
    const updates = planStateUpdates(
      ['w1', 'w1', 'w2'],
      [event('w1', 3, 0), event('w2', 3, 0)],
      []
    );
    expect(updates.map((u) => u.wordId).sort()).toEqual(['w1', 'w2']);
  });

  it('事件按时间重放，输入顺序不影响结果', () => {
    const events = [event('w1', 3, 0), event('w1', 1, 1), event('w1', 3, 2)];
    const forward = planStateUpdates(['w1'], events, []);
    const reversed = planStateUpdates(['w1'], [...events].reverse(), []);

    expect(reversed[0].stability).toBeCloseTo(forward[0].stability, 6);
    expect(reversed[0].difficulty).toBeCloseTo(forward[0].difficulty, 6);
    expect(reversed[0].nextReview).toBe(forward[0].nextReview);
    expect(reversed[0].reps).toBe(forward[0].reps);
  });

  it('评分条数决定复习次数，并给出未来的下次复习时间', () => {
    const updates = planStateUpdates(['w1'], [event('w1', 3, 0), event('w1', 3, 1)], []);
    expect(updates[0].reps).toBe(2);
    expect(updates[0].nextReview).toBeGreaterThan(T0 + DAY);
  });

  it('已有状态作为起点，复习次数在其上累加', () => {
    const current = [{ wordId: 'w1', stability: 5, difficulty: 5, reps: 3, lapses: 0 }];
    const updates = planStateUpdates(['w1'], [event('w1', 3, 0)], current);
    expect(updates[0].reps).toBe(4);
  });

  it('进入复习期后评「忘记」时才记一次遗忘', () => {
    // 前三条让词从学习期进入复习期，第四条才是关键评分
    const learned = [event('w1', 3, 0), event('w1', 3, 1), event('w1', 3, 10)];
    const goodRun = planStateUpdates(['w1'], [...learned, event('w1', 3, 20)], []);
    const lapseRun = planStateUpdates(['w1'], [...learned, event('w1', 1, 20)], []);

    // 学习期的 Again 只是重置学习步骤，不增加遗忘次数
    const learningAgain = planStateUpdates(['w1'], [event('w1', 1, 0)], []);
    expect(learningAgain[0].lapses).toBe(0);

    expect(lapseRun[0].lapses).toBeGreaterThan(goodRun[0].lapses);
  });

  it('库里存在但本次没上报的词不参与重算', () => {
    const updates = planStateUpdates(
      ['w1'],
      [event('w1', 3, 0), event('w2', 3, 0)],
      [{ wordId: 'w2', stability: 1, difficulty: 5, reps: 1, lapses: 0 }]
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].wordId).toBe('w1');
  });

  it('没有事件时不产生写回', () => {
    expect(planStateUpdates(['w1'], [], [])).toHaveLength(0);
    expect(planStateUpdates([], [], [])).toHaveLength(0);
  });
});
