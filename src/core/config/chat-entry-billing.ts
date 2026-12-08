import { isExternalAccountId } from '../contracts/external-account-id';
import type { ChatEntryBilling } from '../contracts/types';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function usageId(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
}

/** External organization identifiers are opaque and are matched exactly, including case. */
function organizationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && [...value].length <= 128
    && !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);
}

export function parseChatEntryBilling(value: unknown): ChatEntryBilling {
  if (record(value) && value.mode === 'account_plan') {
    if (Object.keys(value).some(k => !['mode', 'issuer_id', 'service_id', 'account_id'].includes(k))
      || !usageId(value.issuer_id, 64) || !usageId(value.service_id, 128)) throw new Error('请选择计费来源和对话模型服务。');
    if (value.account_id !== undefined && !isExternalAccountId(value.account_id)) throw new Error('固定业务账户编号无效。');
    return { mode: 'account_plan', issuer_id: value.issuer_id, service_id: value.service_id,
      ...(value.account_id !== undefined ? { account_id: value.account_id } : {}) };
  }
  if (!record(value) || Object.keys(value).some(k => !['mode', 'issuer_id', 'service_id', 'account_kind', 'account_id', 'organization_bindings'].includes(k))
    || value.mode !== 'usage_plan' || !usageId(value.issuer_id, 64) || !usageId(value.service_id, 128)
    || (value.account_kind !== 'personal' && value.account_kind !== 'organization')) {
    throw new Error('计费策略需指定套餐用量来源、模型服务以及个人或组织账户类型。');
  }
  const policy: ChatEntryBilling = {
    mode: 'usage_plan', issuer_id: value.issuer_id, service_id: value.service_id, account_kind: value.account_kind,
  };
  if (value.account_id !== undefined) {
    if (!usageId(value.account_id, 64)) throw new Error('固定账户 ID 格式无效。');
    policy.account_id = value.account_id;
  }
  if (value.organization_bindings !== undefined) {
    if (policy.account_kind !== 'organization' || policy.account_id !== undefined) {
      throw new Error('业务组织映射仅适用于组织账户，请在固定账户和组织映射中选择一种。');
    }
    if (!Array.isArray(value.organization_bindings) || !value.organization_bindings.length || value.organization_bindings.length > 100) {
      throw new Error('启用业务组织映射时需提供 1 至 100 条。');
    }
    const seen = new Set<string>();
    policy.organization_bindings = value.organization_bindings.map(binding => {
      if (!record(binding) || Object.keys(binding).some(k => !['organization_id', 'account_id'].includes(k))
        || !organizationId(binding.organization_id) || !usageId(binding.account_id, 64)) {
        throw new Error('组织映射需要 1 至 128 个字符的业务组织 ID 和有效的中枢账户 ID。');
      }
      if (seen.has(binding.organization_id)) throw new Error('业务组织 ID 重复。');
      seen.add(binding.organization_id);
      return { organization_id: binding.organization_id, account_id: binding.account_id };
    });
  }
  return policy;
}
