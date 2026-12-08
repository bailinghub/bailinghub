import type { IncomingMessage, ServerResponse } from 'node:http';
import { readBody, send } from '../../app/http';
import { usageAssert } from './errors';
import { authenticateUsageIssuerRequest, getUsageIdentity } from './identity';
import { getBillingRepository } from './billing-repository';
import type { UsageRepository } from './repository';

/** External products can use the same plan/grant implementation with explicit source ownership. */
export async function handleExternalBillingUsage(repository: UsageRepository, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const match = url.pathname.match(/^\/usage\/v1\/external\/billing\/accounts\/([A-Za-z0-9_.:-]+)\/(summary|grant|control|reset)$/);
  const plans = url.pathname === '/usage/v1/external/billing/plans';
  if (!match && !plans) return false;
  const identity = getUsageIdentity(repository), tokens = getBillingRepository(repository);
  usageAssert(await tokens.ready(), 'USAGE_UNSUPPORTED', '美元套餐尚未就绪。', 503);
  usageAssert(await tokens.policyReady(), 'USAGE_UNSUPPORTED', '来源套餐管理尚未完成授权策略迁移。', 503);
  const { issuer } = await authenticateUsageIssuerRequest(identity, req, req.method === 'GET' ? 'usage:read' : 'entitlements:write');
  if (plans) {
    usageAssert(req.method === 'GET', 'USAGE_INVALID_INPUT', '使用只读套餐目录。', 405);
    send(res, 200, { items: await tokens.issuerCatalog(issuer) }); return true;
  }
  const [, accountId, action] = match!;
  // Preserve the existing response for absent, archived and unrelated accounts.
  // The repository repeats the access check on current rows under the account lock.
  await identity.requireIssuerAccount(issuer, accountId!);
  if (req.method === 'GET' && action === 'summary') {
    send(res, 200, await tokens.summary(accountId!, issuer)); return true;
  }
  usageAssert(req.method === 'POST' && (action === 'grant' || action === 'control' || action === 'reset'), 'USAGE_INVALID_INPUT', '不支持的套餐操作。', 405);
  const body = await readBody(req, 8192);
  const sourceOwner = `issuer:${issuer.id}`;
  send(res, 200, action === 'grant' ? await tokens.grant(accountId!, body, sourceOwner, issuer.revision)
    : action === 'reset' ? await tokens.resetAllowance(accountId!, body, sourceOwner, sourceOwner, issuer.revision)
      : await tokens.control(accountId!, body, sourceOwner, issuer.revision));
  return true;
}
