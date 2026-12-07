import { computed, ref } from 'vue';
import { checkForUpdate, downloadAndInstall, type UpdateStatus } from '../updater';

/**
 * 版本更新的状态机。
 *
 * 升级流程有三个不可互换的阶段（检查 → 下载安装 → 重启），
 * 因此用一个带 kind 的状态联合表达，而不是几个并列布尔值——
 * 布尔值会出现「既在下载又已就绪」这类互斥状态同时为真的情况。
 *
 * 这里只负责状态流转与文案，界面如何呈现交给调用方。
 */
export function useUpdater() {
  const updateStatus = ref<UpdateStatus>({ kind: 'idle' });

  /** 把状态机翻译成一句用户能直接看懂的话 */
  const updateMessage = computed(() => {
    const s = updateStatus.value;
    switch (s.kind) {
      case 'uptodate':
        return `已是最新版本（${s.version}）`;
      case 'available':
        // notes.md 首行固定为一句纯文本分类摘要；只取首行，
        // 避免把 Markdown 标题/分组标记截进这句短提示。
        return `发现新版本 ${s.version}${s.notes ? '：' + s.notes.split('\n')[0].slice(0, 120) : ''}`;
      case 'ready':
        return `更新 ${s.version} 已安装，正在重启…`;
      case 'error':
        return s.message;
      case 'unavailable':
        return s.message;
      default:
        return '';
    }
  });

  /** 状态对应的提示色调：出错要红，完成要绿，其余中性 */
  const updateMessageType = computed(() => {
    const k = updateStatus.value.kind;
    if (k === 'error') return 'error';
    if (k === 'uptodate' || k === 'ready') return 'ok';
    return 'info';
  });

  async function checkUpdate(): Promise<void> {
    await checkForUpdate((s) => {
      updateStatus.value = s;
    });
  }

  async function installUpdate(): Promise<void> {
    await downloadAndInstall((s) => {
      updateStatus.value = s;
    });
  }

  return { updateStatus, updateMessage, updateMessageType, checkUpdate, installUpdate };
}
