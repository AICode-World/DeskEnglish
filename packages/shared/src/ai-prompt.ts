/**
 * AI 释义的提示词与身份设定。
 *
 * 服务端代理（/api/ai/explain）与客户端直连（ai-direct.ts）走同一份文案，
 * 否则同一台机器换个通道回答风格就会变。放 shared 是因为两边都要用；
 * 提示词是面向模型的说明文字，不包含任何密钥。
 */

/** 模型扮演的角色：两条通道的系统提示一致 */
export const AI_SYSTEM_PROMPT = '你是一位专业的英语词汇老师。';

/**
 * 拼出一次释义请求的用户提示。
 * @param word 要解释的单词
 * @param context 可选语境（用户从例句/文章里取的词），有则要求结合语境给例句
 */
export function buildExplainPrompt(word: string, context?: string): string {
  return context
    ? `请解释英语单词 "${word}" 的含义、常见用法，并结合语境"${context}"给出 1 个例句。用中文回答，简洁明了。`
    : `请解释英语单词 "${word}" 的含义、常见用法，并给出 1 个例句。用中文回答，简洁明了。`;
}
