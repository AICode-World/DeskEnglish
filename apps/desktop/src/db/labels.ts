/**
 * 词库 / 词典标签的唯一来源。
 *
 * 标签（book_tag 与词典 field）以英文 key 落库，界面展示的中文名只在
 * 这一张表里维护：设置页、浮窗词库列表、搜索结果的来源列都从这里取，
 * 避免同一本词库在不同页面显示成两个名字。
 */

/** 学习顺序由易到难；不在表里的标签（用户导入的自定义词库）排在最后 */
export const BOOK_ORDER: readonly string[] = [
  'primary',
  'middle_core',
  'middle_full',
  'high',
  'cet4_high',
  'cet4_mid',
  'cet4_full',
  'cet6',
  'postgraduate',
  'toefl',
  'ielts',
  'gre_abridged',
  'gre_full',
];

/** 考试词库与词典领域的可读名称 */
export const BOOK_LABELS: Readonly<Record<string, string>> = {
  // 考试词库
  primary: '小学英语',
  middle_core: '初中核心800词',
  middle_full: '中考英语词汇',
  high: '高中英语词汇',
  cet4_high: '四级高频700词',
  cet4_mid: '四级高频1000词',
  cet4_full: '四级完整词汇',
  cet6: '六级词汇',
  postgraduate: '考研词汇',
  toefl: '托福词汇',
  ielts: '雅思词汇',
  gre_abridged: 'GRE精简词汇',
  gre_full: 'GRE完整词汇',
  business: '商务英语',
  // 词典领域
  medical: '医学',
  clinical: '临床医学',
  tcm: '中医学',
  public_health: '公共卫生',
  health_admin: '医疗机构',
  legal: '法律',
  finance: '金融',
  computer: '计算机',
};

/** 自定义词表的标签前缀：落库形如 custom_我的词表 */
const CUSTOM_PREFIX = 'custom_';

/**
 * 标签 → 界面显示名。
 * 自定义词表去掉技术前缀，直接显示用户填的名称；未知标签原样显示。
 */
export function bookLabel(tag: string | null | undefined): string {
  if (!tag) return '其他';
  if (tag.startsWith(CUSTOM_PREFIX)) return tag.slice(CUSTOM_PREFIX.length) || tag;
  return BOOK_LABELS[tag] ?? tag;
}

/** 按学习难度排序：已知词库在前按 BOOK_ORDER，未知的按字典序排后面 */
export function sortBooks(tags: string[]): string[] {
  const rank = (tag: string): number => {
    const index = BOOK_ORDER.indexOf(tag);
    return index === -1 ? BOOK_ORDER.length : index;
  };
  return [...tags].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
