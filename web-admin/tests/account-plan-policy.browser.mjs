import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createUsageTestHarness } from '../../src/modules/usage/test-harness.ts';

// The console shell uses a synthetic login. Usage API calls run against the real Core and a throwaway database.
test('mounted console reads, changes and reopens an issuer account policy', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 90000,
}, async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const h = await createUsageTestHarness();
  let vite, browser;
  try {
    vite = await createServer({ root, base: '/console/', server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error' });
    await vite.listen();
    const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
    const issuerId = 'synthetic:policy';
    const source = await h.identity.createIssuer({ id: issuerId, label: 'Synthetic policy', permissions: ['identity:exchange','usage:read'], service_ids: [h.service.id] });
    const planId = 'synthetic-standard';
    await h.tokens.putPlan({ id: planId, label: '合成标准版', expected_revision: 0, config: {
      mode: 'credits', priceUsd: 100, multiplier: 1, serviceIds: [h.service.id], duration: { unit: 'month', count: 1 },
    } });
    const path = '/admin/api/usage/issuers/' + issuerId + '/billing-policy';
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [], writes = [];
    let dropFirstReceipt = true;
    let permissions = ['usage:read','usage:write','usage:issuers','usage:adjust'];
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.text().includes('Failed to resolve component')) errors.push(message.text()); });
    await page.route('**/admin/api/**', async r => {
      const req = r.request(), { pathname, search } = new URL(req.url());
      if (pathname === '/admin/api/me') return r.fulfill({ json: { username: 'synthetic-admin', role: 'admin', perms: permissions } });
      if (pathname === '/admin/api/status') return r.fulfill({ json: { executors: [] } });
      if (pathname === '/admin/api/demo-dataset/status') return r.fulfill({ json: { imported: false } });
      if (pathname.startsWith('/admin/api/usage/')) {
        if (req.method() !== 'GET') writes.push({ path: pathname, body: req.postDataJSON() });
        const {status, body} = await h.request(pathname + search, 'synthetic-admin', req.method(), req.postData() ? req.postDataJSON() : undefined);
        if (pathname === path && req.method() === 'PUT' && status === 200 && dropFirstReceipt) {
          dropFirstReceipt = false;
          return r.abort('connectionreset');
        }
        return r.fulfill({ status, json: body });
      }
      return r.fulfill({ status: 404, json: { error: 'UNEXPECTED_ENDPOINT' } });
    });
    await page.route('**/branding', r => r.fulfill({ json: {} }));
    await page.route('**/health', r => r.fulfill({ json: { status: 'ok' } }));
    const row = page.getByRole('row').filter({ hasText: issuerId });
    const open = () => row.getByRole('button', { name: '账户授权', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '业务账户授权' });
    const grants = dialog.getByRole('checkbox', { name: '按业务编号首次开通' });
    const save = dialog.getByRole('button', { name: '保存', exact: true });
    await page.goto(origin + '/console/usage-access');
    await open();
    await grants.waitFor({ state: 'attached' });
    assert.equal(await dialog.getByRole('checkbox', { name: '读取用量' }).isChecked(), true);
    assert.equal(await grants.isChecked(), false);
    assert.equal(await save.isDisabled(), true);
    await dialog.locator('label.el-checkbox').filter({ hasText: '按业务编号首次开通' }).click();
    await dialog.locator('.el-form-item').filter({ hasText: '准发套餐' }).locator('.el-select').click();
    await page.getByRole('option', { name: '合成标准版' }).click();
    await page.keyboard.press('Escape');
    await save.click();
    await dialog.getByRole('alert').waitFor();
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], writes[1]);
    assert.equal(writes[0].path, path);
    assert.equal(writes[0].body.expected_revision, 0);
    assert.equal(writes[0].body.expected_issuer_revision, 1);
    const receipt = await h.request(path, 'synthetic-admin');
    assert.equal(receipt.body.revision, 1);
    assert.deepEqual(receipt.body.permissions.sort(), ['accounts:grant','identity:exchange','usage:read']);
    assert.deepEqual(receipt.body.plan_ids, [planId]);
    assert.deepEqual(receipt.body.service_ids, [h.service.id]);
    await open();
    await grants.waitFor({ state: 'attached' });
    assert.equal(await grants.isChecked(), true);
    await dialog.getByText('合成标准版', { exact: true }).waitFor();
    if (process.env.ACCOUNT_POLICY_SCREENSHOT) await page.screenshot({ path: process.env.ACCOUNT_POLICY_SCREENSHOT, animations: 'disabled' });
    assert.equal(await save.isDisabled(), true);
    await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
    // Source readers may inspect; writes also require the independent write and adjustment permissions.
    for (const roles of [['usage:issuers','usage:write'], ['usage:issuers','usage:adjust']]) {
      permissions = ['usage:read', ...roles];
      await page.reload();
      await open();
      await grants.waitFor({ state: 'attached' });
      assert.equal(await grants.isDisabled(), true);
      assert.equal(await save.count(), 0);
    }
    permissions = ['usage:read','usage:write','usage:adjust'];
    await page.reload();
    await page.getByText('当前管理员可以查看用量，但没有身份来源管理权限。').waitFor();
    assert.equal(await page.getByRole('button', { name: '账户授权' }).count(), 0);
    assert.equal(writes.length, 2);
    const accountId = 'checkout:0007';
    const grant = await h.request('/usage/v2/billing/grants', source.credential, 'POST', {
      account_id: accountId, plan_id: planId, request_key: 'operator-grant',
    });
    assert.equal(grant.status, 200);
    await page.goto(origin + '/console/usage');
    await page.getByRole('tab', { name: '账户用量' }).click();
    const account = page.getByRole('row').filter({ hasText: accountId });
    await account.getByText('合成标准版', { exact: true }).waitFor();
    assert.match(await account.innerText(), /发放方 · synthetic:policy/);
    assert.equal(await account.getByRole('button', { name: '开通 / 更换套餐' }).count(), 0);
    if (process.env.ACCOUNT_LIST_SCREENSHOT) await page.screenshot({ path: process.env.ACCOUNT_LIST_SCREENSHOT, animations: 'disabled' });
    await account.getByRole('button', { name: '查看用量' }).click();
    await page.getByText('此套餐由 synthetic:policy 发放，可在该来源的业务后台调整。').waitFor();
    await h.identity.controlIssuer(issuerId, receipt.body.issuer_revision, 'active', true);
    const stale = await h.request(path, 'synthetic-admin', 'PUT', {
      ...writes[0].body, request_key: 'after-source-rotation', expected_revision: receipt.body.revision,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'USAGE_REVISION_CONFLICT');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite?.close();
    await h.close();
  }
});
