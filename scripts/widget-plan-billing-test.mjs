import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const widgetSource = await readFile(new URL('../web/widget/widget.js', import.meta.url), 'utf8');
const executablePath = [
  chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(existsSync);
const browser = await chromium.launch({ headless: true, executablePath });
const requests = [];
const violations = [];
const origin = 'http://widget.test';
const entry = 'pub_TestEntry_ABCDEFGHIJKLMNOPQRSTUVWXYZ01234567';
const chatPath = '/chat/' + entry;
const acceptedJobs = new Map();
const pendingResults = new Map();
let interruptedJob;
let readAttempts = 0;
const httpErrors = {
  expired: [402, 'SUBSCRIPTION_EXPIRED'], forbidden: [403, 'USAGE_ACCOUNT_FORBIDDEN'], quota: [402, 'ALLOWANCE_INSUFFICIENT'],
};
const form = { version: 1, form_id: 'followup', title: '后续信息', schema: { note: { type: 'text', label: '备注' } } };
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => violations.push(error.message));
  await page.addInitScript((entryKey) => {
    localStorage.setItem('bailing_chat_' + entryKey, JSON.stringify([{ r: 'u', t: 'old guest history' }]));
    localStorage.setItem('bailing_visitor_' + entryKey, 'old-guest');
    localStorage.setItem('bailing_thread_' + entryKey, 'old-thread');
    window.scope = 'one';
    window.sessionCalls = [];
    window.useProvider = () => { window.BailingChatBilling = { async getSession({ entry, refresh, signal }) {
      window.sessionCalls.push({ entry, refresh });
      if (window.blockProvider) await new Promise((resolve) => { window.resumeProvider = resolve; });
      window.lastSignal = signal;
      return { ticket: `test-${window.scope}-${refresh ? 'fresh' : 'first'}`, contextKey: window.scope };
    } }; };
  }, entry);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const json = (obj, status = 200) => route.fulfill({ status, json: obj }).catch(() => {}); // 已关闭的视图可主动中断 fetch。
    if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<body><script src="/widget.js" data-entry="${entry}" data-ticket="legacy-test-ticket" data-open="1"></script></body>` });
    if (pathname === '/widget.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: widgetSource });
    if (pathname.endsWith('/config')) return json({ enabled: true, billing: { mode: 'account_plan', ticket_version: 3 }, upload: true });
    const body = request.postDataJSON() || {};
    requests.push({ pathname, body });
    if (request.method() !== 'POST' || search || !/^test-(one|two)-(first|fresh)$/.test(body.ticket) ||
      'visitor_id' in body || 'contextKey' in body || 'credential' in body || 'authorization' in request.headers()) {
      violations.push('unexpected billing transport ' + pathname);
      return json({}, 400);
    }
    if (pathname === chatPath) {
      const content = body.message || body.interaction_response?.action;
      if (!body.request_key || !body.thread_id || body.thread_id === 'old-thread') violations.push('missing isolated thread/request key');
      if (content === 'refresh' && body.ticket.endsWith('first')) return json({ error: 'USAGE_IDENTITY_EXPIRED' }, 401);
      if (content in httpErrors) return json({ error: httpErrors[content][1] }, httpErrors[content][0]);
      const existing = acceptedJobs.get(body.request_key);
      const job = existing || 'job-' + (acceptedJobs.size + 1);
      acceptedJobs.set(body.request_key, job);
      if (content === 'lost' && !existing) return route.abort('failed');
      if (content === 'delayed' || content === 'close') { pendingResults.set(job, content); return json({ done: false, job_id: job }); }
      if (content === 'poll-lost') { interruptedJob = job; return json({ done: false, job_id: job }); }
      if (content === 'refresh') return json({ done: false, job_id: job });
      const reply = content === 'form' ? '\x60\x60\x60bailing-form\n' + JSON.stringify(form) + '\n\x60\x60\x60' : 'reply ' + content;
      return json({ done: true, job_id: job, reply });
    }
    if (pathname.startsWith(chatPath + '/') && /^\/jobs\/job-\d+\/result$/.test(pathname.slice(chatPath.length))) {
      const job = pathname.split('/')[4];
      if (job === interruptedJob) {
        if (++readAttempts <= 2) return route.abort('failed');
        return json({ done: true, job_id: job, reply: 'recovered original result' });
      }
      const label = pendingResults.get(job);
      if (label) {
        await new Promise((resolve) => pendingResults.set(job, resolve));
        return json({ done: true, job_id: job, reply: 'stale ' + label });
      }
      return json({ done: true, job_id: job, reply: 'result refresh' });
    }
    violations.push('unexpected path ' + pathname);
    return json({}, 404);
  });
  await page.goto(origin);
  const chat = page.locator('.msgs');
  const send = async (message) => { await page.locator('.foot textarea').fill(message); await page.locator('.send').click(); };
  const visible = async (text) => {
    try { await chat.getByText(text, { exact: true }).waitFor(); }
    catch (cause) { throw new Error(JSON.stringify({ expected: text, actual: await chat.innerText(), violations }), { cause }); }
  };
  const settled = () => page.waitForFunction(() => {
    const root = [...document.body.children].find((node) => node.shadowRoot)?.shadowRoot;
    return root && !root.querySelector('.send').disabled;
  });
  const submitCalls = (message) => requests.filter((r) => r.pathname === chatPath && r.body.message === message);
  await page.locator('.panel.open').waitFor();
  assert.equal(await chat.innerText(), '');
  assert.equal(await page.locator('.attach').isVisible(), false);
  assert.equal(requests.length, 0);
  await send('without provider');
  await visible('此入口需要登录后的套餐身份，请从业务系统进入。');
  assert.equal(requests.length, 0);
  await page.evaluate(() => window.useProvider());
  await send('refresh'); await visible('result refresh');
  assert.deepEqual(await page.evaluate(() => window.sessionCalls.map((c) => c.refresh)), [false, true]);
  assert.equal(new Set(submitCalls('refresh').map((r) => r.body.request_key)).size, 1);
  assert.equal(submitCalls('refresh').length, 2);
  assert.equal(requests.at(-1).body.ticket, 'test-one-fresh');
  await send('lost'); await visible('reply lost');
  assert.equal(submitCalls('lost').length, 2);
  assert.deepEqual(submitCalls('lost')[0].body, submitCalls('lost')[1].body);
  await send('poll-lost'); await visible('网络连接中断，请稍后重试。');
  await send('intervening'); await visible('reply intervening');
  await send('poll-lost'); await visible('recovered original result');
  assert.equal(submitCalls('poll-lost').length, 1);
  await send('quota'); await visible('该账户的套餐剩余额度不足。');
  await send('forbidden'); await visible('当前员工没有使用该账户套餐的权限，请联系管理员。');
  await send('expired'); await visible('该账户的套餐已到期，请联系管理员续期。');
  await send('form'); await page.locator('.bf-actions .primary').click(); await visible('reply submit');
  assert.equal(requests.filter((r) => r.body.interaction_response).length, 1);

  for (const message of ['delayed', 'close']) {
    await send(message);
    const request = await page.waitForRequest((r) => r.url().endsWith('/result'));
    const job = new URL(request.url()).pathname.split('/')[4];
    while (typeof pendingResults.get(job) !== 'function') await new Promise((r) => setTimeout(r, 5));
    if (message === 'delayed') {
      await page.evaluate(() => { window.BailingChat.invalidateBillingContext(); window.scope = 'two'; });
    } else {
      await page.locator('.minimize').click();
      await page.locator('.bubble').click();
    }
    assert.equal(await chat.innerText(), '');
    pendingResults.get(job)();
    await send('after ' + message); await visible('reply after ' + message);
    assert.equal(submitCalls(message).length, 1);
    assert.ok(!(await chat.innerText()).includes('stale'));
  }
  // 宿主遗漏切换通知时，下次取票仍拒绝把旧视图中的内容带到新账户。
  await page.evaluate(() => { window.scope = 'one'; });
  await send('implicit switch');
  await visible('登录身份或套餐账户已切换，请在当前账户下重新提问。');
  assert.equal(submitCalls('implicit switch').length, 0);
  await page.evaluate(() => { window.blockProvider = true; });
  await send('old delayed session');
  await page.waitForFunction(() => typeof window.resumeProvider === 'function');
  await page.evaluate(() => {
    window.BailingChat.invalidateBillingContext(); window.blockProvider = false; window.resumeProvider();
  });
  await settled();
  await send('new session'); await visible('reply new session');
  assert.equal(submitCalls('old delayed session').length, 0);
  assert.equal(await page.evaluate((entryKey) => localStorage.getItem('bailing_chat_' + entryKey), entry), JSON.stringify([{ r: 'u', t: 'old guest history' }]));
  assert.equal(await page.evaluate(() => Object.values(localStorage).join('').includes('test-one')), false);
  assert.deepEqual(violations, []);
  console.log('PASS widget plan billing: on-demand ticket, refresh, replay, protected results, errors, forms, identity switch, close and guest cache isolation');
} finally {
  for (const resolve of pendingResults.values()) if (typeof resolve === 'function') resolve();
  await browser.close();
}
