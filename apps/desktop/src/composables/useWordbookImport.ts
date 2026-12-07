/**
 * 自定义词表导入的四步向导（选来源 → 预览 → 设置 → 完成）。
 *
 * 拆成组合式函数的原因：预览/提交的串行控制、文件字节读取、错误话术
 * 与主界面卡片渲染无关，混在 App.vue 里会把学习流程和导入流程搅在一起。
 * 导入成功后的「刷新词库列表」由调用方传入，本模块不直接碰主界面状态。
 */
import { computed, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';

export type ImportConflictStrategy = 'ignore' | 'update' | 'new_book';

/** 预览行：字段名与 Rust 侧 ImportRow 逐字一致（snake_case） */
export interface ImportRow {
  line_no: number;
  word: string;
  definition: string;
  phonetic: string | null;
  example: string | null;
  existing_books: string[];
  error: string | null;
}
export interface ImportError {
  line_no: number;
  reason: string;
}
export interface ImportPreview {
  encoding: string;
  delimiter: string;
  total: number;
  valid: number;
  errors: ImportError[];
  rows: ImportRow[];
}
export interface ImportResult {
  imported: number;
  updated: number;
  skipped: number;
  failed: ImportError[];
  book_tag: string;
}

/** 向导依赖：导入成功后刷新词库，失败/成功文案由调用方统一展示 */
export interface WordbookImportDeps {
  /** 拿错误对象里的可读文字（主界面已有一份 errorMessage，避免重复实现） */
  errorMessage: (err: unknown) => string;
  /** 导入落库成功后刷新可用词库与词数 */
  onImported: () => Promise<void>;
  /** 状态栏提示 */
  setStatus: (message: string, tone: 'info' | 'error' | 'success') => void;
}

const DEFAULT_BOOK_NAME = '我的词表';

export function useWordbookImport(deps: WordbookImportDeps) {
  const showWordbookImport = ref(false);
  const importStep = ref<1 | 2 | 3 | 4>(1);
  const importSource = ref<'file' | 'paste'>('file');
  const importFileName = ref('');
  const importFileBytes = ref<number[]>([]);
  const importPasteText = ref('');
  const importFileInput = ref<HTMLInputElement | null>(null);
  const importPreview = ref<ImportPreview | null>(null);
  const importBusy = ref(false);
  const importError = ref('');
  const importBookName = ref(DEFAULT_BOOK_NAME);
  const importStrategy = ref<ImportConflictStrategy>('ignore');
  const importSkipErrors = ref(true);
  const importResult = ref<ImportResult | null>(null);

  const importStrategies: ReadonlyArray<{
    value: ImportConflictStrategy;
    label: string;
    desc: string;
  }> = [
    { value: 'ignore', label: '忽略重复', desc: '单词已存在时直接跳过，不改原有内容，也不影响复习进度。' },
    { value: 'update', label: '更新现有（保留进度）', desc: '用表格里的释义覆盖旧内容，已学记录与熟练度保留。' },
    { value: 'new_book', label: '作为新词导入（换库）', desc: '写入下面填写的新词库，和现有词库分开记录。' },
  ];

  /** 有可预览的内容：文件需要「有字节 + 有文件名」，粘贴需要非空白 */
  const importHasSource = computed(() =>
    importSource.value === 'file'
      ? importFileBytes.value.length > 0 && importFileName.value.length > 0
      : importPasteText.value.trim().length > 0
  );

  function resetWordbookImport(): void {
    importStep.value = 1;
    importSource.value = 'file';
    importFileName.value = '';
    importFileBytes.value = [];
    importPasteText.value = '';
    importPreview.value = null;
    importResult.value = null;
    importError.value = '';
    importBusy.value = false;
    importBookName.value = DEFAULT_BOOK_NAME;
    importStrategy.value = 'ignore';
    importSkipErrors.value = true;
    if (importFileInput.value) importFileInput.value.value = '';
  }

  function openWordbookImport(): void {
    resetWordbookImport();
    showWordbookImport.value = true;
  }

  function closeWordbookImport(): void {
    if (importBusy.value) return;
    showWordbookImport.value = false;
  }

  /** 把底层报错翻译成用户能照着做的提示 */
  function friendlyImportError(err: unknown): string {
    const raw = deps.errorMessage(err);
    if (/command not found|no such command|not registered|未注册/i.test(raw)) {
      return '导入功能尚未就绪：后台命令未注册，请升级到最新版本后重试。';
    }
    if (/__TAURI|invoke/i.test(raw)) {
      return '当前环境不支持词表导入，请在桌面应用中操作。';
    }
    return `导入失败：${raw}`;
  }

  /** 用 FileReader 读取原始字节，交给 Rust 自动识别编码 */
  function readImportFile(file: File): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
        else reject(new Error('文件内容为空或格式不支持'));
      };
      reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
      reader.readAsArrayBuffer(file);
    });
  }

  async function onImportFileChange(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    importError.value = '';
    try {
      const bytes = await readImportFile(file);
      importFileBytes.value = Array.from(bytes);
      importFileName.value = file.name;
    } catch (err) {
      importFileBytes.value = [];
      importFileName.value = '';
      importError.value = `读取文件失败：${deps.errorMessage(err)}`;
    }
  }

  function pickImportFile(): void {
    importFileInput.value?.click();
  }

  /** 粘贴文本走 UTF-8 编码，文件名固定给后端一个可识别的默认值 */
  function currentImportContent(): { filename: string; content: number[] } {
    if (importSource.value === 'paste') {
      return {
        filename: 'pasted.txt',
        content: Array.from(new TextEncoder().encode(importPasteText.value)),
      };
    }
    return { filename: importFileName.value || 'wordbook.txt', content: importFileBytes.value };
  }

  async function doPreviewImport(): Promise<void> {
    if (importBusy.value || !importHasSource.value) return;
    importError.value = '';
    importBusy.value = true;
    try {
      const { filename, content } = currentImportContent();
      const preview = await invoke<ImportPreview>('preview_wordbook_import', { filename, content });
      if (!preview) throw new Error('预览结果为空');
      importPreview.value = preview;
      importStep.value = 2;
    } catch (err) {
      importPreview.value = null;
      importError.value = friendlyImportError(err);
    } finally {
      importBusy.value = false;
    }
  }

  function goImportPrev(): void {
    if (importBusy.value || importStep.value <= 1) return;
    importError.value = '';
    importStep.value = (importStep.value - 1) as 1 | 2;
  }

  function goImportSettings(): void {
    if (importBusy.value || !importPreview.value) return;
    importError.value = '';
    importStep.value = 3;
  }

  async function doCommitImport(): Promise<void> {
    if (importBusy.value || !importPreview.value) return;
    const bookName = importBookName.value.trim();
    if (!bookName) {
      importError.value = '请先填写词库名称。';
      return;
    }
    importError.value = '';
    importBusy.value = true;
    try {
      // Tauri 2 的 command 入参默认映射成 camelCase（与 save_tokens 的 accessToken 一致）；
      // 这里若写 snake_case 会运行时报 missing required key，导入必定失败。
      const result = await invoke<ImportResult>('commit_wordbook_import', {
        bookName,
        rows: importPreview.value.rows,
        conflictStrategy: importStrategy.value,
        skipErrors: importSkipErrors.value,
      });
      importResult.value = result;
      // 导入后刷新词库列表与词数，新词库立即可在设置页和浮窗里切换
      await deps.onImported();
      importStep.value = 4;
      deps.setStatus(
        `已导入 ${result.imported} 条、更新 ${result.updated} 条、跳过 ${result.skipped} 条`,
        'success'
      );
    } catch (err) {
      importError.value = friendlyImportError(err);
    } finally {
      importBusy.value = false;
    }
  }

  /** 下载 CSV 模板：带 BOM，Excel 打开不乱码 */
  function downloadImportTemplate(): void {
    const csv =
      '\uFEFFword,definition,phonetic,example\n' +
      'apple,苹果,/ˈæpl/,I eat an apple every day.\n' +
      'beautiful,美丽的,/ˈbjuːtɪfl/,She has a beautiful smile.\n';
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = '词表导入模板.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return {
    showWordbookImport,
    importStep,
    importSource,
    importFileName,
    importFileBytes,
    importPasteText,
    importFileInput,
    importPreview,
    importBusy,
    importError,
    importBookName,
    importStrategy,
    importSkipErrors,
    importResult,
    importStrategies,
    importHasSource,
    resetWordbookImport,
    openWordbookImport,
    closeWordbookImport,
    onImportFileChange,
    pickImportFile,
    doPreviewImport,
    goImportPrev,
    goImportSettings,
    doCommitImport,
    downloadImportTemplate,
  };
}
