import { UsageIssuerClient } from '../src/usage.mjs';

/** Invoke after authenticating a user in your own backend. No network call occurs on import. */
export async function prepareBillingPlan({ baseUrl, issuerToken, identity, loginRequestKey, serviceId, planId, orderRequestKey }) {
  const issuer = new UsageIssuerClient({ baseUrl, issuerToken });
  const login = await issuer.exchangeSession({
    ...identity, request_key: loginRequestKey, service_id: serviceId, model_access: 'token_gateway',
  });
  const accountId = login.session.accountId;
  const summary = await issuer.getBillingSummary(accountId);
  // Persist this exact body with your order before calling grantBillingPlan.
  const grantInput = { request_key: orderRequestKey, plan_id: planId, expected_revision: summary.grant?.revision ?? 0 };
  return { credential: login.credential, session: login.session, accountId, grantInput };
}

/** Submit the saved input, including its original revision. Do not prepare it again on retry. */
export async function applyBillingPlan({ baseUrl, issuerToken, accountId, grantInput }) {
  const issuer = new UsageIssuerClient({ baseUrl, issuerToken });
  await issuer.grantBillingPlan(accountId, grantInput);
  return (await issuer.getBillingSummary(accountId)).presentation;
}

/** Call only after your backend authorizes this operator to reset this account. */
export async function prepareBillingReset({ baseUrl, issuerToken, accountId, resetRequestKey }) {
  const issuer = new UsageIssuerClient({ baseUrl, issuerToken });
  const summary = await issuer.getBillingSummary(accountId);
  if (!summary.grant) throw new Error('An existing billing grant is required');
  // Persist this exact body with the approved reset operation before sending it.
  const resetInput = { request_key: resetRequestKey, expected_revision: summary.grant.revision };
  return { accountId, resetInput };
}

/** A reset retains the original expiry; it does not renew the plan or erase history. */
export async function applyBillingReset({ baseUrl, issuerToken, accountId, resetInput }) {
  const issuer = new UsageIssuerClient({ baseUrl, issuerToken });
  // If outcome is unknown, reconcile using the original saved key and body. Never prepare again.
  return issuer.resetBillingAllowance(accountId, resetInput);
}
