/**
 * AI 代理路由：POST /api/ai/explain
 * DeepSeek SSE 流式代理 + 每用户每日配额限流
 * 关键点：API Key 只在服务端，绝不进客户端
 */
import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth';
import { streamSSE } from 'hono/streaming';
import { zValidator } from '@hono/zod-validator';
import { client } from '../db/index';
import { aiExplainSchema } from '@desk-english/shared/contracts';
import { AI_SYSTEM_PROMPT, buildExplainPrompt } from '@desk-english/shared/ai-prompt';
import { config } from '../config';

export const aiRoutes = new Hono<{ Variables: AuthVariables }>();

// 上游地址、模型与配额阈值走启动期校验过的配置（见 config.ts），不在模块加载期各读各的 env
const DEEPSEEK_BASE = config.aiBaseUrl;
const DEEPSEEK_MODEL = config.aiModel;
const DAILY_CALL_LIMIT = config.aiDailyCallLimit;
const DAILY_TOKEN_LIMIT = config.aiDailyTokenLimit;

/** 今日日期 YYYY-MM-DD（本地时区） */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 原子消耗调用配额，消除“先查后写”的并发绕过窗口。 */
async function consumeQuota(userId: string): Promise<{ allowed: boolean; reason?: string }> {
  const rows = await client<{ call_count: number; token_count: number }[]>`
    INSERT INTO english_study_ai_usage (user_id, usage_date, call_count, token_count)
    VALUES (${userId}, ${today()}, 1, 0)
    ON CONFLICT (user_id, usage_date) DO UPDATE SET
      call_count = english_study_ai_usage.call_count + 1
    WHERE english_study_ai_usage.call_count < ${DAILY_CALL_LIMIT}
      AND english_study_ai_usage.token_count < ${DAILY_TOKEN_LIMIT}
    RETURNING call_count, token_count
  `;
  return rows.length > 0
    ? { allowed: true }
    : { allowed: false, reason: '今日 AI 配额已用完' };
}

async function addTokenUsage(userId: string, tokens: number): Promise<void> {
  if (tokens <= 0) return;
  await client`
    UPDATE english_study_ai_usage
    SET token_count = token_count + ${tokens}
    WHERE user_id = ${userId} AND usage_date = ${today()}
  `;
}

/** POST /explain —— SSE 流式返回 AI 释义 */
aiRoutes.post('/explain', zValidator('json', aiExplainSchema), async (c) => {
  const userId = c.get('userId');
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return c.json({ error: 'AI_NOT_CONFIGURED', message: '服务端未配置 AI' }, 503);

  const quota = await consumeQuota(userId);
  if (!quota.allowed) {
    return c.json({ error: 'QUOTA_EXCEEDED', message: quota.reason ?? '配额已用完' }, 429);
  }
  const { word, context } = c.req.valid('json');
  // 与客户端直连通道共用同一份提示词，换通道不改变回答风格
  const prompt = buildExplainPrompt(word, context);

  return streamSSE(c, async (stream) => {
    let tokenUsage = 0;
    try {
      const upstream = await fetch(`${DEEPSEEK_BASE}/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.timeout(60_000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: DEEPSEEK_MODEL,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            { role: 'system', content: AI_SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
        }),
      });

      if (!upstream.ok || !upstream.body) {
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ message: 'AI 服务不可用' }) });
        return;
      }

      // 逐行解析上游 SSE，转发 delta 给客户端
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') {
            await stream.writeSSE({ event: 'done', data: '{}' });
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: delta }) });
            if (Number.isFinite(parsed.usage?.total_tokens)) {
              tokenUsage = parsed.usage.total_tokens;
            }
          } catch {
            // 忽略非 JSON 心跳行
          }
        }
      }
      await stream.writeSSE({ event: 'done', data: '{}' });
    } catch (err) {
      console.error('[ai] 代理失败:', err);
      await stream.writeSSE({ event: 'error', data: JSON.stringify({ message: 'AI 请求失败' }) });
    } finally {
      await addTokenUsage(userId, tokenUsage).catch((err) => {
        console.error('[ai] 记录 token 用量失败:', err);
      });
    }
  });
});
