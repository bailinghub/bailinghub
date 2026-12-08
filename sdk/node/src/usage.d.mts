/** Server-only business issuer API. USD billing and model identity are separate from business authorization. */
export interface UsageIssuerOptions {
  baseUrl: string;
  issuerToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}
export interface UsageIdentityInput { tenant: string; subject: string; generation?: string }
export interface UsageExchangeInput extends UsageIdentityInput {
  request_key: string;
  service_id: string;
  account_id?: string;
  organization_id?: never;
  chat_entry?: never;
  model_access?: 'service' | 'token_gateway';
}
export interface UsageChatExchangeInput extends UsageIdentityInput {
  request_key: string;
  service_id: string;
  model_access?: 'service' | 'token_gateway';
  chat_entry: string;
  /** Omit only for a fixed organization account on the configured entry. */
  organization_id?: string;
  account_id?: never;
}
export interface UsageSession {
  sessionId: string; userId: string; accountId: string; issuerId: string;
  serviceId: string; expiresAt: number; modelAccess?: 'service' | 'token_gateway';
}
export interface UsageExchangeResult {
  schema: 'bailing.usage-session.v1'; credential: string; session: UsageSession;
}
export interface BillingAllowanceConfig {
  mode: 'credits' | 'periodic';
  /** Sale price; also the allowance amount for credits plans. */
  priceUsd: number;
  /** Required and positive for periodic plans; absent for credits plans. */
  periodAllowanceUsd?: number;
  periodUnit?: 'day' | 'week' | 'month';
  duration: { unit: 'day' | 'month' | 'forever'; count: number };
}
export interface BillingPlanConfig extends BillingAllowanceConfig { serviceIds: string[]; multiplier: number }
export interface BillingPlan {
  id: string; label: string; revision: number; state: 'active' | 'suspended';
  config: BillingPlanConfig; createdAt: number; updatedAt: number;
}
export interface BillingGrantInput {
  request_key: string; plan_id: string; expected_revision: number; starts_at?: number;
}
export interface BillingControlInput { request_key: string; expected_revision: number; state: 'active' | 'suspended' }
/** Reset an authorized grant using the persisted request key and original revision. */
export interface BillingResetInput { request_key: string; expected_revision: number }
export interface BillingGrant {
  id: string; accountId: string; planId: string; planRevision: number; label: string;
  revision: number; state: 'active' | 'suspended'; sourceOwner: string;
  startsAt: number; expiresAt: number | null; config: BillingAllowanceConfig;
  /** Returned on a management write by a Core that supports delegation. */
  actorSource?: string;
  operation?: 'grant' | 'replace' | 'reset' | 'control';
  /** Present on the reset receipt. Historical grants and the original expiry are retained. */
  reset?: { previousGrantId: string; actor: string; at: number };
}
export interface UsagePresentation {
  schema: 'bailing.usage-presentation.v1'; kind: 'credits' | 'percentage' | 'none';
  state: 'active' | 'depleted' | 'not_started' | 'expired' | 'suspended' | 'unavailable';
  remaining: number | null; total: number | null; displayValue: string | null;
}
export interface BillingSummary {
  schema: 'bailing.billing-summary.v1'; accountId: string; grant: BillingGrant | null;
  plan: Pick<BillingPlan, 'id' | 'label' | 'revision'> & { serviceIds: string[]; multiplier: number } | null;
  availableUsd: number; consumedUsd: number; currentPeriodConsumedUsd: number;
  overageUsd: number; resetAt: number | null; expiresAt: number | null; pendingRequests: number;
  presentation: UsagePresentation;
  /** Returned by the issuer summary endpoint on Core versions that support management actions. */
  management?: {
    actions: {
      grant: BillingManagementAction & { plan_ids: string[] };
      replace: BillingManagementAction & { plan_ids: string[] };
      reset: BillingManagementAction;
    };
  };
}
export interface BillingManagementAction { allowed: boolean; reason: string | null }
export interface UsageFeedback {
  schema?: string; code?: string; dispatch?: string; retryable?: boolean;
  next_action?: string; resetAt?: number; reset_at?: number;
}
export class UsageIssuerError extends Error {
  constructor(code: string, status: number | undefined, outcome: 'rejected' | 'unknown', requestKey?: string, feedback?: UsageFeedback);
  code: string; status: number | undefined; outcome: 'rejected' | 'unknown';
  requestKey: string | undefined; feedback?: UsageFeedback;
}
export interface AccountOrder { account_id: string; request_key: string }
export interface AccountPlanReceipt {
  schema: 'bailing.account-plan-order.v2'; account_id: string; request_key: string;
  outcome: 'granted' | 'already_has_plan' | 'replaced' | 'reset' | 'active' | 'suspended'; grant: BillingGrant;
}
export interface AccountPlanSummary extends Omit<BillingSummary, 'schema' | 'management'> {
  schema: 'bailing.billing-summary.v2';
  management: {
    actions: {
      grant: BillingManagementAction & { plan_ids: string[] };
      replace: BillingManagementAction & { plan_ids: string[] };
      reset: BillingManagementAction;
      suspend: BillingManagementAction;
      resume: BillingManagementAction;
    };
  };
}
export interface AccountCredentialMetadata {
  id: string; issuer_id: string; account_id: string; kind: 'ticket' | 'key'; actor_ref?: string; service_id?: string;
  state: 'active' | 'revoked' | 'expired' | 'invalidated'; revision: number; created_at: number; expires_at: number;
}
export interface AccountCredential extends AccountCredentialMetadata { credential: string }
export type AccountCredentialInput = AccountOrder & { actor_ref?: string; service_id?: string };
export class UsageIssuerClient {
  constructor(options: UsageIssuerOptions);
  exchangeSession(input: UsageExchangeInput | UsageChatExchangeInput): Promise<UsageExchangeResult>;
  revokeUser(input: UsageIdentityInput): Promise<{ revoked: true }>;
  listAccountPlans(): Promise<{ items: BillingPlan[] }>;
  getAccountPlanSummary(accountId: string): Promise<AccountPlanSummary>;
  grantAccountPlan(input: AccountOrder & { plan_id: string }): Promise<AccountPlanReceipt>;
  replaceAccountPlan(input: AccountOrder & { expected_revision: number; plan_id: string }): Promise<AccountPlanReceipt>;
  resetAccountAllowance(input: AccountOrder & { expected_revision: number }): Promise<AccountPlanReceipt>;
  controlAccountPlan(input: AccountOrder & { expected_revision: number; state: 'active' | 'suspended' }): Promise<AccountPlanReceipt>;
  issueAccountTicket(input: AccountCredentialInput): Promise<AccountCredential>;
  issueAccountModelKey(input: AccountCredentialInput & { expires_at?: number }): Promise<AccountCredential>;
  getAccountTicket(id: string): Promise<AccountCredentialMetadata>;
  revokeAccountTicket(id: string): Promise<AccountCredentialMetadata>;
  getAccountModelKey(id: string): Promise<AccountCredentialMetadata>;
  revokeAccountModelKey(id: string): Promise<AccountCredentialMetadata>;
  rotateAccountModelKey(id: string, input: { request_key: string; expected_revision: number; expires_at?: number }): Promise<AccountCredential>;
  listBillingPlans(): Promise<{ items: BillingPlan[] }>;
  grantBillingPlan(accountId: string, input: BillingGrantInput): Promise<BillingGrant>;
  controlBillingPlan(accountId: string, input: BillingControlInput): Promise<BillingGrant>;
  resetBillingAllowance(accountId: string, input: BillingResetInput): Promise<BillingGrant>;
  getBillingSummary(accountId: string): Promise<BillingSummary>;
}
