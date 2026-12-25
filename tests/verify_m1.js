'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// 默认断网桩：保证任何未显式注入桩函数的代码绝不触发真实外网请求
globalThis.fetch = async (url) => {
  throw new Error(`M1 测试禁止真实外网请求：${url}`);
};

const { loadIdeas, saveIdeasAtomic, sha256File } = require('../src/store');
const { approveDraft, editDraft, createDraft, loadDraft } = require('../src/review');
const { publishApprovedDraft } = require('../src/publisher');
const { prepareFormalDraft } = require('../src/run');
const { isXCircuitOpen, resetXCircuit, saveXTokens } = require('../src/x_api');
const { syncMetricsFromX } = require('../src/analytics');
const { createStudioServer } = require('../src/studio');

const ROOT_DIR = path.resolve(__dirname, '..');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-auto-echo-m1-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function httpJsonRequest(port, method, reqPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data), raw: data });
          } catch (_) {
            resolve({ status: res.statusCode, body: null, raw: data });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// 1. M1 原则验证：--prepare 只生成正式三版候选并推给作者，绝不自动发帖、绝不改正式库
test('M1 prepare：生成正式三版候选并推送通知，不改 ideas.json 且不发帖', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const draftsDir = path.join(dir, 'drafts');
    const analyticsDir = path.join(dir, 'analytics');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const inboxPath = path.join(dir, 'latest_candidates.md');
    const lockPath = path.join(dir, 'prepare.lock');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
    const shaBefore = sha256File(ideasPath);

    let notifiedPayload = null;
    const prevWebhook = process.env.NOTIFY_WEBHOOK_URL;
    process.env.NOTIFY_WEBHOOK_URL = 'https://local.notify.stub/hook';

    try {
      const res = await prepareFormalDraft({
        ideasPath,
        draftsDir,
        analyticsDir,
        previewPath,
        inboxPath,
        lockPath,
        mockLlm: true,
        notifyFetchFn: async (_url, init) => {
          notifiedPayload = JSON.parse(init.body);
          return { ok: true, status: 200 };
        },
      });

      assert.strictEqual(res.status, 'prepared');
      assert.strictEqual(res.draft.is_sandbox, false);
      assert.strictEqual(res.draft.status, 'pending_review');
      assert.strictEqual(res.candidates.length, 3);
      assert.strictEqual(sha256File(ideasPath), shaBefore, 'prepare 绝不能修改正式 ideas.json');
      assert.ok(fs.existsSync(inboxPath));
      assert.ok(notifiedPayload && notifiedPayload.draft_id === res.draft.draft_id);
    } finally {
      if (prevWebhook === undefined) delete process.env.NOTIFY_WEBHOOK_URL;
      else process.env.NOTIFY_WEBHOOK_URL = prevWebhook;
    }
  } finally {
    cleanupTempDir(dir);
  }
});

// 2. 批准与哈希校验 + OAuth2 401 刷新重放 + 预检/确认发帖 + 防重复发帖
test('M1 publishApprovedDraft：未批准/改稿失效/沙盒稿拦截，401自动刷新后发帖并落盘', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const draftsDir = path.join(dir, 'drafts');
    const analyticsDir = path.join(dir, 'analytics');
    const tokenPath = path.join(dir, 'x_tokens.json');
    const circuitPath = path.join(dir, 'x_circuit.json');
    const usagePath = path.join(dir, 'x_usage.json');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
    saveXTokens(tokenPath, {
      access_token: 'expired_access_token',
      refresh_token: 'valid_refresh_token',
    });
    const prevCid = process.env.X_CLIENT_ID;
    process.env.X_CLIENT_ID = 'test_client_id';

    try {
      const { draft } = createDraft(draftsDir, {
        selection: {
          idea: loadIdeas(ideasPath)[0],
          mode: 'new',
          round: 1,
          angle: '吐槽',
        },
        candidates: [
          {
            variant: 'banter',
            label: '吐槽',
            hook: '自嘲',
            format: '纯文字',
            text: '俩 AI 同时改同一段代码，好消息，我刚才查的报错不用修了🙃',
            guardResult: { ok: true, text: '俩 AI 同时改同一段代码，好消息，我刚才查的报错不用修了🙃', weightedLength: 56 },
          },
        ],
        isSandbox: false,
      });

      // 未批准直接拦截
      const unapproved = await publishApprovedDraft({
        draftId: draft.draft_id,
        draftsDir,
        ideasPath,
        analyticsDir,
        tokenPath,
        circuitPath,
        usagePath,
        confirm: true,
      });
      assert.strictEqual(unapproved.ok, false);
      assert.strictEqual(unapproved.reason, 'approval_required_or_invalid');

      // 批准后再编辑 -> 批准失效，拦截
      approveDraft(draftsDir, draft.draft_id);
      editDraft(draftsDir, draft.draft_id, '手改一版更毒舌的：好消息，报错已经被另一个 AI 扬了🙃');
      const invalidated = await publishApprovedDraft({
        draftId: draft.draft_id,
        draftsDir,
        ideasPath,
        analyticsDir,
        tokenPath,
        circuitPath,
        usagePath,
        confirm: true,
      });
      assert.strictEqual(invalidated.ok, false);
      assert.strictEqual(invalidated.reason, 'approval_required_or_invalid');

      // 重新批准
      approveDraft(draftsDir, draft.draft_id);

      // 不带 confirm 仅预检，零网络调用
      const preflight = await publishApprovedDraft({
        draftId: draft.draft_id,
        draftsDir,
        ideasPath,
        analyticsDir,
        tokenPath,
        circuitPath,
        usagePath,
        confirm: false,
      });
      assert.strictEqual(preflight.ok, true);
      assert.strictEqual(preflight.preflightOnly, true);

      // 模拟 X API：第 1 次 401 -> 触发 OAuth 2.0 刷新 -> 第 2 次 201 成功
      let postAttempts = 0;
      let refreshCalls = 0;
      const mockFetch = async (url) => {
        if (url.endsWith('/oauth2/token')) {
          refreshCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: 'fresh_access_token',
              refresh_token: 'fresh_refresh_token',
              expires_in: 7200,
            }),
          };
        }
        if (url.endsWith('/tweets')) {
          postAttempts += 1;
          if (postAttempts === 1) {
            return { ok: false, status: 401, text: async () => 'Unauthorized' };
          }
          return {
            ok: true,
            status: 201,
            json: async () => ({ data: { id: '9100000000000000001', text: preflight.text } }),
          };
        }
        throw new Error(`Unexpected url: ${url}`);
      };

      const pubRes = await publishApprovedDraft({
        draftId: draft.draft_id,
        draftsDir,
        ideasPath,
        analyticsDir,
        tokenPath,
        circuitPath,
        usagePath,
        confirm: true,
        fetchFn: mockFetch,
      });
      assert.strictEqual(pubRes.ok, true);
      assert.strictEqual(pubRes.tweetId, '9100000000000000001');
      assert.strictEqual(refreshCalls, 1);
      assert.strictEqual(postAttempts, 2);

      // 验证正式库、草稿状态与分析库 posts.json 同步落盘
      assert.strictEqual(loadDraft(draftsDir, draft.draft_id).status, 'recorded');
      const ideasAfter = loadIdeas(ideasPath);
      assert.strictEqual(ideasAfter[0].post_count, 1);
      assert.strictEqual(ideasAfter[0].history[0].tweet_id, '9100000000000000001');
      assert.ok(fs.existsSync(path.join(analyticsDir, 'posts.json')));

      // 重复发布同一草稿被拦截
      const dupPub = await publishApprovedDraft({
        draftId: draft.draft_id,
        draftsDir,
        ideasPath,
        analyticsDir,
        tokenPath,
        circuitPath,
        usagePath,
        confirm: true,
        fetchFn: mockFetch,
      });
      assert.strictEqual(dupPub.ok, false);
      assert.strictEqual(dupPub.reason, 'already_recorded');
    } finally {
      if (prevCid === undefined) delete process.env.X_CLIENT_ID;
      else process.env.X_CLIENT_ID = prevCid;
    }
  } finally {
    cleanupTempDir(dir);
  }
});

// 3. 429 熔断、预算超限拦截、结果不明 WAL 对账锁定与可选指标同步
test('M1 风控与采样：429 熔断 / 预算超限 / 网络超时待对账锁定 / sync-x 指标采样', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const draftsDir = path.join(dir, 'drafts');
    const analyticsDir = path.join(dir, 'analytics');
    const tokenPath = path.join(dir, 'x_tokens.json');
    const circuitPath = path.join(dir, 'x_circuit.json');
    const usagePath = path.join(dir, 'x_usage.json');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
    saveXTokens(tokenPath, { access_token: 'valid_token' });

    const { draft } = createDraft(draftsDir, {
      selection: { idea: loadIdeas(ideasPath)[0], mode: 'new', round: 1, angle: '吐槽' },
      candidates: [
        {
          variant: 'original',
          label: '原味',
          text: '测试 429 与预算熔断正文。',
          guardResult: { ok: true, text: '测试 429 与预算熔断正文。', weightedLength: 24 },
        },
      ],
      isSandbox: false,
    });
    approveDraft(draftsDir, draft.draft_id);

    // 预算为 0.01 < 0.015 直接超预算拦截
    const budgetFail = await publishApprovedDraft({
      draftId: draft.draft_id,
      draftsDir,
      ideasPath,
      analyticsDir,
      tokenPath,
      circuitPath,
      usagePath,
      settings: { daily_api_budget_usd: 0.01, estimated_cost_per_post_usd: 0.015 },
      confirm: true,
    });
    assert.strictEqual(budgetFail.ok, false);
    assert.strictEqual(budgetFail.reason, 'X_DAILY_BUDGET_EXCEEDED');

    // 429 限流触发熔断
    const rateFail = await publishApprovedDraft({
      draftId: draft.draft_id,
      draftsDir,
      ideasPath,
      analyticsDir,
      tokenPath,
      circuitPath,
      usagePath,
      confirm: true,
      fetchFn: async () => ({ ok: false, status: 429, text: async () => 'Too Many Requests' }),
    });
    assert.strictEqual(rateFail.ok, false);
    assert.strictEqual(rateFail.reason, 'X_API_RATE_LIMITED');
    assert.strictEqual(isXCircuitOpen(circuitPath).open, true);

    // 熔断期内直接拦截
    const openFail = await publishApprovedDraft({
      draftId: draft.draft_id,
      draftsDir,
      ideasPath,
      analyticsDir,
      tokenPath,
      circuitPath,
      usagePath,
      confirm: true,
    });
    assert.strictEqual(openFail.reason, 'X_API_CIRCUIT_OPEN');
    resetXCircuit(circuitPath);

    // 网络中断导致结果不明 -> 写 uncertain 流水 -> 阻断下一次盲目重发
    const netFail = await publishApprovedDraft({
      draftId: draft.draft_id,
      draftsDir,
      ideasPath,
      analyticsDir,
      tokenPath,
      circuitPath,
      usagePath,
      confirm: true,
      fetchFn: async () => { throw new Error('socket hang up'); },
    });
    assert.strictEqual(netFail.reason, 'X_API_UNCERTAIN_OUTCOME');

    const blockedByReconcile = await publishApprovedDraft({
      draftId: draft.draft_id,
      draftsDir,
      ideasPath,
      analyticsDir,
      tokenPath,
      circuitPath,
      usagePath,
      confirm: true,
    });
    assert.strictEqual(blockedByReconcile.reason, 'pending_reconciliation');

    // syncMetricsFromX 指标采样测试
    const syncRes = await syncMetricsFromX({
      analyticsDir,
      tweetIds: ['9100000000000000001'],
      tokenPath,
      circuitPath,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: '9100000000000000001',
              created_at: '2026-12-25T01:00:00Z',
              text: '已发推文',
              public_metrics: { like_count: 15, reply_count: 3, retweet_count: 2, quote_count: 1, bookmark_count: 8, impression_count: 900 },
              non_public_metrics: { impression_count: 1200, user_profile_clicks: 14 },
            },
          ],
        }),
      }),
    });
    assert.strictEqual(syncRes.ok, true);
    assert.strictEqual(syncRes.synced, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

// 4. 本地放素材 & 选稿工作台（Studio HTTP API 全流程测试）
test('Studio 工作台：上传素材配图 -> 录入观点 -> 生成三版 -> 切换/编辑/批准/预检', async () => {
  const dir = createTempDir();
  const ideasPath = path.join(dir, 'ideas.json');
  const draftsDir = path.join(dir, 'drafts');
  const analyticsDir = path.join(dir, 'analytics');
  const mediaDir = path.join(dir, 'media');
  const previewPath = path.join(dir, 'preview.md');
  const examplesPath = path.join(dir, 'examples.json');
  saveIdeasAtomic(ideasPath, []);

  const server = createStudioServer({
    ideasPath,
    draftsDir,
    analyticsDir,
    mediaDir,
    previewPath,
    examplesPath,
    mockLlm: true,
    disableNotifyNetwork: true,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 页面可访问
    const home = await httpJsonRequest(port, 'GET', '/');
    assert.strictEqual(home.status, 200);
    assert.ok(home.raw.includes('X-Auto-Echo 随手记'));

    // 上传原创截图到 data/media/（并验证非法后缀被拒）
    const fakePngB64 = Buffer.from('fakepngbytes').toString('base64');
    const up = await httpJsonRequest(port, 'POST', '/api/media', {
      filename: 'echo_demo.png',
      dataBase64: `data:image/png;base64,${fakePngB64}`,
    });
    assert.strictEqual(up.status, 200);
    assert.ok(up.body.filename.endsWith('_echo_demo.png'));
    assert.ok(fs.existsSync(path.join(mediaDir, up.body.filename)));

    const badUp = await httpJsonRequest(port, 'POST', '/api/media', {
      filename: 'evil.exe',
      dataBase64: fakePngB64,
    });
    assert.strictEqual(badUp.status, 400);

    // 录入绑定配图的新素材
    const addRes = await httpJsonRequest(port, 'POST', '/api/ideas', {
      idea: '刚给 ECHO 做了个快捷放素材面板，以后灵感来了直接扔进去。',
      category: '开发实录',
      style: '吐槽',
      media: [up.body.filename],
    });
    assert.strictEqual(addRes.status, 200);
    assert.strictEqual(addRes.body.idea.media[0], up.body.filename);

    // 触发生成三版正式候选
    const prepRes = await httpJsonRequest(port, 'POST', '/api/prepare', { mockLlm: true });
    assert.strictEqual(prepRes.status, 200);
    assert.strictEqual(prepRes.body.status, 'prepared');
    const draftId = prepRes.body.draft.draft_id;

    // 切候选 -> 手改 -> 批准 -> 预检
    const sel = await httpJsonRequest(port, 'POST', `/api/drafts/${draftId}/select`, { variant: 'banter' });
    assert.strictEqual(sel.status, 200);
    assert.strictEqual(sel.body.draft.selected_variant, 'banter');

    const app = await httpJsonRequest(port, 'POST', `/api/drafts/${draftId}/approve`, {});
    assert.strictEqual(app.status, 200);
    assert.strictEqual(app.body.draft.status, 'approved');

    const pre = await httpJsonRequest(port, 'POST', `/api/drafts/${draftId}/publish`, { confirm: false });
    assert.strictEqual(pre.status, 200);
    assert.strictEqual(pre.body.preflightOnly, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(dir);
  }
});

async function runAll() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL  ${t.name}`);
      console.error(`      ${err.stack || err.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n[M1 半自动发帖 & Studio] 总计：${passed}/${tests.length} 项测试通过`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

runAll();
