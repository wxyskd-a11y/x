'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// 强制断网桩：任何意外网络调用立即报错
globalThis.fetch = async (url) => {
  throw new Error(`测试禁止任何真实网络请求：${url}`);
};

const { RECYCLE_ANGLES, selectNextIdea, selectNextIdeaDetailed } = require('../src/selector');
const {
  getWeightedLength,
  computeBigramJaccard,
  applyGuardrails,
  segmentGraphemes,
} = require('../src/guardrails');
const {
  sha256File,
  loadIdeas,
  loadSettings,
  saveIdeasAtomic,
  recordPublished,
  withFileLock,
  acquireFileLock,
  addIdeaToStore,
  migrateLegacyHistory,
  beginJournal,
  recoverPendingJournals,
} = require('../src/store');
const {
  createDraft,
  selectCandidate,
  editDraft,
  approveDraft,
  verifyApprovalIntegrity,
  rejectDraft,
  promoteDraftToStyleExample,
  listDrafts,
} = require('../src/review');
const { parseArgs, runPipeline } = require('../src/run');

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

// =========================================================================
// 原 M0 核心回归测试（全部保留并加强沙盒 SHA-256 校验）
// =========================================================================

// 1. 配置文件与安全基线校验
test('config/settings.json 保持 M0/M0.1 安全基线（dry_run=true, allow_urls=false）', () => {
  const settings = loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));
  assert.strictEqual(settings.dry_run, true, '本阶段 dry_run 必须为 true');
  assert.strictEqual(settings.allow_urls, false, '主帖默认禁止外链');
  assert.strictEqual(settings.max_weighted_chars, 280);
  assert.strictEqual(settings.default_cooldown_hours, 168);
  assert.strictEqual(settings.min_cooldown_hours, 48);
  assert.strictEqual(settings.default_max_recycles, 3);
  assert.strictEqual(settings.similarity_threshold, 0.72);
});

// 2. 调度器：新观点优先、同优先级按录入顺序、跳过 draft 与空 idea
test('selector：新观点按 priority 升序与录入顺序优先，自动跳过 draft 和空内容', () => {
  const now = new Date('2026-12-25T09:00:00.000Z');
  const ideas = [
    { id: 'd1', status: 'draft', priority: 0, idea: '草稿不应被选中' },
    { id: 'e1', status: 'pending', priority: 0, idea: '   ' },
    { id: 'p2', status: 'pending', priority: 5, style: '观点', idea: '低优先级新观点', post_count: 0 },
    { id: 'p1_first', status: 'pending', priority: 1, style: '避坑', idea: '同优先级先录入', post_count: 0 },
    { id: 'p1_second', status: 'pending', priority: 1, style: '避坑', idea: '同优先级后录入', post_count: 0 },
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
  assert.strictEqual(picked.idea.id, 'p1_first');
  assert.strictEqual(picked.mode, 'new');
  assert.strictEqual(picked.round, 1);
  assert.strictEqual(picked.angle, '避坑');
});

// 3. 调度器：冷却未满跳过 + 48h/168h 精确边界验证
test('selector：精确校验 48h 与 168h 冷却边界及无素材跳过', () => {
  const fixturePath = path.join(ROOT_DIR, 'tests', 'fixtures', 'ideas_cooldown.json');
  const fixtureIdeas = loadIdeas(fixturePath);

  // 47.9h -> 都未满冷却
  const at47h = new Date('2026-12-21T23:59:59.000Z');
  const r47 = selectNextIdeaDetailed(fixtureIdeas, {}, at47h);
  assert.strictEqual(r47.selection, null);
  assert.strictEqual(r47.skipReason, 'all_in_cooldown');

  // 48.0h -> 捞起 fix_48h（fix_168h 虽标星但未满 168h）
  const at48h = new Date('2026-12-22T00:00:00.000Z');
  const r48 = selectNextIdea(fixtureIdeas, {}, at48h);
  assert.ok(r48);
  assert.strictEqual(r48.idea.id, 'fix_48h');
  assert.strictEqual(r48.mode, 'recycle');

  // 167.9h -> 仍只捞 fix_48h
  const at167h = new Date('2026-12-26T23:59:59.000Z');
  const r167 = selectNextIdea(fixtureIdeas, {}, at167h);
  assert.strictEqual(r167.idea.id, 'fix_48h');

  // 168.0h -> 标星的 fix_168h 冷却已满，优先捞起
  const at168h = new Date('2026-12-27T00:00:00.000Z');
  const r168 = selectNextIdea(fixtureIdeas, {}, at168h);
  assert.strictEqual(r168.idea.id, 'fix_168h');

  // 空库正常跳过
  const rEmpty = selectNextIdeaDetailed([], {}, at168h);
  assert.strictEqual(rEmpty.selection, null);
  assert.strictEqual(rEmpty.skipReason, 'empty_ideas');
});

// 4. 调度器：满冷却捞老帖、starred 优先、最久远优先、5 角度轮转、跳过已有在审稿
test('selector：满冷却按 starred -> 最久远排序、5 角度轮转、跳过在审稿', () => {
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

  // 若 starred_older 已有待审稿，跳过并选 starred_newer
  const skippedActive = selectNextIdea(ideas, {}, now, {
    activeDraftIdeaIds: new Set(['starred_older']),
  });
  assert.strictEqual(skippedActive.idea.id, 'starred_newer');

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

// 5. 风控闸门：URL（HTTP/Markdown/www/裸域名 vs 代码文件名）、#Tag vs C#、组合 emoji 字素安全截断、套话标注
test('guardrails：链接/标签/C#/代码文件名/组合 emoji 截断与套话标注', () => {
  const dirty = [
    '```markdown',
    '“今天给大家分享一个用 C# 和 src/run.js 配合写工具的坑，详见 [在线试玩](https://project-echo-254.pages.dev)、www.example.com/abc 和 project-echo-254.pages.dev，配置文件 ideas.json 与 127.0.0.1 留在本地。#AI开发 #ProjectECHO”',
    '```',
  ].join('\n');

  const res = applyGuardrails(dirty, {
    history: [],
    settings: { allow_urls: false, max_weighted_chars: 280, similarity_threshold: 0.72 },
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.strippedUrls, 3, '应拦截 Markdown 链接、www 与裸域名共 3 处');
  assert.strictEqual(res.strippedTags, 2, '应清理 2 个话题标签');
  assert.ok(res.text.includes('C#'), '必须保留 C# 技术词');
  assert.ok(res.text.includes('src/run.js'), '必须保留代码路径 src/run.js');
  assert.ok(res.text.includes('ideas.json'), '必须保留文件名 ideas.json');
  assert.ok(res.text.includes('127.0.0.1'), '必须保留本地地址 127.0.0.1');
  assert.ok(!res.text.includes('pages.dev') && !res.text.includes('www.example.com'));
  assert.ok(!res.text.includes('#AI开发') && !res.text.includes('#ProjectECHO'));
  assert.ok(res.bannedMatches.some((m) => m.phrase === '今天给大家分享一个'), '应标注禁用套话但不强行删梗');

  // 加权字数验证：非 ASCII=2，ASCII=1
  assert.strictEqual(getWeightedLength('abc'), 3);
  assert.strictEqual(getWeightedLength('中文'), 4);
  assert.strictEqual(getWeightedLength('GPT中文'), 7);

  // 组合 emoji 字素安全截断（不切碎 👨‍👩‍👧‍👦 或 👩‍💻）
  const familyEmoji = '👨‍👩‍👧‍👦';
  const emojiLong = `${'测试开发实录进度推进非常顺利'.repeat(9)}${familyEmoji}${familyEmoji}${familyEmoji}`;
  assert.ok(getWeightedLength(emojiLong) > 280);
  const emojiRes = applyGuardrails(emojiLong, {
    history: [],
    settings: { max_weighted_chars: 280 },
  });
  assert.strictEqual(emojiRes.ok, true);
  assert.strictEqual(emojiRes.truncated, true);
  assert.ok(emojiRes.weightedLength <= 280);
  assert.ok(emojiRes.originalText.includes(familyEmoji), '应保留原稿供复核');
  // 确认截断后的每个字素都没有孤立的零宽连接符残留
  const segs = segmentGraphemes(emojiRes.text);
  assert.ok(!segs.some((g) => g === '\u200d'), '组合 emoji 绝不能被切碎');

  // 无法安全截断时退回
  const tinyRes = applyGuardrails('很长一段中文内容', {
    history: [],
    settings: { max_weighted_chars: 2 },
  });
  assert.strictEqual(tinyRes.ok, false);
  assert.strictEqual(tinyRes.reason, 'cannot_truncate_safely');
});

// 6. 风控闸门：与历史及在审稿相似度去重（排除自身）、空串和单字符处理
test('guardrails：与 history 和在审稿去重（排除自身）并处理空串/单字符', () => {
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

  // 与其他在审稿冲突拦截，但排除当前稿自身后通过
  const activeDrafts = [{ draft_id: 'd_self', round: 1, final_text: prevText }];
  const blockedByOther = applyGuardrails(prevText, {
    history: [],
    activeDrafts,
    currentDraftId: 'd_other',
    settings: { similarity_threshold: 0.72 },
  });
  assert.strictEqual(blockedByOther.ok, false);

  const allowedSelf = applyGuardrails(prevText, {
    history: [],
    activeDrafts,
    currentDraftId: 'd_self',
    settings: { similarity_threshold: 0.72 },
  });
  assert.strictEqual(allowedSelf.ok, true);

  // 空串拒绝 & 单字符正确计算
  assert.strictEqual(applyGuardrails('   ', { history: [] }).ok, false);
  assert.strictEqual(computeBigramJaccard('哈', '哈'), 1);
  assert.strictEqual(computeBigramJaccard('哈', '呵'), 0);
});

// 7. Store：BOM、原子写入失败回滚、并发锁、重复登记幂等、旧模拟记录迁移与中断恢复
test('store：BOM/原子写失败回滚/并发锁/幂等登记/旧记录迁移/日志恢复', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const seed = [
      {
        id: 'bom_001',
        status: 'posted',
        priority: 1,
        starred: false,
        category: '踩坑避雷',
        style: '避坑',
        idea: '测试 BOM 与原子写回',
        max_recycles: 2,
        cooldown_hours: 48,
        post_count: 1,
        last_posted_at: '2026-12-20T00:00:00.000Z',
        history: [{ round: 1, tweet_id: '9000000000000000001', posted_at: '2026-12-20T00:00:00.000Z', text: '第一版' }],
      },
    ];
    fs.writeFileSync(ideasPath, `\uFEFF${JSON.stringify(seed, null, 2)}`, 'utf8');

    const loaded = loadIdeas(ideasPath);
    assert.strictEqual(loaded.length, 1);

    // 原子写入失败时原文件保持完好且清理 .tmp
    const beforeHash = sha256File(ideasPath);
    assert.throws(() => {
      saveIdeasAtomic(ideasPath, [], {
        renameFn() {
          throw new Error('模拟 rename 磁盘失败');
        },
      });
    }, /模拟 rename 磁盘失败/);
    assert.strictEqual(sha256File(ideasPath), beforeHash, '写入失败不得损坏原文件');
    assert.strictEqual(fs.existsSync(`${ideasPath}.tmp`), false, '失败后应清理 .tmp');

    // 幂等登记：重复 tweet_id 不重复计数
    const dupRes = recordPublished(loaded, 'bom_001', {
      round: 2,
      mode: 'recycle',
      angle: '补充底层原因与避坑细节',
      posted_at: '2026-12-20T00:00:00.000Z',
      tweet_id: '9000000000000000001',
      text: '重复登记',
    });
    assert.strictEqual(dupRes[0].post_count, 1);
    assert.strictEqual(dupRes[0].history.length, 1);

    // 新 tweet_id 达到上限自动归档
    const updated = recordPublished(loaded, 'bom_001', {
      round: 2,
      mode: 'recycle',
      angle: '补充底层原因与避坑细节',
      posted_at: '2026-12-25T01:00:00.000Z',
      tweet_id: '9000000000000000002',
      text: '第二版深化文案',
    });
    saveIdeasAtomic(ideasPath, updated);
    assert.strictEqual(loadIdeas(ideasPath)[0].status, 'archived');

    // 并发锁测试：已持锁时第二次触发直接 ELOCKED
    const lockPath = path.join(dir, 'run.lock');
    const handle = acquireFileLock(lockPath, { taskKey: 'first' });
    try {
      await assert.rejects(
        () => withFileLock(lockPath, async () => 'second', { taskKey: 'second' }),
        (err) => err && err.code === 'ELOCKED'
      );
    } finally {
      handle.release();
    }
    // 释放后再次加锁成功
    const okVal = await withFileLock(lockPath, async () => 'acquired');
    assert.strictEqual(okVal, 'acquired');

    // 旧模拟记录迁移（预览 -> 确认备份分离 -> 重复执行幂等）
    const legacyPath = path.join(dir, 'legacy_ideas.json');
    saveIdeasAtomic(legacyPath, [
      {
        id: 'leg_1',
        status: 'posted',
        priority: 1,
        idea: '含模拟和未知历史的旧观点',
        max_recycles: 5,
        cooldown_hours: 48,
        post_count: 3,
        last_posted_at: '2026-12-22T00:00:00.000Z',
        history: [
          { round: 1, tweet_id: 'dry_run_1', posted_at: '2026-12-20T00:00:00.000Z', text: '模拟1' },
          { round: 2, tweet_id: 'mock_2', posted_at: '2026-12-21T00:00:00.000Z', text: '模拟2' },
          { round: 3, tweet_id: 'unknown_legacy_id', posted_at: '2026-12-22T00:00:00.000Z', text: '来源不明保留' },
        ],
      },
    ]);

    const dryMig = migrateLegacyHistory(legacyPath, { confirm: false, sandboxDir: path.join(dir, 'sandbox') });
    assert.strictEqual(dryMig.applied, false);
    assert.strictEqual(dryMig.simulatedRecords.length, 2);
    assert.strictEqual(dryMig.unknownRecords.length, 1);

    const realMig = migrateLegacyHistory(legacyPath, { confirm: true, sandboxDir: path.join(dir, 'sandbox') });
    assert.strictEqual(realMig.applied, true);
    assert.ok(fs.existsSync(realMig.backupPath));
    assert.ok(fs.existsSync(realMig.sandboxArchivePath));
    const afterMig = loadIdeas(legacyPath);
    assert.strictEqual(afterMig[0].history.length, 1, '模拟记录分离后应保留来源不明记录待人工确认');
    assert.strictEqual(afterMig[0].history[0].tweet_id, 'unknown_legacy_id');

    // 重复执行幂等
    const secondMig = migrateLegacyHistory(legacyPath, { confirm: true, sandboxDir: path.join(dir, 'sandbox') });
    assert.strictEqual(secondMig.hasChanges, false);

    // 崩溃恢复日志对账
    const journalDir = path.join(dir, 'journals');
    beginJournal(journalDir, { type: 'record_post', tweet_id: '9000000000000000999' });
    const recovered = await recoverPendingJournals(journalDir, async (rec) => `reconciled:${rec.tweet_id}`);
    assert.strictEqual(recovered.length, 1);
    assert.strictEqual(recovered[0].outcome, 'reconciled:9000000000000000999');
  } finally {
    cleanupTempDir(dir);
  }
});

// 8. 端到端 CLI 验证：沙盒隔离（正式库 SHA-256 纹丝不动）+ 新观点优先 -> 冷却跳过 -> --simulate-hours 50
test('CLI E2E：干跑前后正式库 SHA-256 一致，沙盒内完成新观点优先 -> 冷却跳过 -> 50h 深化', () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const sandboxDir = path.join(dir, 'sandbox');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');

    saveIdeasAtomic(ideasPath, [
      {
        id: 'idea_001',
        status: 'pending',
        priority: 1,
        starred: false,
        style: '避坑',
        idea: '用GPT和Gemini一起写Project ECHO最大的坑，是让它俩同时改同一份状态代码，接口没定死的话互相覆盖比我debug还快，现在我只让GPT定架构和修报错，Gemini吃全仓库改UI。',
        max_recycles: 5,
        cooldown_hours: 48,
        post_count: 0,
        last_posted_at: null,
        history: [],
      },
      {
        id: 'idea_002',
        status: 'pending',
        priority: 2,
        starred: false,
        style: '观点',
        idea: '很多人觉得离线桌面AI助手没必要，但我自己写代码专注的时候根本不想切浏览器，也不想聊天记录全传云端，默认离线+按需接API才是最舒服的形态。',
        max_recycles: 5,
        cooldown_hours: 48,
        post_count: 0,
        last_posted_at: null,
        history: [],
      },
    ]);
    const formalShaBefore = sha256File(ideasPath);

    const runCli = (extraArgs = []) =>
      execFileSync(
        process.execPath,
        [
          RUN_SCRIPT,
          '--dry-run',
          '--mock-llm',
          '--ideas',
          ideasPath,
          '--sandbox-dir',
          sandboxDir,
          '--preview',
          previewPath,
          '--error-log',
          errorLogPath,
          ...extraArgs,
        ],
        { encoding: 'utf8' }
      );

    // 第 1 次：沙盒发 idea_001 (priority 1, new)
    const out1 = runCli();
    assert.ok(out1.includes('idea_001'));
    const sandboxIdeasPath = path.join(sandboxDir, 'ideas.json');
    let state = loadIdeas(sandboxIdeasPath);
    assert.strictEqual(state[0].status, 'posted');
    assert.strictEqual(state[0].post_count, 1);
    assert.strictEqual(state[0].history[0].tweet_id, 'dry_run_1');
    assert.strictEqual(state[1].status, 'pending');

    // 第 2 次：沙盒发 idea_002 (priority 2, new)
    const out2 = runCli();
    assert.ok(out2.includes('idea_002'));
    state = loadIdeas(sandboxIdeasPath);
    assert.strictEqual(state[1].status, 'posted');
    assert.strictEqual(state[1].post_count, 1);

    // 第 3 次：都在 48h 冷却期内，应跳过
    const out3 = runCli();
    assert.ok(out3.includes('跳过本次执行'));

    // 第 4 次：--simulate-hours 50 越过 48h 冷却期，捞 idea_001 深化
    const out4 = runCli(['--simulate-hours', '50']);
    assert.ok(out4.includes('idea_001'));
    assert.ok(out4.includes('recycle'));
    state = loadIdeas(sandboxIdeasPath);
    assert.strictEqual(state[0].post_count, 2);
    assert.strictEqual(state[0].history[1].angle, RECYCLE_ANGLES[1]);

    // 关键验收：正式库 SHA-256 必须与干跑前完全一致！
    assert.strictEqual(sha256File(ideasPath), formalShaBefore, '干跑绝不能修改正式 data/ideas.json');

    // 预览文件包含三版候选与模拟标记
    const previewContent = fs.readFileSync(previewPath, 'utf8');
    assert.ok(previewContent.includes('[SANDBOX]'));
    assert.ok(previewContent.includes('原味') && previewContent.includes('吐槽') && previewContent.includes('技术'));
    assert.strictEqual(fs.existsSync(errorLogPath), false);
  } finally {
    cleanupTempDir(dir);
  }
});

// 9. 多轮全角度深化 + 自动归档 + 待补素材跳过
test('Pipeline：沙盒内完成全部 5 轮深化自动归档，素材不足时标记待补素材跳过', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const sandboxDir = path.join(dir, 'sandbox');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');

    const seed = [loadIdeas(path.join(ROOT_DIR, 'data', 'ideas.json'))[0]];
    saveIdeasAtomic(ideasPath, seed);
    const formalHash = sha256File(ideasPath);

    let now = new Date('2026-12-25T01:00:00.000Z');
    for (let round = 1; round <= 5; round += 1) {
      const res = await runPipeline({
        dryRun: true,
        mockLlm: true,
        now,
        ideasPath,
        sandboxDir,
        previewPath,
        errorLogPath,
      });
      assert.strictEqual(
        res.status,
        'published',
        `第 ${round} 轮应成功，实际 ${res.status} (${res.reason || ''})`
      );
      assert.strictEqual(res.candidates.length, 3);
      assert.ok(res.guardResult.weightedLength <= 280);
      now = new Date(now.getTime() + 50 * 3600 * 1000);
    }

    const sandboxFinal = loadIdeas(path.join(sandboxDir, 'ideas.json'));
    assert.strictEqual(sandboxFinal[0].post_count, 5);
    assert.strictEqual(sandboxFinal[0].status, 'archived');
    assert.strictEqual(sha256File(ideasPath), formalHash);

    // 第 6 轮跳过
    const res6 = await runPipeline({
      dryRun: true,
      mockLlm: true,
      now,
      ideasPath,
      sandboxDir,
      previewPath,
      errorLogPath,
    });
    assert.strictEqual(res6.status, 'skipped');

    // 素材不足标记 needs_material 跳过
    const thinPath = path.join(dir, 'thin_ideas.json');
    saveIdeasAtomic(thinPath, [
      {
        id: 'thin_01',
        status: 'posted',
        priority: 1,
        idea: '好累呀',
        facts: [],
        new_evidence: [],
        max_recycles: 3,
        cooldown_hours: 48,
        post_count: 1,
        last_posted_at: '2026-12-20T00:00:00.000Z',
        history: [{ round: 1, text: '好累呀今天写代码' }],
      },
    ]);
    const thinRes = await runPipeline({
      dryRun: true,
      mockLlm: true,
      now: new Date('2026-12-25T00:00:00.000Z'),
      ideasPath: thinPath,
      sandboxDir: path.join(dir, 'sandbox_thin'),
      previewPath,
      errorLogPath,
    });
    assert.strictEqual(thinRes.status, 'needs_material');
  } finally {
    cleanupTempDir(dir);
  }
});

// 10. 熔断保护 + 参数冲突/禁用发布参数拦截 + 审稿修改后批准立即失效 + --add 录入与文风学习
test('M0.1 综合：重复熔断/dry_run=false 拦截/参数校验/审稿批准失效与文风学习', async () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const sandboxDir = path.join(dir, 'sandbox');
    const draftsDir = path.join(dir, 'drafts');
    const settingsPath = path.join(dir, 'settings.json');
    const previewPath = path.join(dir, 'dry_run_preview.md');
    const errorLogPath = path.join(dir, 'errors.log');

    const prevText = '老帖历史原文：GPT定架构修报错，Gemini吃全仓库改UI。';
    saveIdeasAtomic(ideasPath, [
      {
        id: 'dup_test',
        status: 'posted',
        priority: 1,
        starred: false,
        category: 'AI 工作流',
        style: '避坑',
        idea: '多模型分工经验',
        max_recycles: 5,
        cooldown_hours: 48,
        post_count: 1,
        last_posted_at: '2026-12-20T00:00:00.000Z',
        history: [
          {
            round: 1,
            mode: 'new',
            angle: '避坑',
            posted_at: '2026-12-20T00:00:00.000Z',
            tweet_id: '9000000000000000009',
            text: prevText,
          },
        ],
      },
    ]);

    const blocked = await runPipeline({
      dryRun: true,
      now: new Date('2026-12-25T00:00:00.000Z'),
      ideasPath,
      sandboxDir,
      previewPath,
      errorLogPath,
      customRewriter: async () => ({ text: prevText, provider: 'dup-mock' }),
    });
    assert.strictEqual(blocked.status, 'blocked');
    assert.strictEqual(blocked.reason, 'duplicate_exact');
    assert.strictEqual(fs.existsSync(errorLogPath), true);

    // dry_run=false 直接报错拦截（即使传入 dryRun: true 也不允许跳过配置错误）
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ dry_run: false, max_weighted_chars: 280 }, null, 2),
      'utf8'
    );
    const liveBlocked = await runPipeline({
      dryRun: true,
      mockLlm: true,
      now: new Date('2026-12-25T00:00:00.000Z'),
      ideasPath,
      sandboxDir,
      settingsPath,
      previewPath,
      errorLogPath,
    });
    assert.strictEqual(liveBlocked.status, 'error');
    assert.strictEqual(liveBlocked.reason, 'm0_real_publish_disabled');

    // 禁用发布参数与参数冲突直接报错
    assert.throws(() => parseArgs(['--publish']), /参数风控拦截/);
    assert.throws(() => parseArgs(['--live']), /参数风控拦截/);
    assert.throws(() => parseArgs(['--dry-run=false']), /参数风控拦截/);
    assert.throws(() => parseArgs(['--add', '新点子', '--simulate-hours', '50']), /参数冲突/);

    // --add 录入与重复/空白拦截
    const added = addIdeaToStore(ideasPath, { idea: '今天俩 AI 又改了同一个文件', category: '踩坑避雷' });
    assert.strictEqual(added.idea.status, 'pending');
    assert.strictEqual(added.idea.cooldown_hours, 168);
    assert.strictEqual(added.idea.max_recycles, 3);
    assert.ok(fs.existsSync(added.backupPath));
    assert.throws(() => addIdeaToStore(ideasPath, { idea: '   ' }), /不能为空/);
    assert.throws(() => addIdeaToStore(ideasPath, { id: added.idea.id, idea: '重复ID' }), /重复的观点 ID/);

    // 审稿状态机：建稿 -> 切候选 -> 批准 -> 修改正文导致批准立即失效 -> 重批 -> 显式学习文风
    const { draft } = createDraft(draftsDir, {
      selection: {
        idea: { id: 'idea_review', category: '踩坑避雷', idea: '原观点' },
        mode: 'new',
        round: 1,
        angle: '吐槽',
      },
      candidates: [
        { variant: 'original', label: '原味', hook: '痛点', format: '纯文字', text: '第一版原味正文内容。', guardResult: { ok: true, text: '第一版原味正文内容。', weightedLength: 20 } },
        { variant: 'banter', label: '吐槽', hook: '自嘲', format: '纯文字', text: '吐槽版正文，说到笑点就停🙃', guardResult: { ok: true, text: '吐槽版正文，说到笑点就停🙃', weightedLength: 28 } },
      ],
      isSandbox: false,
    });

    const switched = selectCandidate(draftsDir, draft.draft_id, 'banter');
    assert.strictEqual(switched.selected_variant, 'banter');

    const approved = approveDraft(draftsDir, draft.draft_id);
    assert.strictEqual(approved.status, 'approved');
    assert.strictEqual(verifyApprovalIntegrity(approved), true);

    // 修改获批正文 -> 批准立即失效！
    const edited = editDraft(draftsDir, draft.draft_id, '作者手改后的全新正文，口吻更顺口。');
    assert.strictEqual(edited.status, 'pending_review', '修改获批正文后批准必须立即失效');
    assert.strictEqual(edited.approved_text_hash, null);
    assert.strictEqual(verifyApprovalIntegrity(edited), false);
    assert.strictEqual(edited.edited_by_author, true);

    // 退回与重新批准
    const rejected = rejectDraft(draftsDir, draft.draft_id, '再改短点');
    assert.strictEqual(rejected.status, 'needs_revision');
    const reApproved = approveDraft(draftsDir, draft.draft_id);
    assert.strictEqual(reApproved.status, 'approved');

    // 显式文风学习（仅本人主动触发才写入样例库）
    const examplesPath = path.join(dir, 'writing_examples.json');
    const learnRes = promoteDraftToStyleExample(draftsDir, draft.draft_id, examplesPath);
    assert.strictEqual(learnRes.added, true);
    assert.strictEqual(learnRes.entry.approved_by_author, true);
    assert.strictEqual(listDrafts(draftsDir).length, 1);

    // 禁止将模拟沙盒稿批准进入正式队列
    const { draft: sbxDraft } = createDraft(draftsDir, {
      selection: { idea: { id: 'idea_sbx', idea: '模拟' }, mode: 'new', round: 1, angle: '吐槽' },
      candidates: [{ variant: 'original', label: '原味', text: '模拟稿正文', guardResult: { ok: true, text: '模拟稿正文', weightedLength: 10 } }],
      isSandbox: true,
    });
    assert.throws(() => approveDraft(draftsDir, sbxDraft.draft_id), /模拟沙盒稿/);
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
  console.log(`\n[M0/M0.1] 总计：${passed}/${tests.length} 项测试通过`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

runAll();
