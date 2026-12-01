/**
 * 同步协议类型定义
 * 核心原则：复习记录是累加型数据，用追加式事件日志（只增不改）+ 服务端 FSRS 聚合，
 * 客户端只读聚合结果，避免 LWW 覆盖导致多设备数据丢失。
 */

/** 上行：客户端提交的一条复习事件 */
export interface SyncEventInput {
  /** 事件全局唯一标识，格式 <device_id>-<local_seq> */
  eventId: string;
  /** 词库内部标识 */
  wordId: string;
  /** FSRS 评分：1=重来 2=困难 3=良好 4=简单 */
  grade: 1 | 2 | 3 | 4;
  /** 复习发生时间，Unix 毫秒 */
  reviewedAt: number;
  /** 产生事件的设备标识 */
  deviceId: string;
}

/** 上行：同步请求体 */
export interface SyncRequest {
  /** 本设备标识 */
  deviceId: string;
  /** 上次同步成功时服务端时间，Unix 毫秒；首次同步传 0 */
  lastSyncAt: number;
  /** 待上传的事件列表（本地 synced=0 的记录） */
  events: SyncEventInput[];
  /** 待上传的设置变更（可选，LWW） */
  settingChanges?: Array<{
    key: string;
    value: string;
    updatedAt: number;
  }>;
}

/** 下行：服务端下发的一个词状态变更 */
export interface StateChange {
  userId: string;
  wordId: string;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  nextReview: number;
  updatedAt: number;
}

/** 下行：设置变更 */
export interface SettingChange {
  key: string;
  value: string;
  updatedAt: number;
}

/** 下行：同步响应体 */
export interface SyncResponse {
  /** 服务端当前时间，客户端用它更新 lastSyncAt 游标 */
  serverTime: number;
  /** 本次重算后发生变化的词状态（全量覆盖本地对应记录） */
  stateChanges: StateChange[];
  /** 发生变化的设置（客户端按 updatedAt 做 LWW 合并） */
  settings: SettingChange[];
  /** 本次实际接收的事件数（幂等去重后） */
  acceptedEvents: number;
}

/** 生成本地事件的 event_id（客户端调用） */
export function makeEventId(deviceId: string, localSeq: number): string {
  return `${deviceId}-${localSeq}`;
}

/** 空同步请求（首次同步/仅下拉） */
export function emptySyncRequest(deviceId: string, lastSyncAt = 0): SyncRequest {
  return { deviceId, lastSyncAt, events: [], settingChanges: [] };
}
