// 后台聊天入口 API：网页组件入口、页面上下文寻址和聊天评价。
// 运行时聊天处理在 routes/chat.ts；这里仅承接控制台配置与运营查看。
import { isDeepStrictEqual } from 'node:util';
import { routeKnowledgeConfig } from '../core/config/route-config';
import { resolveMemoryConfig } from '../core/runtime/memory';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { prepareChatEntryConfig, preparePageContextConfig } from '../core/config/config-models';
import type { ChatEntryBilling } from '../core/contracts/types';
import { ChatEntryChangedError } from '../infrastructure/config/config-chat-repository';
import { getUsageIdentity } from '../modules/usage/identity';
import { lookupExternalAccount } from '../modules/usage/external-account';
import { UsageError } from '../modules/usage/errors';
import { readBody, send } from '../app/http';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';

export interface AdminChatApiDeps {
  configStore: ConfigStoreContract | null;
  canManageBilling?: boolean;
}

async function validateBilling(config: ConfigStoreContract, billing: ChatEntryBilling, routeKey: string, ticketClient: string): Promise<string | undefined> {
  const [route, targets, client] = await Promise.all([config.routes.get(routeKey), config.targets.list(), config.clients.get(ticketClient)]);
  if (!client?.enabled) return '套餐计费入口需要已启用的票据签发方。';
  if (!route?.enabled) return '套餐计费入口需要已启用的路由。';
  const target = targets.find(item => item.name === 'llm');
  if (route?.target !== 'llm' || (target && (target.kind !== 'inhub' || !target.enabled))) return '套餐计费入口必须绑定内置 llm 路由。';
  if (routeKnowledgeConfig(route.knowledge)?.kb_ids?.length) return '套餐计费暂不支持知识库检索，请选择未绑定知识库的路由。';
  if (resolveMemoryConfig(route.memory).summary_enabled) return '套餐计费暂不支持滚动摘要，请关闭该路由的滚动摘要或选择其他路由。';
  const usage = config.usage;
  if (!usage) return '当前实例尚未启用用量模块。';
  const identity = getUsageIdentity(usage);
  const [issuer, service] = await Promise.all([identity.getIssuer(billing.issuer_id), usage.getService(billing.service_id)]);
  if (!issuer || issuer.state !== 'active' || !issuer.permissions.includes(billing.mode === 'account_plan' ? 'accounts:use' : 'identity:exchange')) return '请选择获准签发用量票据的有效来源。';
  if (service?.state !== 'active' || service.config.purpose === 'tool' || service.config.pricing?.kind !== 'chat') return '请选择启用且已配置对话参考价格的模型服务。';
  if (billing.mode === 'account_plan') {
    if (!issuer.serviceIds.includes(service.id)) return '所选来源未获准使用此模型。';
    if (billing.account_id !== undefined) {
      const account = await usage.withTransaction(c => lookupExternalAccount(c, issuer.id, billing.account_id!));
      if (account?.state !== 'active') return '固定业务账户在该来源下尚未开通或已停用。';
    }
    return;
  }
  const accounts = billing.account_id ? [billing.account_id] : (billing.organization_bindings ?? []).map(item => item.account_id);
  for (const id of new Set(accounts)) {
    const account = await usage.getAccount(id);
    if (account?.state !== 'active' || account.kind !== billing.account_kind) return '固定或映射的账户不存在、已停用或账户类型不符。';
    try { await identity.requireIssuerAccount(issuer, id); }
    catch (error) {
      if (error instanceof UsageError && error.status === 403) return '用量来源未获准使用固定或映射的账户。';
      throw error;
    }
  }
}

export async function handleAdminChatApiFor(
  deps: AdminChatApiDeps,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (!deps.configStore) return false;
  const configStore = deps.configStore;

  // ---- 聊天入口（网页组件的公开插座；entry_key 服务端生成可公开）----
  if (path === '/admin/api/chat-entries') {
    if (method === 'GET') {
      send(res, 200, await configStore.chatEntries.list());
      return true;
    }
    if (method === 'POST') {
      const b = (await readBody(req)) as Record<string, unknown>;
      const key = typeof b.entry_key === 'string' ? b.entry_key.trim() : '';
      const existing = key ? await configStore.chatEntries.get(key) : null;
      if ((existing?.billing || b.billing != null) && !deps.canManageBilling) {
        send(res, 403, { error: '编辑套餐计费入口需要用量身份来源管理权限。' }); return true;
      }
      const pausing = b.enabled === false && existing?.billing && existing.route_key === b.route_key && existing.ticket_client === b.ticket_client;
      const prepared = await prepareChatEntryConfig({ ...b, billing: Object.hasOwn(b, 'billing') ? b.billing : existing?.billing }, {
        routeExists: async (routeKey) => !!pausing || !!(await configStore.routes.get(routeKey)),
        entryExists: async (entryKey) => existing?.entry_key === entryKey,
        validateBilling: async (policy, route, client) => pausing && isDeepStrictEqual(policy, existing?.billing)
          ? undefined : validateBilling(configStore, policy, route, client),
        clientExists: async (appId) => !!pausing || !!(await configStore.clients.get(appId)),
        bucketExists: async (name) => !!(await configStore.storageBuckets.get(name)),
      });
      if (!prepared.ok) { send(res, 400, { error: prepared.error }); return true; }
      try {
        if (existing) await configStore.chatEntries.upsert(prepared.value, existing);
        else await configStore.chatEntries.create(prepared.value);
      } catch (error) {
        if (!(error instanceof ChatEntryChangedError)) throw error;
        send(res, 409, { error: '入口计费设置已更新，请刷新后重试。' }); return true;
      }
      send(res, 200, { ok: true, entry_key: prepared.value.entry_key });
      return true;
    }
  }
  if (path.startsWith('/admin/api/chat-entries/') && method === 'DELETE') {
    const key = decodeURIComponent(path.slice('/admin/api/chat-entries/'.length));
    const existing = await configStore.chatEntries.get(key);
    if (existing?.billing && !deps.canManageBilling) {
      send(res, 403, { error: '删除套餐计费入口需要用量身份来源管理权限。' }); return true;
    }
    try { if (existing) await configStore.chatEntries.delete(key, existing); }
    catch (error) {
      if (!(error instanceof ChatEntryChangedError)) throw error;
      send(res, 409, { error: '入口计费设置已更新，请刷新后重试。' }); return true;
    }
    send(res, 200, { ok: true });
    return true;
  }

  // 页面登记（页面上下文寻址，scope 到聊天入口）：GET ?entry= 列表 / POST 新增改 / DELETE /:id?entry=
  if (path === '/admin/api/page-contexts') {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    if (method === 'GET') {
      const entryKey = String(q.get('entry') ?? '');
      if (!entryKey) { send(res, 400, { error: 'entry 必填' }); return true; }
      send(res, 200, await configStore.chatEntries.listPageContexts(entryKey));
      return true;
    }
    if (method === 'POST') {
      const b = (await readBody(req)) as Record<string, unknown>;
      const prepared = await preparePageContextConfig(b, { entryExists: async (entryKey) => !!(await configStore.chatEntries.get(entryKey)) });
      if (!prepared.ok) { send(res, 400, { error: prepared.error }); return true; }
      const id = await configStore.chatEntries.upsertPageContext(prepared.value);
      send(res, 200, { ok: true, id });
      return true;
    }
  }
  if (path.startsWith('/admin/api/page-contexts/') && method === 'DELETE') {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const entryKey = String(q.get('entry') ?? '');
    const id = Number(decodeURIComponent(path.slice('/admin/api/page-contexts/'.length)));
    if (!entryKey || !id) { send(res, 400, { error: 'entry 与 id 必填' }); return true; }
    await configStore.chatEntries.deletePageContext(id, entryKey);
    send(res, 200, { ok: true });
    return true;
  }

  // 聊天评价列表（运营看差评迭代知识库）
  if (path === '/admin/api/chat-ratings' && method === 'GET') {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    send(res, 200, await configStore.chatEntries.listJobRatings(q.get('entry') || undefined, Number(q.get('limit') ?? 50)));
    return true;
  }

  return false;
}
