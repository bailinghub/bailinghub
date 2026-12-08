import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { ChatEntry, Job } from '../core/contracts/types';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';
import { authenticateExternalChatTicket } from '../modules/usage/external-account-access';
import { UsageError, usageAssert } from '../modules/usage/errors';
import { getUsageIdentity, type UsageSessionContext } from '../modules/usage/identity';

export interface BilledVisitor { uid: string; actor: UsageSessionContext; service_id: string }

export async function authenticateChatBilling(config: ConfigStoreContract, entry: ChatEntry, ticket: string): Promise<BilledVisitor> {
  const policy = entry.billing;
  usageAssert(policy && entry.ticket_client && config.usage, 'CHAT_BILLING_UNAVAILABLE', '入口的套餐计费配置尚未就绪。', 503);
  const version = policy.mode === 'account_plan' ? 'v3' : 'v2';
  const match = ticket.length <= 4096 && /^(v[23])\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(ticket);
  usageAssert(match && match[1] === version, 'CHAT_BILLING_TICKET_REQUIRED', '请从当前业务账户获取小助手票据。', 401);
  const client = await config.clients.get(entry.ticket_client);
  usageAssert(client?.enabled && client.token, 'CHAT_BILLING_UNAVAILABLE', '入口的票据签发方不可用。', 503);
  const mac = createHmac('sha256', client.token).update(version + '.' + match[2]).digest();
  const invalid = () => new UsageError('CHAT_BILLING_TICKET_INVALID', '小助手票据无效或已过期，请刷新。', 401);
  if (!timingSafeEqual(mac, Buffer.from(match[3]!, 'hex'))) throw invalid();
  let payload;
  try { payload = JSON.parse(Buffer.from(match[2]!, 'base64url').toString('utf8')); }
  catch { throw invalid(); }
  const now = Math.floor(Date.now() / 1000);
  if (!payload || typeof payload.uid !== 'string' || !payload.uid.trim() || Buffer.byteLength(payload.uid) > 64
    || payload.entry_key !== entry.entry_key || !Number.isSafeInteger(payload.exp) || payload.exp <= now || payload.exp > now + (version === 'v3' ? 300 : 900)) throw invalid();
  const claims = payload.billing;
  const badScope = () => new UsageError('CHAT_BILLING_SCOPE_MISMATCH', '当前票据与此入口、访客或扣费账户不匹配。', 403);
  if (policy.mode === 'account_plan') {
    if (!claims || claims.issuer_id !== policy.issuer_id || typeof claims.ticket_id !== 'string'
      || typeof claims.account_id !== 'string' || (policy.account_id !== undefined && claims.account_id !== policy.account_id)) throw badScope();
    const actor = await authenticateExternalChatTicket(config.usage, claims.ticket_id, policy.issuer_id,
      claims.account_id, payload.uid, policy.service_id);
    return { uid: payload.uid, actor, service_id: policy.service_id };
  }
  if (!claims || claims.issuer_id !== policy.issuer_id || typeof claims.user_id !== 'string' || typeof claims.session_id !== 'string'
    || claims.user_id.length > 128 || claims.session_id.length > 128) throw badScope();
  const aliases = policy.organization_bindings ?? [];
  let accountId: string;
  if (aliases.length) {
    const binding = aliases.find(item => item.organization_id === claims.organization_id);
    if (!binding || policy.account_kind !== 'organization' || claims.account_id !== undefined) throw badScope();
    accountId = binding.account_id;
  } else {
    if (typeof claims.account_id !== 'string' || !claims.account_id || claims.account_id.length > 128 || claims.organization_id !== undefined) throw badScope();
    accountId = claims.account_id;
  }
  if (policy.account_id && accountId !== policy.account_id) throw badScope();
  const actor = await getUsageIdentity(config.usage).authenticateChatSession(claims.session_id, policy.issuer_id, claims.user_id, accountId, policy.account_kind);
  return { uid: payload.uid, actor, service_id: policy.service_id };
}

export function chatBillingScope(entryKey: string, visitor: BilledVisitor, thread: string) {
  return 'chat:billing:' + digest([entryKey, visitor.uid, visitor.actor.issuerId, visitor.actor.userId, visitor.actor.accountId, thread]);
}
export function billedJobBelongsTo(job: Job, visitor: BilledVisitor): boolean {
  const saved = (job.metadata?.chat_billing as {actor?:UsageSessionContext} | undefined)?.actor;
  return job.dispatch?.chat_billing_bound === true && !!saved && job.metadata.visitor_uid === visitor.uid && saved.issuerId === visitor.actor.issuerId
    && saved.userId === visitor.actor.userId && saved.accountId === visitor.actor.accountId;
}
export function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

const messages: Record<string, string> = {
  ALLOWANCE_INSUFFICIENT: '当前账户的套餐额度已用完。', QUOTA_WINDOW_EXHAUSTED: '本周期的套餐额度已用完。',
  SUBSCRIPTION_EXPIRED: '当前账户的套餐已到期。', SERVICE_NOT_ENTITLED: '当前账户的套餐未授权此模型。',
  USAGE_ACCOUNT_FORBIDDEN: '当前使用人没有该账户的使用权限。', USAGE_ACCOUNT_SUSPENDED: '当前账户、成员或来源已停用。',
  USAGE_IDENTITY_EXPIRED: '使用会话已过期或撤销，请重新取得票据。', USAGE_SERVICE_UNAVAILABLE: '套餐模型暂不可用。',
  USAGE_PENDING: '原模型请求待核对，请保留原请求。', USAGE_UNSUPPORTED_INPUT: '套餐聊天暂不支持此类输入。',
  USAGE_SERVICE_PAUSED: '模型服务暂时停用。', USAGE_IDEMPOTENCY_CONFLICT: '原请求编号已用于其他内容。',
};
export function chatBillingJobError(code?: string) {
  return code && Object.hasOwn(messages, code) ? { code, reply: messages[code] } : {};
}
