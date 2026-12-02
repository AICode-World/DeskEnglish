/**
 * AI 释义通道判定。
 *
 * 释义有两条来源，选哪条只取决于两个事实：用户是否填了自己的密钥、是否已登录。
 * 判定逻辑独立于此，是为了让它能被单独验证——分流错了会表现为
 * 「明明没登录却提示额度不足」或「填了密钥还要登录」这类说不清的故障。
 */
export type AiChannel =
  /** 自带密钥：客户端直连厂商，不经过本项目服务端 */
  | 'direct'
  /** 已登录但没填密钥：走服务端额度 */
  | 'server'
  /** 既没密钥也没登录：需要引导用户去登录或填密钥 */
  | 'require-auth';

/**
 * @param hasOwnKey 本机是否已保存厂商密钥
 * @param isLoggedIn 是否处于登录状态
 */
export function pickAiChannel(hasOwnKey: boolean, isLoggedIn: boolean): AiChannel {
  if (hasOwnKey) return 'direct';
  return isLoggedIn ? 'server' : 'require-auth';
}
