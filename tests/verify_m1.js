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
const { reviewDraftWithGemini } = require('../src/gemini_reviewer');
const { parseTweetUrl } = require('../src/viral_analyzer');
const { getActiveInsights } = require('../src/insights');
const { rewriteIdea } = require('../src/rewriter');
const { buildM3Intelligence } = require('../src/m3_intelligence');
const { extractTryCloudflareUrl } = require('../src/remote');
const { importMetricsFile } = require('../src/analytics');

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

function httpJsonRequest(port, method, reqPath, bodyObj = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const headers = { ...extraHeaders };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data), raw: data });
          } catch (_) {
            resolve({ status: res.statusCode, headers: res.headers, body: null, raw: data });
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
    // 页面与静态资源（桌面 + 手机 PWA 适配）可访问
    const home = await httpJsonRequest(port, 'GET', '/');
    assert.strictEqual(home.status, 200);
    assert.ok(home.raw.includes('viewport-fit=cover'));
    assert.ok(home.raw.includes('mobile-bottom-nav'));
    const css = await httpJsonRequest(port, 'GET', '/styles.css');
    assert.strictEqual(css.status, 200);
    assert.ok(css.raw.includes('@media (max-width: 768px)'));
    const js = await httpJsonRequest(port, 'GET', '/app.js');
    assert.strictEqual(js.status, 200);
    const manifest = await httpJsonRequest(port, 'GET', '/manifest.json');
    assert.strictEqual(manifest.status, 200);
    assert.strictEqual(manifest.body.display, 'standalone');

    // 上传原创截图到 data/media/（并验证缩略图读取与路径穿越拦截）
    const fakePngB64 = Buffer.from('fakepngbytes').toString('base64');
    const up = await httpJsonRequest(port, 'POST', '/api/media', {
      filename: 'echo_demo.png',
      dataBase64: `data:image/png;base64,${fakePngB64}`,
    });
    assert.strictEqual(up.status, 200);
    assert.ok(up.body.filename.endsWith('_echo_demo.png'));
    assert.ok(fs.existsSync(path.join(mediaDir, up.body.filename)));

    const thumb = await httpJsonRequest(port, 'GET', `/api/media/${encodeURIComponent(up.body.filename)}`);
    assert.strictEqual(thumb.status, 200);
    const traversal = await httpJsonRequest(port, 'GET', '/api/media/..%2F..%2F.env');
    assert.strictEqual(traversal.status, 400);

    const badUp = await httpJsonRequest(port, 'POST', '/api/media', {
      filename: 'evil.exe',
      dataBase64: fakePngB64,
    });
    assert.strictEqual(badUp.status, 400);

    // 录入绑定配图的新素材 + 标星切换 + 复盘摘要接口
    const addRes = await httpJsonRequest(port, 'POST', '/api/ideas', {
      idea: '刚给 ECHO 做了个快捷放素材面板，以后灵感来了直接扔进去。',
      category: '开发实录',
      style: '吐槽',
      media: [up.body.filename],
    });
    assert.strictEqual(addRes.status, 200);
    assert.strictEqual(addRes.body.idea.media[0], up.body.filename);

    const starRes = await httpJsonRequest(port, 'POST', `/api/ideas/${addRes.body.idea.id}/star`, {});
    assert.strictEqual(starRes.status, 200);
    assert.strictEqual(starRes.body.idea.starred, true);

    const summaryRes = await httpJsonRequest(port, 'GET', '/api/analytics/summary');
    assert.strictEqual(summaryRes.status, 200);
    assert.ok(summaryRes.body.report && summaryRes.body.report.report_week);

    // 录入第二条素材，验证手动指定 ideaId 直接为指定素材出三版，并支持编辑与删除
    const addRes2 = await httpJsonRequest(port, 'POST', '/api/ideas', {
      idea: '第二条素材：手动点哪条就给哪条出三版。',
      category: '日常吐槽',
      style: '吐槽',
    });
    assert.strictEqual(addRes2.status, 200);
    const secondId = addRes2.body.idea.id;

    const editIdeaRes = await httpJsonRequest(port, 'POST', `/api/ideas/${secondId}/update`, {
      idea: '第二条素材（已编辑）：点哪条就给哪条出三版。',
      category: '开发实录',
      status: 'pending',
    });
    assert.strictEqual(editIdeaRes.status, 200);
    assert.strictEqual(editIdeaRes.body.idea.category, '开发实录');

    // 指定 secondId 出三版（跳过排在前面的第一条）
    const prepTargeted = await httpJsonRequest(port, 'POST', '/api/prepare', {
      ideaId: secondId,
      mockLlm: true,
    });
    assert.strictEqual(prepTargeted.status, 200);
    assert.strictEqual(prepTargeted.body.status, 'prepared');
    assert.strictEqual(prepTargeted.body.draft.idea_id, secondId);

    // 触发自动抽第一条出三版
    const prepRes = await httpJsonRequest(port, 'POST', '/api/prepare', { mockLlm: true });
    assert.strictEqual(prepRes.status, 200);
    assert.strictEqual(prepRes.body.status, 'prepared');
    const draftId = prepRes.body.draft.draft_id;

    // 删除未发过的第二条素材
    const delRes = await httpJsonRequest(port, 'POST', `/api/ideas/${secondId}/delete`, {});
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.action, 'deleted');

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

// 5. 局域网账号密码登录（首次初始化 + scrypt + 30天 HttpOnly Cookie + 退出重登）与 Gemini 交叉审稿
test('Studio 账号登录与 Gemini 交叉审稿：setup/login/cookie/logout + Gemini API 审稿 GPT 稿件', async () => {
  const dir = createTempDir();
  const ideasPath = path.join(dir, 'ideas.json');
  const draftsDir = path.join(dir, 'drafts');
  const authPath = path.join(dir, 'studio_auth.json');
  saveIdeasAtomic(ideasPath, [
    {
      id: 'idea_g1',
      status: 'pending',
      priority: 1,
      category: '踩坑避雷',
      style: '吐槽',
      idea: '写 C 语言指针写崩溃了，让 GPT 和 Gemini 改 ECHO 又互相覆盖。',
      facts: ['在学 C 语言指针', '俩 AI 同时改了代码'],
      max_recycles: 3,
      cooldown_hours: 168,
      post_count: 0,
      last_posted_at: null,
      history: [],
    },
  ]);

  let sawApiKeyHeader = false;
  let sawKeyInUrl = false;
  const mockGeminiFetch = async (url, init) => {
    if (String(url).includes('test-gemini-secret')) sawKeyInUrl = true;
    if (init && init.headers && init.headers['x-goog-api-key'] === 'test-gemini-secret') {
      sawApiKeyHeader = true;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    pass: true,
                    recommended_variant: 'banter',
                    verdict: '吐槽版够毒舌且贴合大一大学牲人设，未编造事实。',
                    variant_notes: [
                      { variant: 'original', score: 8, comment: '直白稳妥' },
                      { variant: 'banter', score: 9, comment: '反差感和补刀最到位' },
                      { variant: 'technical', score: 8, comment: '边界清楚' },
                    ],
                    risks: [],
                    suggestions: ['发之前顺手把本地路径遮一下'],
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  const prevGemKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-secret';

  const server = createStudioServer({
    ideasPath,
    draftsDir,
    analyticsDir: path.join(dir, 'analytics'),
    mediaDir: path.join(dir, 'media'),
    authPath,
    lan: true,
    mockLlm: true,
    geminiFetchFn: mockGeminiFetch,
    disableNotifyNetwork: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 首次启动未设账号：needsSetup=true，/api/state 返回 401
    const st0 = await httpJsonRequest(port, 'GET', '/api/auth/status');
    assert.strictEqual(st0.status, 200);
    assert.strictEqual(st0.body.needsSetup, true);
    assert.strictEqual(st0.body.authenticated, false);

    const unauth = await httpJsonRequest(port, 'GET', '/api/state');
    assert.strictEqual(unauth.status, 401);

    // 首次设置账号密码 -> 自动签发 30 天 HttpOnly Cookie
    const setupRes = await httpJsonRequest(port, 'POST', '/api/auth/setup', {
      username: 'echo',
      password: 'my_strong_pass_123',
    });
    assert.strictEqual(setupRes.status, 200);
    const setCookie = (setupRes.headers['set-cookie'] || [])[0] || '';
    assert.ok(setCookie.includes('echo_session=') && setCookie.includes('HttpOnly'));
    const cookieHeader = setCookie.split(';')[0];

    // 禁止重复 setup
    const setupAgain = await httpJsonRequest(port, 'POST', '/api/auth/setup', {
      username: 'hacker',
      password: '123456',
    });
    assert.strictEqual(setupAgain.status, 400);

    // 带 Cookie 访问成功
    const okState = await httpJsonRequest(port, 'GET', '/api/state', null, { Cookie: cookieHeader });
    assert.strictEqual(okState.status, 200);
    assert.strictEqual(okState.body.username, 'echo');

    // 错密码登录 401，正确密码登录 200
    const badLogin = await httpJsonRequest(port, 'POST', '/api/auth/login', {
      username: 'echo',
      password: 'wrong_password',
    });
    assert.strictEqual(badLogin.status, 401);

    const goodLogin = await httpJsonRequest(port, 'POST', '/api/auth/login', {
      username: 'echo',
      password: 'my_strong_pass_123',
    });
    assert.strictEqual(goodLogin.status, 200);
    const freshCookie = ((goodLogin.headers['set-cookie'] || [])[0] || '').split(';')[0];

    // 生成正式三版候选并触发 Gemini 交叉审稿
    const prep = await httpJsonRequest(port, 'POST', '/api/prepare', { mockLlm: true }, { Cookie: freshCookie });
    assert.strictEqual(prep.status, 200);
    const draftId = prep.body.draft.draft_id;
    assert.ok(prep.body.draft.gemini_review && prep.body.draft.gemini_review.recommended_variant === 'banter');
    assert.strictEqual(sawApiKeyHeader, true, 'Gemini API Key 必须通过请求头传递');
    assert.strictEqual(sawKeyInUrl, false, 'Gemini API Key 绝不能拼在 URL 中');

    // 手动单独再触发一次 Gemini 审稿接口
    const reRev = await httpJsonRequest(
      port,
      'POST',
      `/api/drafts/${encodeURIComponent(draftId)}/gemini-review`,
      {},
      { Cookie: freshCookie }
    );
    assert.strictEqual(reRev.status, 200);
    assert.strictEqual(reRev.body.review.ok, true);
    assert.strictEqual(reRev.body.review.recommended_variant, 'banter');

    // 直接单元测试未配置 key 时优雅跳过
    delete process.env.GEMINI_API_KEY;
    const skipped = await reviewDraftWithGemini(prep.body.draft, null, { apiKey: '' });
    assert.strictEqual(skipped.ok, false);
    assert.strictEqual(skipped.skipped, true);
  } finally {
    if (prevGemKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemKey;
    await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(dir);
  }
});

// 6. 高流量爆款拆解（支持直接填 X 链接）+ 自动吸取经验并注入下轮写稿
test('爆款分析：填 X 帖子链接自动拉取 -> Gemini 拆解 -> 自动吸取经验并生效于下轮写作', async () => {
  const dir = createTempDir();
  const ideasPath = path.join(dir, 'ideas.json');
  const analyticsDir = path.join(dir, 'analytics');
  saveIdeasAtomic(ideasPath, []);

  // 校验 URL 解析
  assert.strictEqual(
    parseTweetUrl('https://x.com/indiedev/status/1900000000000000123?s=20').tweetId,
    '1900000000000000123'
  );
  assert.strictEqual(parseTweetUrl('https://example.com/not-x'), null);

  let oembedCalled = false;
  let geminiViralCalled = false;
  const mockViralFetch = async (url) => {
    if (String(url).startsWith('https://publish.twitter.com/oembed')) {
      oembedCalled = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          author_name: 'Indie Dev',
          html: '<blockquote class="twitter-tweet"><p lang="zh">本来想写个工具省时间，结果折腾了三天配置，最后发现手写只要十分钟🙃</p></blockquote>',
        }),
      };
    }
    if (String(url).startsWith('https://api.fxtwitter.com/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tweet: {
            text: '本来想写个工具省时间，结果折腾了三天配置，最后发现手写只要十分钟🙃',
            views: 82000,
            likes: 1900,
            bookmarks: 1100,
            retweets: 320,
          },
        }),
      };
    }
    if (String(url).includes('generativelanguage.googleapis.com')) {
      geminiViralCalled = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      hook_pattern: '先抛省时间预期再立刻翻车反差',
                      structure_formula: '合理动机 -> 荒诞耗时 -> 一句反转自嘲收尾',
                      share_trigger: '戳中所有折腾工具的开发者共鸣，引发转发和评论接梗',
                      transferable_rule: '写折腾吐槽时用“本来想省事 -> 结果反而更累”强反差一句直出，结尾留冷幽默不升华。',
                      metric: 'reposts_per_1000',
                      recommended_scope: '日常吐槽',
                      caveat: '仅适用于真实踩坑自嘲，不可虚构耗时。',
                      adapted_angle_for_echo: '（示例）套用到做桌宠监督学习结果好几天没学习的真实日常。',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    }
    throw new Error(`Unexpected viral fetch URL: ${url}`);
  };

  const prevGemKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-viral-gemini-key';

  const server = createStudioServer({
    ideasPath,
    draftsDir: path.join(dir, 'drafts'),
    analyticsDir,
    mediaDir: path.join(dir, 'media'),
    viralFetchFn: mockViralFetch,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 仅传 X 链接（不填正文），自动通过 oEmbed 拉正文 + Gemini 拆解 + 自动批准吸取经验
    const res = await httpJsonRequest(port, 'POST', '/api/viral/analyze', {
      url: 'https://x.com/indiedev/status/1900000000000000123',
      category: '日常吐槽',
      impressions: 82000,
      bookmarks: 1100,
      autoApprove: true,
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(oembedCalled, true, '仅填链接时应自动调用官方 oEmbed 拉取正文');
    assert.strictEqual(geminiViralCalled, true, '应调用 Gemini 拆解爆款结构');
    assert.strictEqual(res.body.study.source_url, 'https://x.com/indiedev/status/1900000000000000123');
    assert.strictEqual(res.body.insight.status, 'approved');

    // 验证拆解列表可查
    const listRes = await httpJsonRequest(port, 'GET', '/api/viral/studies');
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.body.studies.length, 1);

    // 验证吸取的经验立即生效于下一轮同分类写稿提示词！
    const activeInsights = getActiveInsights({
      insightsPath: path.join(analyticsDir, 'insights.json'),
      scope: '日常吐槽',
    });
    assert.strictEqual(activeInsights.length, 1);

    const rewritten = await rewriteIdea(
      {
        idea: { id: 'i_next', category: '日常吐槽', style: '吐槽', idea: '本来想写个脚本自动整理笔记，结果写了半宿正则。' },
        mode: 'new',
        angle: '吐槽',
        round: 1,
      },
      { mockLlm: true, activeInsights }
    );
    assert.ok(rewritten.userPrompt.includes(res.body.insight.id));
    assert.deepStrictEqual(rewritten.appliedInsightIds, [res.body.insight.id]);
  } finally {
    if (prevGemKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemKey;
    await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(dir);
  }
});

// 7. 公网安全加固（禁外网抢注 setup + 5次错密码 429 限流 + HTTPS Secure Cookie）& M3 智能数据分析
test('公网安全与 M3 深度分析：禁远程初始化/429防爆破/Secure Cookie + 跨周期验证/风格画像/选题建议', async () => {
  const dir = createTempDir();
  const ideasPath = path.join(dir, 'ideas.json');
  const draftsDir = path.join(dir, 'drafts');
  const analyticsDir = path.join(dir, 'analytics');
  const authPath = path.join(dir, 'studio_auth.json');

  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
  importMetricsFile(path.join(ROOT_DIR, 'tests', 'fixtures', 'metrics.csv'), {
    sandbox: false,
    confirm: true,
    analyticsDir,
    ideasPath: path.join(dir, 'unused_ideas.json'),
  });

  // 制造几条正式选稿记录供 M3 风格偏好分析
  const { draft: d1 } = createDraft(draftsDir, {
    selection: { idea: loadIdeas(ideasPath)[0], mode: 'new', round: 1, angle: '吐槽' },
    candidates: [
      { variant: 'banter', label: '吐槽', text: '吐槽测试1', guardResult: { ok: true, text: '吐槽测试1', weightedLength: 10 } },
    ],
    isSandbox: false,
  });
  editDraft(draftsDir, d1.draft_id, '作者手改过的吐槽测试1');
  approveDraft(draftsDir, d1.draft_id);

  assert.strictEqual(
    extractTryCloudflareUrl('INFO | https://echo-demo-123.trycloudflare.com | ready'),
    'https://echo-demo-123.trycloudflare.com'
  );

  const server = createStudioServer({
    ideasPath,
    draftsDir,
    analyticsDir,
    mediaDir: path.join(dir, 'media'),
    authPath,
    lan: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. 禁止来自 Cloudflare/代理头的外网首次抢注 /api/auth/setup
    const remoteSetup = await httpJsonRequest(
      port,
      'POST',
      '/api/auth/setup',
      { username: 'attacker', password: 'evilpassword' },
      { 'CF-Connecting-IP': '203.0.113.9' }
    );
    assert.strictEqual(remoteSetup.status, 403, '外网请求绝不能触发首次账号初始化');
    assert.strictEqual(remoteSetup.headers['x-frame-options'], 'DENY');
    assert.strictEqual(remoteSetup.headers['x-robots-tag'], 'noindex, nofollow');

    // 2. 本机完成初始化
    const localSetup = await httpJsonRequest(port, 'POST', '/api/auth/setup', {
      username: 'echo',
      password: 'correct_pass_99',
    });
    assert.strictEqual(localSetup.status, 200);

    // 3. 模拟某外网 IP 连续 5 次输错密码 -> 第 6 次触发 429 防爆破限流
    for (let i = 0; i < 5; i += 1) {
      const bad = await httpJsonRequest(
        port,
        'POST',
        '/api/auth/login',
        { username: 'echo', password: `wrong_${i}` },
        { 'CF-Connecting-IP': '198.51.100.77' }
      );
      assert.strictEqual(bad.status, 401);
    }
    const throttled = await httpJsonRequest(
      port,
      'POST',
      '/api/auth/login',
      { username: 'echo', password: 'correct_pass_99' },
      { 'CF-Connecting-IP': '198.51.100.77' }
    );
    assert.strictEqual(throttled.status, 429, '连续失败 5 次后必须触发 429 限流');

    // 4. 正常 IP 经 HTTPS 代理登录自动带 Secure Cookie
    const httpsLogin = await httpJsonRequest(
      port,
      'POST',
      '/api/auth/login',
      { username: 'echo', password: 'correct_pass_99' },
      { 'CF-Connecting-IP': '198.51.100.88', 'X-Forwarded-Proto': 'https' }
    );
    assert.strictEqual(httpsLogin.status, 200);
    const cookieStr = (httpsLogin.headers['set-cookie'] || [])[0] || '';
    assert.ok(cookieStr.includes('Secure') && cookieStr.includes('HttpOnly'));
    const cookieHeader = cookieStr.split(';')[0];

    // 5. 测试 /api/analytics/m3 端点与本地 M3 引擎输出
    const m3Api = await httpJsonRequest(port, 'GET', '/api/analytics/m3', null, { Cookie: cookieHeader });
    assert.strictEqual(m3Api.status, 200);
    assert.ok(m3Api.body.m3.style_profile.preferred_variant === 'banter');
    assert.strictEqual(m3Api.body.m3.style_profile.hand_edit_rate, 1);

    const m3Direct = buildM3Intelligence({
      analyticsDir,
      ideasPath,
      draftsDir,
      asOf: '2026-12-25T12:00:00+08:00',
    });
    assert.ok(m3Direct.cross_period.by_category.length > 0, '应输出跨周期分类验证');
    assert.ok(m3Direct.topic_recommendations.recommended_queue.length >= 2, '应输出下周优先选题队列');
    assert.ok(m3Direct.topic_recommendations.experiment_proposal.primary_metric === 'bookmarks_per_1000');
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
