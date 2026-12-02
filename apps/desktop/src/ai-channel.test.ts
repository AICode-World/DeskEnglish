import { describe, expect, it } from 'vitest';
import { pickAiChannel } from './ai-channel';

describe('AI 释义通道判定', () => {
  it('填了自己的密钥就走直连，未登录也不影响', () => {
    expect(pickAiChannel(true, false)).toBe('direct');
    expect(pickAiChannel(true, true)).toBe('direct');
  });

  it('没填密钥但已登录，走服务端额度', () => {
    expect(pickAiChannel(false, true)).toBe('server');
  });

  it('既没密钥也没登录时要求先登录', () => {
    expect(pickAiChannel(false, false)).toBe('require-auth');
  });
});
