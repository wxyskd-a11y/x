'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { RECYCLE_ANGLES, selectNextIdea } = require('../src/selector');
const {
  getWeightedLength,
  computeBigramJaccard,
  applyGuardrails,
} = require('../src/guardrails');
const {
  loadIdeas,
  loadSettings,
  saveIdeasAtomic,
  recordPublished,
} = require('../src/store');
const { runPipeline } = require('../src/run');

const ROOT_DIR = path.resolve(__dirname, '..');
const RUN_SCRIPT = path.join(ROOT_DIR, 'src', 'run.js');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-auto-echo-m0-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 1. 配置文件与安全基线校验
test('config/settings.json 保持 M0 安全基线（dry_run=true, allow_urls=false）', () => {
  const settings = loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));
  assert.strictEqual(settings.dry_run, true, 'M0 阶段 dry_run 必须为 true');
  assert.strictEqual(settings.allow_urls, false, '主帖默认禁止外链');
  assert.strictEqual(settings.max_weighted_chars, 280);
  assert.strictEqual(settings.default_cooldown_hours, 48);
  assert.strictEqual(settings.similarity_threshold, 0.72);
});

// 2. 调度器：新观点优先、跳过 draft 与空 idea
test('selector：新观点按 priority 升序优先，自动跳过 draft 和空内容', () => {
  const now = new Date('2026-12-25T09:00:00.000Z');
  const ideas = [
    { id: 'd1', status: 'draft', priority: 0, idea: '草稿不应被选中' },
    { id: 'e1', status: 'pending', priority: 0, idea: '   ' },
    { id: 'p2', status: 'pending', priority: 5, style: '观点', idea: '低优先级新观点', post_count: 0 },
    { id: 'p1', status: 'pending', priority: 1, style: '避坑', idea: '高优先级新观点', post_count: 0 },
    {
      id: 'old1',
      status: 'posted',
      priority: 1,
      starred: true,
      idea: '冷却满48小时老观点',
      max_recycles: 5,
      cooldown_hours: 48,
      post_count: 1,
      last_posted_at: '2026-12-20T00:00:00.000Z',
      history: [{ round: 1, text: '历史1' }],
    },
  ];

  const picked = selectNextIdea(ideas, {}, now);
  assert.ok(picked, '应选中待发新观点');
  assert.strictEqual(picked.idea.id, 'p1');
  assert.strictEqual(picked.mode, 'new');
  assert.strictEqual(picked.round, 1);
  assert.strictEqual(picked.angle, '避坑');
});

// 3. 调度器：冷却未满跳过
test('selector：无新观点且老帖冷却未满 48h 时返回 null', () => {
  const now = new Date('2026-12-25T10:00:00.000Z');
  const ideas = [
    {
      id: 'posted_recent',
      status: 'posted',
      priority: 1,
      starred: true,
      idea: '刚发不久的观点',
      max_recycles: 5,
      cooldown_hours: 48,
      post_count: 1,
      last_posted_at: '2026-12-24T00:00:00.000Z', // 仅过去 34 小时
      history: [{ round: 1, text: '首版' }],
    },
    {
      id: 'archived_one',
      status: 'archived',
      priority: 1,
      idea: '已归档观点',
      max_recycles: 5,
      cooldown_hours: 48,
      post_count: 5,
      last_posted_at: '2026-12-01T00:00:00.000Z',
      history: [],
    },
  ];

  const picked = selectNextIdea(ideas, {}, now);
  assert.strictEqual(picked, null);
});

// 4. 调度器：满 48h 捞老帖、starred 优先、最久远优先、5 角度轮转
test('selector：满 48h 捞老帖按 starred -> 最久远排序并按 history.length % 5 轮转角度', () => {
  const now = new Date('2026-12-28T00:00:00.000Z');
  const ideas = [
    {
      id: 'older_unstarred',
      status: 'posted',
      starred: false,
      idea: '更久远但未标星',
      max_recycles: 5,
      cooldown_hours: 48,
      post_count: 1,
      last_posted_at: '2026-12-20T00:00:00.000Z',
      history: [{ round: 1, text: 'a' }],
    },
    {
      id: 'starred_newer',
      status: 'posted',
      starred: true,
      idea: '标星爆款1',
      max_recycles: 5,
      cooldown_hours: 48,
      post_count: 2,
      last_posted_at: '2026-12-25T00:00:00.000Z',
      history: [{ round: 1, text: 'a' }, { round: 2, text: 'b' }],
    },
    {
      id: 'starred_older',
      status: 'posted',
      starred: true,
      idea: '标星爆款2（更久远）',
      max_recycles: 5,
      cooldown_hours: 48,
      post_count: 3,
      last_posted_at: '2026-12-24T00:00:00.000Z',
      history: [{ round: 1, text: 'a' }, { round: 2, text: 'b' }, { round: 3, text: 'c' }],
    },
  ];

  const picked = selectNextIdea(ideas, {}, now);
  assert.ok(picked);
  assert.strictEqual(picked.mode, 'recycle');
  assert.strictEqual(picked.idea.id, 'starred_older');
  assert.strictEqual(picked.round, 4);
  assert.strictEqual(picked.angle, RECYCLE_ANGLES[3 % 5]);

  // 验证 5 个角度完整轮转
  for (let len = 0; len < 5; len += 1) {
    const history = Array.from({ length: len }, (_, i) => ({ round: i + 1, text: `h${i}` }));
    const res = selectNextIdea(
      [
        {
          id: `rot_${len}`,
          status: 'posted',
          idea: '轮转测试观点',
          max_recycles: 10,
          cooldown_hours: 48,
          post_count: len,
          last_posted_at: '2026-12-20T00:00:00.000Z',
          history,
        },
      ],
      {},
      now
    );
    assert.strictEqual(res.angle, RECYCLE_ANGLES[len % 5]);
  }
});

// 5. 风控闸门：去引号/Markdown/去标签/去外链/加权字数安全截断
test('guardrails：剥离引号/围栏/Markdown/#Tag/外链并执行加权字数安全截断', () => {
  const dirty = [
    '```markdown',
    '“**核心坑点**：不要让两个模型同时改同一份状态文件，详情见 https://project-echo-254.pages.dev 或 http://example.com/demo ，否则覆盖极快。#AI开发 #ProjectECHO”',
    '```',
  ].join('\n');

  const res = applyGuardrails(dirty, {
    history: [],
    settings: { allow_urls: false, max_weighted_chars: 280, similarity_threshold: 0.72 },
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.strippedUrls, 2);
  assert.strictEqual(res.strippedTags, 2);
  assert.ok(!res.text.includes('http://') && !res.text.includes('https://'), '不应包含任何外链');
  assert.ok(!res.text.includes('#AI开发') && !res.text.includes('#ProjectECHO'), '不应包含标签');
  assert.ok(!res.text.includes('**') && !res.text.includes('```'), '不应包含 Markdown 符号');
  assert.ok(!res.text.startsWith('“') && !res.text.endsWith('”'), '不应包含首尾引号');

  // 加权字数验证：非 ASCII=2，ASCII=1
  assert.strictEqual(getWeightedLength('abc'), 3);
  assert.strictEqual(getWeightedLength('中文'), 4);
  assert.strictEqual(getWeightedLength('GPT中文'), 7);

  // 超长文本安全截断验证
  const longText =
    '第一句先把核心痛点讲清楚：不要让多个模型同时改同一份状态代码。' +
    '第二句说明具体分工边界：GPT负责定架构接口和定位报错，Gemini负责通读仓库改界面。' +
    '第三句补充实战复盘细节：接口先定死再开工，可以省下大量无意义的冲突回滚与排查时间。' +
    '第四句再追加一堆很长很长很长的说明用来确保总加权字数大幅超过二百八十字符上限，触发安全截断逻辑。';

  assert.ok(getWeightedLength(longText) > 280);
  const truncRes = applyGuardrails(longText, {
    history: [],
    settings: { max_weighted_chars: 280 },
  });
  assert.strictEqual(truncRes.ok, true);
  assert.strictEqual(truncRes.truncated, true);
  assert.ok(truncRes.weightedLength <= 280, `截断后加权字数应 <= 280，实际 ${truncRes.weightedLength}`);
});

// 6. 风控闸门：相似度去重拦截
test('guardrails：与 history 完全重复或高相似度（>=0.72）时熔断拦截', () => {
  const prevText =
    '不要让 GPT 和 Gemini 同时修改同一份状态代码，接口没定死就会互相覆盖。现在我固定让 GPT 定架构修报错，Gemini 读全仓库改 UI。';
  const nearDup =
    '不要让 GPT 和 Gemini 同时修改同一份状态代码，接口没定死就会互相覆盖！现在我固定让 GPT 定架构修报错，Gemini 读全仓库改 UI 界面。';

  const sim = computeBigramJaccard(prevText, nearDup);
  assert.ok(sim >= 0.72, `预期高相似度 >= 0.72，实际 ${sim}`);

  const exactBlocked = applyGuardrails(prevText, {
    history: [{ round: 1, text: prevText }],
    settings: { similarity_threshold: 0.72 },
  });
  assert.strictEqual(exactBlocked.ok, false);
  assert.strictEqual(exactBlocked.reason, 'duplicate_exact');

  const simBlocked = applyGuardrails(nearDup, {
    history: [{ round: 1, text: prevText }],
    settings: { similarity_threshold: 0.72 },
  });
  assert.strictEqual(simBlocked.ok, false);
  assert.strictEqual(simBlocked.reason, 'similarity_exceeded');
});

// 7. Store：BOM 兼容读取、原子写回无 .tmp 残留、满上限自动归档
test('store：支持 UTF-8 BOM 读取、原子写回且无 .tmp 残留、达上限自动 archived', () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const seed = [
      {
        id: 'bom_001',
        status: 'pending',
        priority: 1,
        starred: false,
        style: '避坑',
        idea: '测试 BOM 与原子写回',
        max_recycles: 2,
        cooldown_hours: 48,
        post_count: 1,
        last_posted_at: '2026-12-20T00:00:00.000Z',
        history: [{ round: 1, text: '第一版' }],
      },
    ];
    fs.writeFileSync(ideasPath, `\uFEFF${JSON.stringify(seed, null, 2)}`, 'utf8');

    const loaded = loadIdeas(ideasPath);
    assert.strictEqual(loaded.length, 1);
    assert.strictEqual(loaded[0].id, 'bom_001');

    const updated = recordPublished(loaded, 'bom_001', {
      round: 2,
      mode: 'recycle',
      angle: '补充底层原因与避坑细节',
      posted_at: '2026-12-25T01:00:00.000Z',
      tweet_id: 'dry_run_2',
      text: '第二版深化文案',
    });

    saveIdeasAtomic(ideasPath, updated);

    assert.strictEqual(fs.existsSync(`${ideasPath}.tmp`), false, '原子写回后不应残留 .tmp 文件');
    const reloaded = loadIdeas(ideasPath);
    assert.strictEqual(reloaded[0].post_count, 2);
    assert.strictEqual(reloaded[0].status, 'archived', '达到 max_recycles 后应自动归档');
    assert.strictEqual(reloaded[0].history.length, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

// 8. 端到端 CLI 验证：新观点优先 -> 冷却跳过 -> --simulate-hours 50 捞老帖换角度深化
test('CLI E2E：新观点优先 -> 冷却期跳过 -> --simulate-hours 50 捞老帖深化与预览输出', () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);

    const runCli = (extraArgs = []) =>
      execFileSync(
        process.execPath,
        [
          RUN_SCRIPT,
          '--dry-run',
          '--mock-llm',
          '--ideas',
          ideasPath,
          '--preview',
          previewPath,
          '--error-log',
          errorLogPath,
          ...extraArgs,
        ],
        { encoding: 'utf8' }
      );

    // 第 1 次：发 idea_001 (priority 1, new)
    const out1 = runCli();
    assert.ok(out1.includes('idea_001'));
    let state = loadIdeas(ideasPath);
    assert.strictEqual(state[0].status, 'posted');
    assert.strictEqual(state[0].post_count, 1);
    assert.strictEqual(state[0].history[0].tweet_id, 'dry_run_1');
    assert.strictEqual(state[1].status, 'pending');

    // 第 2 次：发 idea_002 (priority 2, new)
    const out2 = runCli();
    assert.ok(out2.includes('idea_002'));
    state = loadIdeas(ideasPath);
    assert.strictEqual(state[1].status, 'posted');
    assert.strictEqual(state[1].post_count, 1);

    // 第 3 次：两条都在 48h 冷却期内，应跳过
    const out3 = runCli();
    assert.ok(out3.includes('跳过本次执行'));
    state = loadIdeas(ideasPath);
    assert.strictEqual(state[0].post_count, 1);
    assert.strictEqual(state[1].post_count, 1);

    // 第 4 次：--simulate-hours 50 越过冷却期，应捞最久远的 idea_001 做 recycle 深化
    const out4 = runCli(['--simulate-hours', '50']);
    assert.ok(out4.includes('idea_001'));
    assert.ok(out4.includes('recycle'));
    state = loadIdeas(ideasPath);
    assert.strictEqual(state[0].post_count, 2);
    assert.strictEqual(state[0].history.length, 2);
    assert.strictEqual(state[0].history[1].mode, 'recycle');
    assert.strictEqual(state[0].history[1].angle, RECYCLE_ANGLES[1]);
    assert.strictEqual(state[0].history[1].tweet_id, 'dry_run_2');

    // 校验预览文件存在且包含 3 条预览记录
    const previewContent = fs.readFileSync(previewPath, 'utf8');
    assert.ok(previewContent.includes('dry_run_1'));
    assert.ok(previewContent.includes('dry_run_2'));
    assert.strictEqual(fs.existsSync(errorLogPath), false, '正常流程不应产生错误日志');
  } finally {
    cleanupTempDir(dir);
  }
});

// 9. 多轮全角度深化 + 自动归档闭环验证
test('Pipeline：单条观点在 --mock-llm 下完成全部 5 轮（1 new + 4 recycle）无相似熔断并自动归档', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');

    const seed = [loadIdeas(path.join(ROOT_DIR, 'data', 'ideas.json'))[0]];
    saveIdeasAtomic(ideasPath, seed);

    let now = new Date('2026-12-25T01:00:00.000Z');
    for (let round = 1; round <= 5; round += 1) {
      const res = await runPipeline({
        dryRun: true,
        mockLlm: true,
        now,
        ideasPath,
        previewPath,
        errorLogPath,
      });
      assert.strictEqual(
        res.status,
        'published',
        `第 ${round} 轮应发布成功，实际状态 ${res.status} (${res.reason || ''})`
      );
      assert.ok(res.guardResult.weightedLength <= 280);
      now = new Date(now.getTime() + 50 * 3600 * 1000);
    }

    const finalIdeas = loadIdeas(ideasPath);
    assert.strictEqual(finalIdeas[0].post_count, 5);
    assert.strictEqual(finalIdeas[0].status, 'archived');

    // 第 6 轮应跳过
    const res6 = await runPipeline({
      dryRun: true,
      mockLlm: true,
      now,
      ideasPath,
      previewPath,
      errorLogPath,
    });
    assert.strictEqual(res6.status, 'skipped');
  } finally {
    cleanupTempDir(dir);
  }
});

// 10. 熔断保护验证：重复文案写入 errors.log 且不污染 ideas.json；dry_run=false 在 M0 被拦截
test('Pipeline：重复文案熔断写 errors.log 且不改观点库；M0 阶段禁止 dry_run=false 真实发帖', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const settingsPath = path.join(dir, 'settings.json');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');

    const prevText = '老帖历史原文：GPT定架构修报错，Gemini吃全仓库改UI。';
    const seed = [
      {
        id: 'dup_test',
        status: 'posted',
        priority: 1,
        starred: false,
        style: '避坑',
        idea: '多模型分工经验',
        max_recycles: 5,
        cooldown_hours: 48,
        post_count: 1,
        last_posted_at: '2026-12-20T00:00:00.000Z',
        history: [{ round: 1, mode: 'new', angle: '避坑', posted_at: '2026-12-20T00:00:00.000Z', tweet_id: 'dry_run_1', text: prevText }],
      },
    ];
    saveIdeasAtomic(ideasPath, seed);

    const blocked = await runPipeline({
      dryRun: true,
      now: new Date('2026-12-25T00:00:00.000Z'),
      ideasPath,
      previewPath,
      errorLogPath,
      customRewriter: async () => ({ text: prevText, provider: 'dup-mock' }),
    });

    assert.strictEqual(blocked.status, 'blocked');
    assert.strictEqual(blocked.reason, 'duplicate_exact');
    assert.strictEqual(fs.existsSync(errorLogPath), true, '熔断后应写入 errors.log');
    assert.strictEqual(loadIdeas(ideasPath)[0].post_count, 1, '熔断后不应修改 ideas.json');

    // M0 dry_run=false 拦截
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ dry_run: false, max_weighted_chars: 280 }, null, 2),
      'utf8'
    );
    const liveBlocked = await runPipeline({
      dryRun: false,
      mockLlm: true,
      now: new Date('2026-12-25T00:00:00.000Z'),
      ideasPath,
      settingsPath,
      previewPath,
      errorLogPath,
    });
    assert.strictEqual(liveBlocked.status, 'error');
    assert.strictEqual(liveBlocked.reason, 'm0_real_publish_disabled');
    assert.strictEqual(loadIdeas(ideasPath)[0].post_count, 1);
  } finally {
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
  console.log(`\n总计：${passed}/${tests.length} 项测试通过`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

runAll();
