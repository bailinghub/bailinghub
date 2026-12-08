import type { IncomingMessage, ServerResponse } from 'node:http';
import { readBody, send } from '../../app/http';
import { usageAssert } from './errors';
import { externalAccountId } from './external-account';
import { getBillingRepository, type ExternalBillingAction } from './billing-repository';
import { authenticateUsageIssuerRequest, getUsageIdentity } from './identity';
import type { UsageRepository } from './repository';

const mutations = new Map<string, ExternalBillingAction>([
  ['/usage/v2/billing/grants','grant'], ['/usage/v2/billing/replacements','replace'],
  ['/usage/v2/billing/resets','reset'], ['/usage/v2/billing/controls','control'],
]);

export async function handleExternalAccountBilling(repository: UsageRepository, req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = url.pathname, action = mutations.get(path);
  if (!path.startsWith('/usage/v2/billing/')) return false;
  const identity = getUsageIdentity(repository), billing = getBillingRepository(repository);
  res.setHeader('Cache-Control', 'no-store');
  if (action) {
    usageAssert(req.method === 'POST' && !url.search, 'USAGE_INVALID_INPUT', 'Use POST with a JSON order.', 400);
    const {issuer} = await authenticateUsageIssuerRequest(identity, req, `accounts:${action}`);
    send(res, 200, await billing.manageExternalAccount(issuer, action, await readBody(req, 8192)));
  } else if (path === '/usage/v2/billing/summary' && req.method === 'GET') {
    usageAssert([...url.searchParams.keys()].length === 1, 'USAGE_INVALID_INPUT', 'Provide one account_id.', 400);
    const {issuer} = await authenticateUsageIssuerRequest(identity, req, 'usage:read');
    send(res, 200, await billing.externalSummary(issuer, externalAccountId(url.searchParams.get('account_id'))));
  } else if (path === '/usage/v2/billing/plans' && req.method === 'GET' && !url.search) {
    const {issuer} = await authenticateUsageIssuerRequest(identity, req, 'usage:read');
    send(res, 200, { items: await billing.externalCatalog(issuer) });
  } else {
    send(res, 404, { error: 'not_found' });
  }
  return true;
}
