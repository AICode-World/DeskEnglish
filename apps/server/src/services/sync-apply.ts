/**
 * 同步计算：把本次上报的事件与库中历史合并，重算出每个词的当前状态。
 *
 * 抽成纯函数是为了让合并规则可以被直接验证——它决定下次复习时间，
 * 一旦算错，用户会在错误的时间被安排复习，而这类偏差很难在界面上察觉。
 */
import { aggregate, type AggregatedState } from './fsrs-aggregate';

/** 参与聚合的状态字段：与 FSRS 卡片一致 */
export interface StateFields {
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
}

/** 库中的历史事件 */
export interface StoredEvent {
  wordId: string;
  grade: number;
  reviewedAt: number;
}

/** 待写回的状态行 */
export type StateUpdate = { wordId: string } & AggregatedState;

/**
 * 计算需要写回的状态。
 * @param affectedWordIds 本次有新事件的词（可重复，内部去重）
 * @param history 这些词的全部历史事件（含本次上报），顺序不限，内部按时间排序
 * @param currentStates 这些词在库中的现有状态
 * @returns 每个受影响的词一条聚合结果
 */
export function planStateUpdates(
  affectedWordIds: string[],
  history: StoredEvent[],
  currentStates: Array<{ wordId: string } & StateFields>
): StateUpdate[] {
  const byWord = new Map<string, StoredEvent[]>();
  for (const event of history) {
    const list = byWord.get(event.wordId);
    if (list) {
      list.push(event);
    } else {
      byWord.set(event.wordId, [event]);
    }
  }

  const stateByWord = new Map(currentStates.map((s) => [s.wordId, s]));
  const updates: StateUpdate[] = [];

  for (const wordId of new Set(affectedWordIds)) {
    // 按时间升序重放：聚合结果依赖评分顺序，乱序会得到不同的间隔
    const events = (byWord.get(wordId) ?? []).sort((a, b) => a.reviewedAt - b.reviewedAt);
    // 没有事件就没有可重放的历史：此时写回空卡会把已有进度抹掉，直接跳过
    if (events.length === 0) continue;
    const current = stateByWord.get(wordId);
    const result = aggregate(current, events);
    updates.push({ wordId, ...result });
  }

  return updates;
}
