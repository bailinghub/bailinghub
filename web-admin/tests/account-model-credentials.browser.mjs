import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { ensureExternalAccount } from '../../src/modules/usage/external-account.ts';
import { createUsageTestHarness } from '../../src/modules/usage/test-harness.ts';

test('console lists business account credentials and reconciles a revoked key after a lost receipt', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 120000,
}, async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const h = await createUsageTestHarness({ issuerPermissions: ['accounts:keys','accounts:use','identity:exchange'] });
  let vite, browser;
  try {
    const ref = 'synthetic/门店-02', actor = 'synthetic:counter', source = 'synthetic-product';
    const id = await h.repository.withTransaction(c => ensureExternalAccount(c, source, ref));
    const other = 'synthetic/门店-03';
    await h.repository.withTransaction(c => ensureExternalAccount(c, source, other));
    const legacy = await h.seedUser({ grant: false });
    const path = '/admin/api/usage/accounts/' + id + '/model-credentials';
    async function issue(kind, extra) {
      const { status, body } = await h.request('/usage/v2/model-' + kind, h.issuerToken, 'POST', {
        account_id: ref, request_key: randomUUID(), ...extra,
      });
      assert.equal(status, 200, body.error);
      return body;
    }
    const key = await issue('keys', { actor_ref: actor, service_id: h.service.id });
    const ticket = await issue('tickets', {});
    vite = await createServer({ root, base: '/console/', server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error' });
    await vite.listen();
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [], writes = [], reads = [];
    const full = ['usage:read','usage:write','usage:adjust','usage:issuers'];
    let permissions = full;
    page.setDefaultTimeout(16000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.text().includes('Failed to resolve component')) errors.push(message.text()); });
    await page.route('**/admin/api/**', async route => {
      const req = route.request(), { pathname, search } = new URL(req.url());
      if (pathname === '/admin/api/me') return route.fulfill({ json: { username: 'synthetic-admin', role: 'admin', perms: permissions } });
      if (pathname === '/admin/api/status') return route.fulfill({ json: { executors: [] } });
      if (pathname === '/admin/api/demo-dataset/status') return route.fulfill({ json: { imported: false } });
      if (!pathname.startsWith('/admin/api/usage/')) return route.fulfill({ status: 404, json: { error: 'UNEXPECTED_ENDPOINT' } });
      const body = req.postData() ? req.postDataJSON() : undefined;
      const result = await h.request(pathname + search, 'synthetic-admin', req.method(), body);
      if (req.method() !== 'GET') {
        writes.push({ pathname, body });
        if (result.status === 200 && writes.length === 1) return route.abort('connectionreset');
      } else if (pathname === path) reads.push(search);
      return route.fulfill({ status: result.status, json: result.body });
    });
    await page.route('**/health', r => r.fulfill({ json: { status: 'ok' } }));
    await page.route('**/branding', r => r.fulfill({ json: {} }));
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/console/usage-access?tab=accounts');
    const open = () => page.getByRole('button', { name: ref, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: ref, exact: true });
    const keyRow = dialog.getByRole('row').filter({ hasText: key.id });
    const ticketRow = dialog.getByRole('row').filter({ hasText: ticket.id });
    await open();
    await keyRow.getByText(h.service.id, { exact: true }).waitFor();
    await keyRow.getByText(actor, { exact: true }).waitFor();
    await ticketRow.getByText('未限定单个模型', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('heading', { name: /账户成员/ }).count(), 0);
    const html = await page.content();
    assert.ok(!html.includes(key.credential) && !html.includes(ticket.credential));
    if (process.env.ACCOUNT_CREDENTIAL_SCREENSHOT) await page.screenshot({ path: process.env.ACCOUNT_CREDENTIAL_SCREENSHOT, animations: 'disabled' });
    await dialog.locator('.el-select').filter({ has: page.getByRole('combobox', { name: '凭据类型' }) }).click();
    await page.getByRole('option', { name: '模型 Key', exact: true }).click();
    await keyRow.getByText(actor).waitFor();
    assert.equal(await ticketRow.count(), 0);
    assert.ok(reads.some(search => new URLSearchParams(search).get('kind') === 'key'));
    await keyRow.getByRole('button', { name: '撤销', exact: true }).click();
    await page.getByRole('button', { name: '返回', exact: true }).click();
    assert.equal(writes.length, 0);
    await keyRow.getByRole('button', { name: '撤销', exact: true }).click();
    await page.getByRole('button', { name: '确认', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    await page.reload();
    await open();
    await dialog.getByRole('button', { name: '核对 / 重试原撤销' }).click();
    await dialog.getByRole('button', { name: '核对 / 重试原撤销' }).waitFor({ state: 'hidden' });
    await keyRow.getByText('已撤销', { exact: true }).waitFor();
    assert.equal(await keyRow.getByRole('button', { name: '撤销', exact: true }).isDisabled(), true);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], writes[1]);
    assert.equal(writes[0].pathname, path + '/' + key.id + '/revoke');
    assert.equal(writes[0].body.expected_revision, key.revision);
    const { body: receipt } = await h.request(path + '?kind=key','synthetic-admin');
    assert.equal(receipt.items[0].revision, key.revision + 1);
    assert.equal(receipt.items[0].state, 'revoked');
    await ticketRow.getByText('有效', { exact: true }).waitFor();
    await dialog.locator('.el-drawer__close-btn').click();
    await page.getByRole('button', { name: other, exact: true }).click();
    const otherDialog = page.getByRole('dialog', { name: other, exact: true });
    await otherDialog.getByText('暂无此类凭据', { exact: true }).waitFor();
    assert.equal(await otherDialog.getByText(key.id).count(), 0);
    assert.equal(await otherDialog.getByText(ticket.id).count(), 0);
    for (const missing of ['usage:write','usage:adjust']) {
      permissions = full.filter(p => p !== missing);
      await page.reload();
      await open();
      await keyRow.getByText('已撤销', { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: '撤销', exact: true }).count(), 0);
    }
    permissions = full.filter(p => p !== 'usage:issuers');
    const readCount = reads.length;
    await page.reload();
    await open();
    await dialog.getByText('业务账户 · 可用').waitFor();
    assert.equal(await dialog.getByRole('region', { name: '模型凭据' }).count(), 0);
    assert.equal(reads.length, readCount);
    await dialog.locator('.el-drawer__close-btn').click();
    await page.getByRole('row').filter({ hasText: legacy.accountId }).getByRole('button', { name: '账户详情' }).click();
    await page.getByRole('heading', { name: /账户成员/ }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite?.close();
    await h.close();
  }
});
