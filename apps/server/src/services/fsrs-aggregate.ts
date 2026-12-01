/**
 * FSRS 聚合服务：把新增的复习事件按时间顺序重算为当前词状态
 * 核心原则：服务端是 user_word_state 的唯一权威源，客户端只读下发的聚合结果
 */
import { FSRS, Rating, type Card, type Grade, createEmptyCard } from 'ts-fsrs';

/** ts-fsrs 实例（默认参数，后续可接入 optimizer 的 open weights） */
const fsrs = new FSRS({});

/** 客户端评分 1-4 → FSRS Grade（1=Again 2=Hard 3=Good 4=Easy） */
function toGrade(grade: number): Grade {
  switch (grade) {
    case 1: return Rating.Again as Grade;
    case 2: return Rating.Hard as Grade;
    case 3: return Rating.Good as Grade;
    case 4: return Rating.Easy as Grade;
    default: return Rating.Good as Grade;
  }
}

/** 把服务端存储的状态行转成 FSRS Card；无历史时创建空卡 */
function rowToCard(state: {
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
} | undefined): Card {
  const base = createEmptyCard();
  if (!state) return base;
  return {
    ...base,
    stability: state.stability,
    difficulty: state.difficulty,
    reps: state.reps,
    lapses: state.lapses,
  } as Card;
}

/** 聚合结果（写回 user_word_state 的形状） */
export interface AggregatedState {
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  nextReview: number;
  updatedAt: number;
}

/**
 * 按事件顺序重算一个词的 FSRS 状态
 * @param current 当前状态（DB 中的 user_word_state，可能为空）
 * @param events 按 reviewedAt 升序排列的复习事件
 * @returns 聚合后的最新状态
 */
export function aggregate(
  current: { stability: number; difficulty: number; reps: number; lapses: number } | undefined,
  events: Array<{ grade: number; reviewedAt: number }>
): AggregatedState {
  let card = rowToCard(current);

  for (const event of events) {
    const schedulingCards = fsrs.repeat(card, new Date(event.reviewedAt));
    const chosen = schedulingCards[toGrade(event.grade)];
    if (chosen) card = chosen.card;
  }

  return {
    stability: card.stability,
    difficulty: card.difficulty,
    reps: card.reps,
    lapses: card.lapses,
    nextReview: card.due.getTime(),
    updatedAt: Date.now(),
  };
}
