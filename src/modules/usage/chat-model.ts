import type { Job } from '../../core/contracts/types';
import type { LaunchSpec } from '../../core/runtime/launch-runtime';
import type { AdapterContext } from '../../core/targets/adapter';
import { getBillingRepository } from './billing-repository';
import { isExternalAccountId } from '../../core/contracts/external-account-id';
import { UsageError, usageAssert } from './errors';
import { getUsageIdentity, usageFields, usageKey } from './identity';
import { normalizeModelGatewayRequest, runModelRequest, type UsageGatewayDeps } from './model-gateway';

export type ChatBillingBinding = NonNullable<LaunchSpec['chatBilling']>;
export interface ChatModelReceipt {
  operation_id: string;
  user_id: string | null;
  actor_ref?: string;
  actor_type?: 'account_credential';
  issuer_id?: string;
  account_id: string;
  service_id: string;
  billing_state: 'settled' | 'pending';
}

/** Only accept the token-free projection of an authenticated session. No extra fields are persisted. */
export function normalizeChatBilling(value: unknown): ChatBillingBinding {
  const fields = usageFields(value, ['actor', 'service_id'], ['actor', 'service_id']);
  if ((fields.actor as {actorType?:unknown} | null)?.actorType === 'account_credential') {
    const required = ['actorType','issuerId','principalId','userId','sessionId','accountId','serviceId','expiresAt',
      'externalAccountId','actorRef','allowedServiceIds','modelAccess','credentialRevision'];
    const actor = usageFields(fields.actor, required, required);
    for (const key of ['issuerId','principalId','sessionId','accountId']) usageKey(actor[key], key);
    usageAssert(actor.userId === actor.principalId && Number.isSafeInteger(actor.credentialRevision) && actor.modelAccess === 'token_gateway' && Number.isSafeInteger(actor.expiresAt)
      && isExternalAccountId(actor.externalAccountId) && typeof actor.actorRef === 'string' && actor.actorRef.length > 0
      && Buffer.byteLength(actor.actorRef) <= 64 && Array.isArray(actor.allowedServiceIds)
      && actor.allowedServiceIds.includes(fields.service_id) && (actor.serviceId === '' || actor.serviceId === fields.service_id),
      'USAGE_ACCOUNT_FORBIDDEN', 'Invalid account chat ticket binding.', 403);
    for (const id of actor.allowedServiceIds) usageKey(id, 'service_id');
    return { actor: actor as unknown as ChatBillingBinding['actor'], service_id: usageKey(fields.service_id, 'service_id') };
  }
  const ids = ['userId', 'accountId', 'issuerId', 'sessionId', 'serviceId'];
  const actor = usageFields(fields.actor, [...ids, 'expiresAt', 'modelAccess'], [...ids, 'expiresAt']);
  for (const key of ids) usageKey(actor[key], key);
  usageAssert(Number.isSafeInteger(actor.expiresAt) && (actor.modelAccess === undefined || actor.modelAccess === 'service' || actor.modelAccess === 'token_gateway'),
    'USAGE_ACCOUNT_FORBIDDEN', 'Invalid chat billing binding.', 403);
  return { actor: actor as unknown as ChatBillingBinding['actor'], service_id: usageKey(fields.service_id, 'service_id') };
}

/** Only this capability can dispatch a model for a package-billed job. The credential stays in the gateway. */
export function createChatBillingModel(deps: UsageGatewayDeps, binding: ChatBillingBinding,
  job: Pick<Job, 'job_id' | 'thread_id' | 'created_at'>, onReceipt: (receipt: ChatModelReceipt) => void): NonNullable<AdapterContext['chatBilling']> {
  let sequence = 0;
  return {
    serviceId: binding.service_id,
    promptTime: job.created_at,
    async complete(content) {
      usageAssert(deps.usage, 'USAGE_UNSUPPORTED', '模型网关不可用。', 503);
      // Register the same DB session validator as HTTP authentication, including on worker-only restart.
      getUsageIdentity(deps.usage);
      const tokens = getBillingRepository(deps.usage);
      // Increment for every provider request, including repairs which can reuse a visible tool-loop round.
      const operationId = `chat:${job.job_id}:${++sequence}`;
      const input = normalizeModelGatewayRequest({ ...content, operation_id: operationId, service_id: binding.service_id,
        turn_id: job.job_id, ...(job.thread_id ? { conversation_id: `thread:${job.thread_id}` } : {}) });
      // findRequest, admit and commitDispatch validate the actor under the same account lock as revocation.
      const result = await runModelRequest(deps, binding.actor, input);
      await tokens.scheduleSettlement(operationId, binding.actor);
      if (binding.actor.actorType === 'account_credential') {
        usageAssert(result.actor_type === 'account_credential' && result.issuer_id === binding.actor.issuerId
          && result.actor_ref === binding.actor.actorRef && result.account_id === binding.actor.externalAccountId
          && result.user_id === null, 'USAGE_ACCOUNT_FORBIDDEN', 'Model receipt does not match the active account ticket.', 403);
      } else {
        usageAssert(result.user_id === binding.actor.userId, 'USAGE_ACCOUNT_FORBIDDEN', '套餐聊天需要已验证的操作身份。', 403);
      }
      const receipt = { operation_id: operationId, account_id: result.account_id, user_id: result.user_id,
        service_id: result.service_id, billing_state: result.billing_state,
        ...(binding.actor.actorType === 'account_credential' ? { actor_type: binding.actor.actorType,
          issuer_id: binding.actor.issuerId, actor_ref: binding.actor.actorRef } : {}) };
      // Even if the member is revoked while the provider is working, retain its operation ID for operator reconciliation.
      try {
        const current = await tokens.findRequest(binding.actor, operationId);
        receipt.billing_state = current?.billingState ?? result.billing_state;
      } finally {
        onReceipt(receipt);
      }
      if (result.result_state !== 'complete') throw new UsageError(result.error?.code ?? 'USAGE_PENDING', '请核对原请求。');
      const envelope = result.response;
      usageAssert(envelope?.schema === 'bailing.provider-response.v1' && typeof envelope.body === 'string',
        'USAGE_RESULT_UNAVAILABLE', '原请求结果不可读取。');
      const status = Number(envelope.status);
      usageAssert(status >= 200 && status < 300, 'USAGE_PROVIDER_REJECTED', '模型未接受此请求。', 502);
      return new Response(envelope.body, { status, headers: { 'content-type': String(envelope.content_type) } });
    },
  };
}
