import { UsageIssuerClient, UsageIssuerError, type BillingPlan, type BillingGrant, type BillingSummary, type BillingResetInput } from '@bailinghub/connect/usage';

// Compile-only public package entrypoint check. This function is never called.
async function billingTypes(client: UsageIssuerClient) {
  const plans: BillingPlan[] = (await client.listBillingPlans()).items;
  const login = await client.exchangeSession({ request_key: 'login', tenant: 'example', subject: 'user', service_id: 'text', model_access: 'token_gateway' });
  const mapped = { request_key: 'chat', tenant: 'example', subject: 'user', service_id: 'text', chat_entry: 'pub_sample123', organization_id: 'team-A' };
  await client.exchangeSession(mapped);
  // @ts-expect-error An exchange uses a signed-in account or an entry mapping, never both.
  await client.exchangeSession({ ...mapped, account_id: 'other' });
  const grant: BillingGrant = await client.grantBillingPlan(login.session.accountId, { request_key: 'grant', plan_id: 'monthly', expected_revision: 0 });
  const summary: BillingSummary = await client.getBillingSummary(grant.accountId);
  const resetInput: BillingResetInput = { request_key: 'reset', expected_revision: grant.revision };
  const resetGrant: BillingGrant = await client.resetBillingAllowance(grant.accountId, resetInput);
  const previousGrantId: string | undefined = resetGrant.reset?.previousGrantId;
  await client.controlBillingPlan(grant.accountId, { request_key: 'pause', expected_revision: grant.revision, state: 'suspended' });
  await client.revokeUser({ tenant: 'example', subject: 'user' });
  const allowance: number | undefined = plans[0]?.config.periodAllowanceUsd;
  // @ts-expect-error A billing grant requires the original request key.
  await client.grantBillingPlan(grant.accountId, { plan_id: 'monthly', expected_revision: 0 });
  // @ts-expect-error A reset requires the original expected revision.
  await client.resetBillingAllowance(grant.accountId, { request_key: 'reset' });
  // @ts-expect-error Reset does not accept a plan, a new expiry or a private reason field.
  await client.resetBillingAllowance(grant.accountId, { request_key: 'reset', expected_revision: 1, reason: 'manual' });
  // @ts-expect-error Old token plan methods are not compatibility aliases.
  await client.listTokenPlans();
  // @ts-expect-error The summary exposes dollar amounts, not an old token balance.
  const obsolete = summary.availableTokens;
  return { summary, allowance, obsolete, previousGrantId };
}
void billingTypes;
const error = new UsageIssuerError('USAGE_REVISION_CONFLICT', 409, 'rejected', 'grant');
const outcome: 'unknown' | 'rejected' = error.outcome;
void outcome;
