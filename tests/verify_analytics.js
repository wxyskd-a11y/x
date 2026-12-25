'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 强制断网桩：任何意外网络调用立即报错
globalThis.fetch = async (url) => {
  throw new Error(`分析测试禁止任何真实网络请求：${url}`);
};

const {
  parseCsvRfc4180,
  detectJsonPrecisionLoss,
  validateAndNormalizeRow,
  importMetricsFile,
  getBeijingIsoWeek,
  wilsonInterval,
  generateReports,
} = require('../src/analytics');
const {
  loadInsights,
  upsertProposedInsights,
  approveInsight,
  revokeInsight,
  getActiveInsights,
} = require('../src/insights');
const { loadIdeas, saveIdeasAtomic, sha256File } = require('../src/store');
const { rewriteIdea } = require('../src/rewriter');

const ROOT_DIR = path.resolve(__dirname, '..');
const FIXTURE_CSV = path.join(ROOT_DIR, 'tests', 'fixtures', 'metrics.csv');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-auto-echo-analytics-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 1. RFC 4180 CSV 解析：BOM、引号、逗号、嵌入换行、长数字字符串 ID
test('CSV 解析：处理 UTF-8 BOM、引号内逗号、转义引号、换行和 19 位长数字 ID', () => {
  const raw =
    '\uFEFFtweet_id,text,impressions\r\n' +
    '"9000000000000000001","第一行，含逗号与""引号""\n第二行内容",1234\r\n';
  const rows = parseCsvRfc4180(raw);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].tweet_id, '9000000000000000001');
  assert.ok(rows[0].text.includes('第一行，含逗号与"引号"\n第二行内容'));
  assert.strictEqual(rows[0].impressions, '1234');
});

// 2. 输入校验：负数、非法时间、缺少时区、采样早于发布、精度丢失 ID 与缺失 null vs 真实 0
test('校验器：拒绝异常行，识别 JSON 超长数字精度丢失，严格区分 null 与 0', () => {
  assert.strictEqual(
    detectJsonPrecisionLoss('[{"tweet_id": 9000000000000000001}]').length,
    1,
    '未加引号的超长整数 ID 必须报警拦截'
  );
  assert.strictEqual(
    detectJsonPrecisionLoss('[{"tweet_id": "9000000000000000001"}]').length,
    0
  );

  // 科学计数法 ID 拒绝
  const sci = validateAndNormalizeRow({
    tweet_id: '9.0e+18',
    posted_at: '2026-12-01T01:00:00Z',
    captured_at: '2026-12-03T01:00:00Z',
    post_type: 'original',
    category: '开发实录',
    impressions: '100',
  });
  assert.strictEqual(sci.ok, false);

  // 采样早于发布拒绝
  const early = validateAndNormalizeRow({
    tweet_id: '9000000000000000099',
    posted_at: '2026-12-03T01:00:00Z',
    captured_at: '2026-12-01T01:00:00Z',
    post_type: 'original',
    category: '开发实录',
    impressions: '100',
  });
  assert.strictEqual(early.ok, false);

  // 负数拒绝
  const neg = validateAndNormalizeRow({
    tweet_id: '9000000000000000098',
    posted_at: '2026-12-01T01:00:00Z',
    captured_at: '2026-12-03T01:00:00Z',
    post_type: 'original',
    category: '开发实录',
    impressions: '-1',
  });
  assert.strictEqual(neg.ok, false);

  // 真实 0 保留，缺失字段为 null，未知分类归“未分类”
  const okRow = validateAndNormalizeRow({
    tweet_id: '9000000000000000097',
    posted_at: '2026-12-01T01:00:00Z',
    captured_at: '2026-12-03T01:00:00Z',
    post_type: 'original',
    category: '',
    impressions: '0',
    bookmarks: '0',
    follows: '',
  });
  assert.strictEqual(okRow.ok, true);
  assert.strictEqual(okRow.record.category, '未分类');
  assert.strictEqual(okRow.record.metrics.impressions, 0);
  assert.strictEqual(okRow.record.metrics.bookmarks, 0);
  assert.strictEqual(okRow.record.metrics.follows, null);
});

// 3. Wilson 95% 区间与 3/12 验算示例完全一致
test('统计口径：3/12 Wilson 95% 区间约为 8.9%～53.2%，跨周按北京时间周一归属', () => {
  const w = wilsonInterval(3, 12);
  assert.strictEqual(w.rate, 0.25);
  assert.ok(w.lower >= 0.088 && w.lower <= 0.090, `期望下界约 8.9%，实际 ${w.lower}`);
  assert.ok(w.upper >= 0.531 && w.upper <= 0.534, `期望上界约 53.2%，实际 ${w.upper}`);

  // 北京时间跨周边界：2026-12-06 23:30 +08:00 (W49) vs 2026-12-07 00:30 +08:00 (W50)
  assert.strictEqual(getBeijingIsoWeek(new Date('2026-12-06T15:30:00Z')), '2026-W49');
  assert.strictEqual(getBeijingIsoWeek(new Date('2026-12-06T16:30:00Z')), '2026-W50');
});

// 4. 全景夹具测试：2999 不算爆款 / 3000 算爆款 / 3/12 区间 / 未来隔离 / 缺失关注不为 0 / 幂等 / 确定性 / XSS 转义
test('离线分析全景：基线隔离/2999 vs 3000/3-of-12/低样本高爆款/异常帖/XSS/确定性重跑', () => {
  const dir = createTempDir();
  try {
    const analyticsDir = path.join(dir, 'sandbox_analytics');
    const reportsDir = path.join(dir, 'sandbox_reports');
    const asOf = '2026-12-25T12:00:00+08:00';

    // 首次导入（夹具内含 1 条重复快照行）
    const imp1 = importMetricsFile(FIXTURE_CSV, {
      sandbox: true,
      analyticsDir,
    });
    assert.strictEqual(imp1.applied, true);
    assert.strictEqual(imp1.rowErrors.length, 0);
    assert.strictEqual(imp1.duplicateSkipped, 1, '夹具中重复快照应跳过不重复计数');

    // 二次导入同文件完全幂等
    const imp2 = importMetricsFile(FIXTURE_CSV, {
      sandbox: true,
      analyticsDir,
    });
    assert.strictEqual(imp2.importedSnapshots, 0);
    assert.strictEqual(imp2.duplicateSkipped, imp1.totalRows);

    // 同键不同值冲突检测
    const conflictCsv = path.join(dir, 'conflict.csv');
    fs.writeFileSync(
      conflictCsv,
      'tweet_id,posted_at,captured_at,post_type,category,impressions\n' +
        '"9000000000000000011",2026-11-28T01:00:00Z,2026-11-30T01:00:00Z,original,开发实录,9999\n',
      'utf8'
    );
    const impConflict = importMetricsFile(conflictCsv, { sandbox: true, analyticsDir });
    assert.strictEqual(impConflict.conflicts.length, 1, '同键不同指标必须报冲突且不静默覆盖');

    // 生成报告
    const rep1 = generateReports({
      sandbox: true,
      asOf,
      analyticsDir,
      reportsDir,
    });
    const d = rep1.data;

    // 未来帖（028）绝不出现
    assert.ok(
      !d.all_qualified_posts.some((p) => p.tweet_id === '9000000000000000028'),
      '发布晚于 as-of 的未来帖绝不能进入报告'
    );
    // 非原创帖（029）已分离
    assert.strictEqual(d.non_original_count, 1);
    assert.ok(!d.all_qualified_posts.some((p) => p.tweet_id === '9000000000000000029'));
    // 晚采（026）与待成熟（027）准确入审计清单
    assert.ok(d.audit.late_capture.some((x) => x.tweet_id === '9000000000000000026'));
    assert.ok(d.audit.immature.some((x) => x.tweet_id === '9000000000000000027'));

    // 精确验证基准 1000 下：2999 不算爆款，3000 算爆款
    const post2999 = d.all_period_posts.find((p) => p.tweet_id === '9000000000000000011');
    const post3000 = d.all_period_posts.find((p) => p.tweet_id === '9000000000000000012');
    assert.strictEqual(post2999.baseline_48h, 1000);
    assert.strictEqual(post2999.is_breakout, false, '基准 1000 时 2999 不能算爆款');
    assert.strictEqual(post3000.baseline_48h, 1000, 'post2999 的 11-30 快照不得泄漏进 11-29 发布的 post3000 基准');
    assert.strictEqual(post3000.is_breakout, true, '基准 1000 时 3000 必须算爆款');

    // 开发实录 12 条爆 3 条，Wilson 区间约 8.9%～53.2%
    const devCat = d.category_summaries.find((c) => c.group === '开发实录');
    assert.strictEqual(devCat.baselined_n, 12);
    assert.strictEqual(devCat.breakouts, 3);
    assert.strictEqual(devCat.breakout_rate, 0.25);
    assert.ok(devCat.wilson_lower >= 0.088 && devCat.wilson_lower <= 0.090);
    assert.ok(devCat.wilson_upper >= 0.531 && devCat.wilson_upper <= 0.534);
    assert.strictEqual(devCat.tier, '可参与推荐排序');

    // 低样本高爆款率（日常吐槽 1/2 = 50%）不进入推荐排序，且去最高帖后中位数下降
    const banterCat = d.category_summaries.find((c) => c.group === '日常吐槽');
    assert.strictEqual(banterCat.baselined_n, 2);
    assert.strictEqual(banterCat.breakouts, 1);
    assert.strictEqual(banterCat.tier, '样本不足');
    assert.strictEqual(banterCat.without_top1.median_impressions, 1000);
    assert.strictEqual(d.steady_leader.group, '开发实录');

    // 真实零曝光帖（025）保留且不报错
    const zeroPost = d.all_period_posts.find((p) => p.tweet_id === '9000000000000000025');
    assert.ok(zeroPost);
    assert.strictEqual(zeroPost.impressions_48h, 0);

    // 缺失关注数不能输出为 0
    assert.strictEqual(d.overall.follows_per_1000.value, null);
    assert.ok(rep1.markdown.includes('无法判断涨粉'));
    assert.ok(!rep1.markdown.includes('每千曝光新增关注 0'));

    // 同一观点重写配对（idea_001）
    assert.strictEqual(d.rewrite_pairs.length, 1);
    assert.strictEqual(d.rewrite_pairs[0].idea_id, 'idea_001');

    // 确定性：相同输入与 as-of 重跑字节级一致
    const rep2 = generateReports({ sandbox: true, asOf, analyticsDir, reportsDir });
    assert.strictEqual(rep1.markdown, rep2.markdown, '同输入与 as-of 重跑 Markdown 应完全一致');
    assert.strictEqual(rep1.html, rep2.html, '同输入与 as-of 重跑 HTML 应完全一致');

    // 离线 HTML 安全校验：零外链 CDN，恶意 <script> 载荷在 DOM 与内嵌 JSON 中均被严格转义
    assert.ok(!rep1.html.includes('https://cdn'), '离线看板不得依赖外部 CDN');
    assert.ok(!rep1.html.includes('<script>alert("xss")</script>'), '未转义的 script 载荷绝不能出现在 HTML 中');
    assert.ok(!rep1.html.includes('<img src=x onerror=alert(1)>'), '未转义的 onerror 载荷绝不能出现在 HTML 中');
    assert.ok(rep1.html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'HTML 卡片中应出现实体转义后的安全文本');
    assert.ok(rep1.html.includes('\\u003cscript\\u003e'), '内嵌 JSON 脚本中应出现 Unicode 转义的 \\u003cscript\\u003e');
  } finally {
    cleanupTempDir(dir);
  }
});

// 5. 无数据状态优雅降级
test('离线分析：无数据状态不报错并明确标注数据不足', () => {
  const dir = createTempDir();
  try {
    const rep = generateReports({
      sandbox: true,
      asOf: '2026-12-25T12:00:00+08:00',
      analyticsDir: path.join(dir, 'empty_analytics'),
      reportsDir: path.join(dir, 'empty_reports'),
    });
    assert.strictEqual(rep.data.all_period_posts.length, 0);
    assert.ok(rep.markdown.includes('数据不足'));
    assert.ok(fs.existsSync(rep.htmlPath));
  } finally {
    cleanupTempDir(dir);
  }
});

// 6. 正式导入确认机制与幂等登记 ideas.json
test('正式导入：无 --confirm 仅预检；--confirm 幂等登记 ideas.json 且后续快照不重复追加', () => {
  const dir = createTempDir();
  try {
    const ideasPath = path.join(dir, 'ideas.json');
    const analyticsDir = path.join(dir, 'formal_analytics');
    const csvPath = path.join(dir, 'formal.csv');

    fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ideas.json'), ideasPath);
    const beforeHash = sha256File(ideasPath);

    fs.writeFileSync(
      csvPath,
      'tweet_id,idea_id,posted_at,captured_at,post_type,category,hook,format,text,impressions,bookmarks,follows\n' +
        '"9000000000000000801",idea_001,2026-12-20T01:00:00Z,2026-12-22T01:00:00Z,original,踩坑避雷,自嘲,纯文字,"真实发布的帖子正文",1500,18,\n',
      'utf8'
    );

    // 未带 --confirm 仅预检，不写正式库
    const dry = importMetricsFile(csvPath, { sandbox: false, confirm: false, analyticsDir, ideasPath });
    assert.strictEqual(dry.applied, false);
    assert.strictEqual(dry.formalIdeaUpdates.length, 1);
    assert.strictEqual(sha256File(ideasPath), beforeHash);

    // 带 --confirm 写入一次正式历史
    const confirmed = importMetricsFile(csvPath, { sandbox: false, confirm: true, analyticsDir, ideasPath });
    assert.strictEqual(confirmed.applied, true);
    assert.strictEqual(confirmed.recordedIdeaCount, 1);
    const updatedIdeas = loadIdeas(ideasPath);
    assert.strictEqual(updatedIdeas[0].post_count, 1);
    assert.strictEqual(updatedIdeas[0].history[0].tweet_id, '9000000000000000801');

    // 7d 后续快照导入，只更新分析库，绝不重复向 ideas.json 追加历史
    const csv7d = path.join(dir, 'formal_7d.csv');
    fs.writeFileSync(
      csv7d,
      'tweet_id,idea_id,posted_at,captured_at,post_type,category,hook,format,text,impressions,bookmarks,follows\n' +
        '"9000000000000000801",idea_001,2026-12-20T01:00:00Z,2026-12-27T01:00:00Z,original,踩坑避雷,自嘲,纯文字,"真实发布的帖子正文",2600,30,\n',
      'utf8'
    );
    const snap7d = importMetricsFile(csv7d, { sandbox: false, confirm: true, analyticsDir, ideasPath });
    assert.strictEqual(snap7d.importedSnapshots, 1);
    assert.strictEqual(snap7d.recordedIdeaCount, 0);
    assert.strictEqual(loadIdeas(ideasPath)[0].post_count, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

// 7. 经验生命周期与提示词注入严格隔离（未批准/已撤销/过期/无证据/沙盒均不进提示词）
test('insights：未批准/已撤销/过期/无证据/沙盒经验不进提示词，仅合法已批准经验生效', async () => {
  const dir = createTempDir();
  try {
    const insightsPath = path.join(dir, 'insights.json');
    const now = new Date('2026-12-25T12:00:00Z');

    upsertProposedInsights(insightsPath, [
      {
        id: 'rule_valid_01',
        scope: '开发实录',
        hypothesis: '开发实录先展示实机效果再讲改动，收藏率更高',
        metric: 'bookmarks_per_1000',
        evidence_post_ids: ['9000000000000000011', '9000000000000000012'],
        report_id: '2026-W52',
        sample_size: 12,
        review_after_days: 28,
        is_sandbox: false,
      },
      {
        id: 'rule_sandbox_01',
        scope: '开发实录',
        hypothesis: '沙盒合成经验绝不能进入正式提示词',
        metric: 'bookmarks_per_1000',
        evidence_post_ids: ['9000000000000000011'],
        report_id: '2026-W52',
        sample_size: 10,
        review_after_days: 28,
        is_sandbox: true,
      },
      {
        id: 'rule_no_evidence',
        scope: '开发实录',
        hypothesis: '无证据空样例',
        metric: 'bookmarks_per_1000',
        evidence_post_ids: [],
        report_id: 'demo',
        sample_size: 0,
      },
    ]);

    // 无证据样例不会写入候选
    assert.ok(!loadInsights(insightsPath).some((i) => i.id === 'rule_no_evidence'));

    // 未批准前 active 为空
    assert.strictEqual(getActiveInsights({ insightsPath, scope: '开发实录', now }).length, 0);

    // 禁止将沙盒经验批准进入正式写作
    assert.throws(() => approveInsight('rule_sandbox_01', { insightsPath, now }), /沙盒合成数据/);

    // 批准合法经验 -> 仅匹配同分类生效
    approveInsight('rule_valid_01', { insightsPath, now });
    const activeDev = getActiveInsights({ insightsPath, scope: '开发实录', now });
    assert.strictEqual(activeDev.length, 1);
    assert.strictEqual(getActiveInsights({ insightsPath, scope: '日常吐槽', now }).length, 0);

    // 注入 rewriter 提示词并记录采用的规则 ID
    const rewritten = await rewriteIdea(
      {
        idea: { id: 'i1', category: '开发实录', style: '原味', idea: '今晚调好了 ECHO 桌面置顶和鼠标穿透。' },
        mode: 'new',
        angle: '原味',
        round: 1,
      },
      { mockLlm: true, activeInsights: activeDev }
    );
    assert.ok(rewritten.userPrompt.includes('rule_valid_01'));
    assert.deepStrictEqual(rewritten.appliedInsightIds, ['rule_valid_01']);

    // 过期后（+29天）自动失效
    const expiredNow = new Date(now.getTime() + 29 * 24 * 3600 * 1000);
    assert.strictEqual(getActiveInsights({ insightsPath, scope: '开发实录', now: expiredNow }).length, 0);

    // 撤销后立即失效
    revokeInsight('rule_valid_01', '后续复盘收藏率回落', { insightsPath, now });
    assert.strictEqual(getActiveInsights({ insightsPath, scope: '开发实录', now }).length, 0);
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
  console.log(`\n[M0.2 Analytics/Insights] 总计：${passed}/${tests.length} 项测试通过`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

runAll();
