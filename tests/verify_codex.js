'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 默认强制断网桩：确保 Codex 失败绝不回退到付费 HTTP API
let fetchCallCount = 0;
globalThis.fetch = async (url) => {
  fetchCallCount += 1;
  throw new Error(`测试禁止回退到付费网络请求：${url}`);
};

const {
  execCodex,
  checkCodexEnvironment,
  isCircuitOpen,
  resetQuotaCircuit,
  buildCodexEnv,
} = require('../src/codex');
const { resolveLlmProvider, rewriteIdea } = require('../src/rewriter');
const { runPipeline, parseArgs } = require('../src/run');
const { importMetricsFile, generateReportsWithCodex } = require('../src/analytics');
const { loadInsights } = require('../src/insights');
const { sha256File } = require('../src/store');

const ROOT_DIR = path.resolve(__dirname, '..');
const FIXTURE_CSV = path.join(ROOT_DIR, 'tests', 'fixtures', 'metrics.csv');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-auto-echo-codex-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 生成一个本地可执行的伪 Codex CLI 脚本，用于真实测试 child_process.spawn + stdin + 参数校验
function createFakeCodexScript(dir) {
  const scriptPath = path.join(dir, 'fake_codex_cli.js');
  const code = `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE || 'candidates';

if (args[0] === '--version') {
  console.log('codex-cli 0.99.0-test');
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  if (mode === 'logged_out') {
    console.error('Not logged in');
    process.exit(1);
  }
  console.log('Logged in using ChatGPT');
  process.exit(0);
}

if (args[0] !== 'exec') {
  console.error('Unexpected subcommand: ' + args[0]);
  process.exit(2);
}

// 校验 ChatGPT 订阅模式下绝不能注入 OPENAI_API_KEY
if (process.env.OPENAI_API_KEY) {
  console.error('OPENAI_API_KEY leaked into child env!');
  process.exit(3);
}

// 校验强制只读沙盒与 stdin '-' 参数
const sandboxIdx = args.indexOf('--sandbox');
if (sandboxIdx < 0 || args[sandboxIdx + 1] !== 'read-only') {
  console.error('Missing --sandbox read-only');
  process.exit(4);
}
if (!args.includes('-')) {
  console.error('Missing stdin "-" argument');
  process.exit(5);
}

const outIdx = args.indexOf('--output-last-message');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const schemaIdx = args.indexOf('--output-schema');
const schemaFile = schemaIdx >= 0 ? args[schemaIdx + 1] : null;

let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdinBuf += chunk; });
process.stdin.on('end', () => {
  if (!stdinBuf.trim()) {
    console.error('Empty stdin prompt');
    process.exit(6);
  }

  if (mode === 'slow') {
    setTimeout(() => {
      if (outFile) fs.writeFileSync(outFile, JSON.stringify({ ok: true }), 'utf8');
      process.exit(0);
    }, 5000);
    return;
  }

  if (mode === 'hold_short') {
    setTimeout(() => {
      if (outFile) {
        fs.writeFileSync(outFile, JSON.stringify({
          needs_material: false,
          incremental_summary: '并发测试',
          candidates: [
            { variant: 'original', label: '原味', hook: '直给', format: '纯文字', text: '并发测试通过正文内容。' }
          ],
          review_notes: []
        }), 'utf8');
      }
      process.exit(0);
    }, 350);
    return;
  }

  if (mode === 'quota_error') {
    console.error('Error: You have hit your ChatGPT usage limit (429). Try again in 3 hours.');
    process.exit(1);
  }

  if (mode === 'weekly') {
    if (!schemaFile || !schemaFile.endsWith('weekly_analysis.schema.json')) {
      console.error('Expected weekly_analysis.schema.json');
      process.exit(7);
    }
    const payload = {
      summary: '本周开发实录表现最稳，12条中3条达到3倍曝光基准且收藏率领先。',
      attribution_notes: [
        '观察：开发实录的先放效果录屏帖普遍高于纯文字帖。',
        '猜测：直观画面降低了陌生人理解门槛，但样本仍需继续积累。'
      ],
      proposed_insights: [
        {
          scope: '开发实录',
          hypothesis: '开发实录优先放实机演示再讲改动点，有助于提升收藏率',
          metric: 'bookmarks_per_1000',
          evidence_post_ids: ['9000000000000000012', '9000000000000000015', '9000000000000000019'],
          counterexamples: ['9000000000000000022']
        },
        {
          scope: '开发实录',
          hypothesis: '这条引用了不存在的幻觉帖子ID，应被本地代码自动过滤',
          metric: 'bookmarks_per_1000',
          evidence_post_ids: ['9999999999999999999'],
          counterexamples: []
        }
      ],
      next_week_experiments: [
        '在开发实录分类内交替测试“先放效果”与“先讲翻车”，固定主指标为 bookmarks_per_1000。'
      ],
      risks: [
        '缺少单帖关注归因数据，不可将主页访问直接等同于涨粉。'
      ]
    };
    if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload), 'utf8');
    else console.log(JSON.stringify(payload));
    process.exit(0);
  }

  // 默认 candidates 结构化三版输出
  const payload = {
    needs_material: false,
    incremental_summary: 'Codex 只读沙盒生成三版候选',
    candidates: [
      {
        variant: 'original',
        label: '原味',
        hook: '痛点直给',
        format: '纯文字',
        text: '让 GPT 和 Gemini 同时改 Project ECHO 同一份状态代码真会互相覆盖，我现在只让 GPT 定架构修报错，Gemini 读全仓库改 UI。'
      },
      {
        variant: 'banter',
        label: '吐槽',
        hook: '自嘲',
        format: '纯文字',
        text: '本来找俩 AI 一起写 ECHO 是想偷懒，结果接口没钉死俩人互相覆盖，最后我成了项目经理🙃'
      },
      {
        variant: 'technical',
        label: '技术',
        hook: '边界清单',
        format: '纯文字',
        text: '多模型协作防覆盖两条铁律：先钉死状态接口，再按职责拆目录。GPT 管架构和报错，Gemini 管全仓 UI 改动。'
      }
    ],
    review_notes: ['Codex 已按只读沙盒与 stdin 输入生成三版候选，请作者选稿确认。']
  };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload), 'utf8');
  else console.log(JSON.stringify(payload));
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

// 1. 环境变量隔离 & 沙盒强校验
test('codex：ChatGPT 订阅模式自动清除 OPENAI_API_KEY，拒绝非 read-only 沙盒', async () => {
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-should-never-leak';
  try {
    const childEnv = buildCodexEnv({ auth_mode: 'chatgpt' });
    assert.strictEqual(childEnv.OPENAI_API_KEY, undefined, '订阅模式必须剥离 OPENAI_API_KEY');
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }

  await assert.rejects(
    () =>
      execCodex({
        prompt: 'hello',
        codexConfig: { sandbox: 'workspace-write' },
      }),
    (err) => err && err.code === 'CODEX_SANDBOX_VIOLATION'
  );
});

// 2. 真实 child_process.spawn + stdin + 只读沙盒 + 结构化三版输出 + 正式库 SHA-256 不可变
test('codex E2E：通过 spawn + stdin 生成原味/吐槽/技术三版，正式库 SHA-256 不变', async () => {
  const dir = createTempDir();
  const prevMode = process.env.FAKE_CODEX_MODE;
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.FAKE_CODEX_MODE = 'candidates';
  process.env.OPENAI_API_KEY = 'sk-fake-key-must-be-stripped';
  fetchCallCount = 0;

  try {
    const fakeCli = createFakeCodexScript(dir);
    const ideasPath = path.join(dir, 'ideas.json');
    const sandboxDir = path.join(dir, 'sandbox');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');
    const circuitPath = path.join(dir, 'codex_circuit.json');
    const lockDir = path.join(dir, 'locks');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
    const shaBefore = sha256File(ideasPath);

    const res = await runPipeline({
      dryRun: true,
      provider: 'codex',
      ideasPath,
      sandboxDir,
      previewPath,
      errorLogPath,
      circuitPath,
      lockDir,
      codexConfig: {
        bin: process.execPath,
        prefixArgs: [fakeCli],
        auth_mode: 'chatgpt',
        sandbox: 'read-only',
        timeout_ms: 10000,
        max_concurrency: 1,
      },
    });

    assert.strictEqual(res.status, 'published', `预期发布到沙盒预览，实际：${res.status} ${res.error || ''}`);
    assert.strictEqual(res.candidates.length, 3);
    assert.deepStrictEqual(
      res.candidates.map((c) => c.variant),
      ['original', 'banter', 'technical']
    );
    assert.strictEqual(sha256File(ideasPath), shaBefore, '干跑绝不能修改正式库');
    assert.strictEqual(fetchCallCount, 0, 'Codex 模式绝不能调用 HTTP fetch');
    const preview = fs.readFileSync(previewPath, 'utf8');
    assert.ok(preview.includes('codex-cli'));
    assert.ok(preview.includes('原味') && preview.includes('吐槽') && preview.includes('技术'));
  } finally {
    if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = prevMode;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    cleanupTempDir(dir);
  }
});

// 3. 超时强杀与并发限制（max_concurrency=1）
test('codex 风控：超时强杀子进程（CODEX_TIMEOUT）与并发上限拦截（CODEX_CONCURRENCY_LIMIT）', async () => {
  const dir = createTempDir();
  const prevMode = process.env.FAKE_CODEX_MODE;
  fetchCallCount = 0;

  try {
    const fakeCli = createFakeCodexScript(dir);
    const circuitPath = path.join(dir, 'codex_circuit.json');
    const lockDir = path.join(dir, 'locks');

    // 超时测试
    process.env.FAKE_CODEX_MODE = 'slow';
    await assert.rejects(
      () =>
        execCodex({
          prompt: 'timeout test prompt',
          circuitPath,
          lockDir,
          codexConfig: {
            bin: process.execPath,
            prefixArgs: [fakeCli],
            timeout_ms: 250,
            max_concurrency: 1,
          },
        }),
      (err) => err && err.code === 'CODEX_TIMEOUT'
    );

    // 并发上限测试（同时发起两个，第二个立即触发 CODEX_CONCURRENCY_LIMIT）
    process.env.FAKE_CODEX_MODE = 'hold_short';
    const firstPromise = execCodex({
      prompt: 'first concurrent call',
      circuitPath,
      lockDir,
      codexConfig: {
        bin: process.execPath,
        prefixArgs: [fakeCli],
        timeout_ms: 5000,
        max_concurrency: 1,
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    await assert.rejects(
      () =>
        execCodex({
          prompt: 'second concurrent call',
          circuitPath,
          lockDir,
          codexConfig: {
            bin: process.execPath,
            prefixArgs: [fakeCli],
            timeout_ms: 5000,
            max_concurrency: 1,
          },
        }),
      (err) => err && err.code === 'CODEX_CONCURRENCY_LIMIT'
    );
    const firstRes = await firstPromise;
    assert.strictEqual(firstRes.parsed.candidates.length, 1);
    assert.strictEqual(fetchCallCount, 0, '超时或并发受限绝不回退付费 API');
  } finally {
    if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = prevMode;
    cleanupTempDir(dir);
  }
});

// 4. 额度耗尽熔断 + 冷却期内直接拒绝 + 严禁自动切换到付费 API
test('codex 熔断：额度耗尽立即熔断落盘，冷却期内直接拦截，严禁回退付费 API', async () => {
  const dir = createTempDir();
  const prevMode = process.env.FAKE_CODEX_MODE;
  process.env.FAKE_CODEX_MODE = 'quota_error';
  fetchCallCount = 0;

  try {
    const fakeCli = createFakeCodexScript(dir);
    const ideasPath = path.join(dir, 'ideas.json');
    const sandboxDir = path.join(dir, 'sandbox');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');
    const circuitPath = path.join(dir, 'codex_circuit.json');
    const lockDir = path.join(dir, 'locks');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
    const now = new Date('2026-12-25T10:00:00Z');

    // 第 1 次：触发额度耗尽并打开熔断器
    const res1 = await runPipeline({
      dryRun: true,
      provider: 'codex',
      now,
      ideasPath,
      sandboxDir,
      previewPath,
      errorLogPath,
      circuitPath,
      lockDir,
      codexConfig: {
        bin: process.execPath,
        prefixArgs: [fakeCli],
        quota_cooldown_minutes: 180,
      },
    });
    assert.strictEqual(res1.status, 'error');
    assert.strictEqual(res1.reason, 'CODEX_QUOTA_EXHAUSTED');
    assert.strictEqual(isCircuitOpen(circuitPath, now).open, true);
    assert.strictEqual(fetchCallCount, 0, '额度耗尽后绝不允许自动回退付费 API');

    // 第 2 次（冷却期内）：直接熔断拦截，不启动子进程
    const res2 = await runPipeline({
      dryRun: true,
      provider: 'codex',
      now: new Date(now.getTime() + 10 * 60 * 1000),
      ideasPath,
      sandboxDir,
      previewPath,
      errorLogPath,
      circuitPath,
      lockDir,
      codexConfig: {
        bin: process.execPath,
        prefixArgs: [fakeCli],
      },
    });
    assert.strictEqual(res2.status, 'error');
    assert.strictEqual(res2.reason, 'CODEX_QUOTA_CIRCUIT_OPEN');
    assert.strictEqual(fetchCallCount, 0);

    // 手动重置熔断器后恢复
    assert.strictEqual(resetQuotaCircuit(circuitPath), true);
    assert.strictEqual(isCircuitOpen(circuitPath, now).open, false);
  } finally {
    if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = prevMode;
    cleanupTempDir(dir);
  }
});

// 5. 多 Provider 配置切换（codex / openai-compatible / mock）与 CLI 参数校验
test('provider 切换：支持 codex / openai-compatible / mock 切换且拒绝非法 provider', async () => {
  assert.strictEqual(resolveLlmProvider({ mockLlm: true }, { llm: { provider: 'codex' } }), 'mock');
  assert.strictEqual(resolveLlmProvider({}, { llm: { provider: 'codex' } }), 'codex');
  assert.strictEqual(
    resolveLlmProvider({}, { llm: { provider: 'openai-compatible' } }),
    'openai-compatible'
  );
  assert.strictEqual(
    resolveLlmProvider({ provider: 'openai-compatible' }, { llm: { provider: 'codex' } }),
    'openai-compatible'
  );
  assert.throws(() => parseArgs(['--provider', 'unknown_model']), /--provider 仅支持/);

  // 验证 openai-compatible 模式仍完整保留（用本地内存桩验证，无真实外网）
  const origFetch = globalThis.fetch;
  const prevUrl = process.env.LLM_BASE_URL;
  const prevKey = process.env.LLM_API_KEY;
  const prevModel = process.env.LLM_MODEL;
  process.env.LLM_BASE_URL = 'https://local.stub/chat/completions';
  process.env.LLM_API_KEY = 'test-local-stub-key';
  process.env.LLM_MODEL = 'stub-model';
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              candidates: [
                { variant: 'original', label: '原味', hook: '直给', format: '纯文字', text: 'OpenAI 兼容模式仍可用。' },
              ],
              review_notes: [],
            }),
          },
        },
      ],
    }),
  });
  try {
    const res = await rewriteIdea(
      { idea: { id: 'i1', idea: '测试兼容模式' }, mode: 'new', angle: '原味', round: 1 },
      { provider: 'openai-compatible' }
    );
    assert.strictEqual(res.provider, 'stub-model');
    assert.strictEqual(res.candidates[0].text, 'OpenAI 兼容模式仍可用。');
  } finally {
    globalThis.fetch = origFetch;
    if (prevUrl === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = prevKey;
    if (prevModel === undefined) delete process.env.LLM_MODEL;
    else process.env.LLM_MODEL = prevModel;
  }
});

// 6. 每周 Codex 只读分析真实运营数据：提炼待审经验、过滤幻觉 ID、异常时保留本地周报
test('weekly analytics + codex：提炼 proposed 经验、过滤幻觉 ID，熔断时仍产出本地周报', async () => {
  const dir = createTempDir();
  const prevMode = process.env.FAKE_CODEX_MODE;
  fetchCallCount = 0;

  try {
    const fakeCli = createFakeCodexScript(dir);
    const analyticsDir = path.join(dir, 'sandbox_analytics');
    const reportsDir = path.join(dir, 'sandbox_reports');
    const circuitPath = path.join(dir, 'codex_circuit.json');
    const lockDir = path.join(dir, 'locks');

    importMetricsFile(FIXTURE_CSV, { sandbox: true, analyticsDir });

    // 正常 Codex 周报归因
    process.env.FAKE_CODEX_MODE = 'weekly';
    const rep = await generateReportsWithCodex({
      sandbox: true,
      asOf: '2026-12-25T12:00:00+08:00',
      analyticsDir,
      reportsDir,
      circuitPath,
      lockDir,
      codexConfig: {
        bin: process.execPath,
        prefixArgs: [fakeCli],
        sandbox: 'read-only',
        timeout_ms: 10000,
      },
    });

    assert.strictEqual(rep.codexAnalysis.ok, true);
    // 2 条返回中，仅 1 条引用了真实存在的 post_id，另一条幻觉 ID 已被自动剔除！
    assert.strictEqual(rep.codexAnalysis.accepted_insights.length, 1);
    assert.strictEqual(rep.codexAnalysis.accepted_insights[0].status, 'proposed');
    assert.ok(rep.markdown.includes('## 6. Codex 深度归因与内容创作经验提炼'));
    assert.ok(rep.markdown.includes('开发实录优先放实机演示再讲改动点'));
    const allInsights = loadInsights(rep.insightsPath);
    assert.ok(allInsights.some((i) => i.source === 'codex-weekly-analysis' && i.status === 'proposed'));

    // 额度熔断时：Codex 分析失败但不破坏本地确定性周报，且不回退付费 API
    process.env.FAKE_CODEX_MODE = 'quota_error';
    const repFail = await generateReportsWithCodex({
      sandbox: true,
      asOf: '2026-12-25T12:00:00+08:00',
      analyticsDir,
      reportsDir,
      circuitPath,
      lockDir,
      codexConfig: {
        bin: process.execPath,
        prefixArgs: [fakeCli],
        sandbox: 'read-only',
      },
    });
    assert.strictEqual(repFail.codexAnalysis.ok, false);
    assert.strictEqual(repFail.codexAnalysis.code, 'CODEX_QUOTA_EXHAUSTED');
    assert.ok(fs.existsSync(repFail.mdPath) && fs.existsSync(repFail.htmlPath));
    assert.ok(repFail.markdown.includes('未回退付费 API'));
    assert.strictEqual(fetchCallCount, 0);
  } finally {
    if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = prevMode;
    cleanupTempDir(dir);
  }
});

// 7. 本地 Codex CLI 安装与登录状态检测
test('codex check：准确识别 ChatGPT 已登录、未登录与未安装状态', async () => {
  const dir = createTempDir();
  const prevMode = process.env.FAKE_CODEX_MODE;
  try {
    const fakeCli = createFakeCodexScript(dir);
    const circuitPath = path.join(dir, 'codex_circuit.json');

    process.env.FAKE_CODEX_MODE = 'candidates';
    const okStatus = await checkCodexEnvironment({
      circuitPath,
      codexConfig: { bin: process.execPath, prefixArgs: [fakeCli] },
    });
    assert.strictEqual(okStatus.installed, true);
    assert.strictEqual(okStatus.loggedIn, true);
    assert.strictEqual(okStatus.authType, 'chatgpt');
    assert.strictEqual(okStatus.ok, true);

    process.env.FAKE_CODEX_MODE = 'logged_out';
    const outStatus = await checkCodexEnvironment({
      circuitPath,
      codexConfig: { bin: process.execPath, prefixArgs: [fakeCli] },
    });
    assert.strictEqual(outStatus.installed, true);
    assert.strictEqual(outStatus.loggedIn, false);
    assert.strictEqual(outStatus.ok, false);

    const missingStatus = await checkCodexEnvironment({
      circuitPath,
      codexConfig: { bin: path.join(dir, 'nonexistent_codex.exe') },
    });
    assert.strictEqual(missingStatus.installed, false);
    assert.strictEqual(missingStatus.ok, false);
  } finally {
    if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = prevMode;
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
  console.log(`\n[Codex CLI 集成] 总计：${passed}/${tests.length} 项测试通过`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

runAll();
