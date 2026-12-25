'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadSettings, loadIdeas, readJson } = require('./store');
const { listDrafts } = require('./review');
const { loadInsights } = require('./insights');
const { buildAnalyticsReportData, median } = require('./analytics');

const ROOT_DIR = path.resolve(__dirname, '..');

const TARGET_CATEGORY_MIX = {
  开发实录: 0.3,
  'AI 工作流': 0.2,
  踩坑避雷: 0.2,
  日常吐槽: 0.2,
  个人观点: 0.1,
};

function computeRate(posts, key) {
  let sumM = 0;
  let sumImp = 0;
  let n = 0;
  for (const p of posts) {
    const imp = p.impressions_48h;
    const val = p.metrics_48h ? p.metrics_48h[key] : null;
    if (val !== null && val !== undefined && Number.isFinite(imp) && imp > 0) {
      sumM += val;
      sumImp += imp;
      n += 1;
    }
  }
  return n > 0 && sumImp > 0 ? Number(((1000 * sumM) / sumImp).toFixed(2)) : null;
}

function summarizeSlice(posts) {
  const imps = posts.map((p) => p.impressions_48h).filter(Number.isFinite);
  const baselined = posts.filter((p) => p.is_breakout !== null);
  const breakouts = baselined.filter((p) => p.is_breakout === true).length;
  return {
    n: posts.length,
    median_impressions: median(imps),
    breakout_rate: baselined.length > 0 ? Number((breakouts / baselined.length).toFixed(4)) : null,
    bookmarks_per_1000: computeRate(posts, 'bookmarks'),
  };
}

function classifyTrend(prev, curr) {
  if (prev.n < 2 || curr.n < 2) {
    return { status: '样本不足', note: '前后周期样本均需至少 2 条才做跨周期对比' };
  }
  const impRatio =
    prev.median_impressions && prev.median_impressions > 0 && curr.median_impressions !== null
      ? curr.median_impressions / prev.median_impressions
      : null;
  const bmRatio =
    prev.bookmarks_per_1000 && prev.bookmarks_per_1000 > 0 && curr.bookmarks_per_1000 !== null
      ? curr.bookmarks_per_1000 / prev.bookmarks_per_1000
      : null;

  const primaryRatio = bmRatio !== null ? bmRatio : impRatio;
  if (primaryRatio === null) {
    return { status: '基本持平', note: '缺少可比指标基线' };
  }
  if ((impRatio !== null && impRatio >= 1.25) || (bmRatio !== null && bmRatio >= 1.25)) {
    return { status: '新晋上升', note: '近期表现较上一周期提升 >=25%，值得加码验证' };
  }
  if ((impRatio !== null && impRatio <= 0.75) || (bmRatio !== null && bmRatio <= 0.75)) {
    return { status: '衰减警惕', note: '近期较上一周期下滑 >=25%，建议换切入角度或观察原因' };
  }
  return { status: '持续有效', note: '跨两个周期保持稳定，未出现明显衰减' };
}

function computeCrossPeriodValidation(qualifiedPosts, asOfIso, windowDays = 14) {
  const sorted = [...(qualifiedPosts || [])].sort(
    (a, b) => new Date(a.posted_at).getTime() - new Date(b.posted_at).getTime()
  );
  if (sorted.length < 4) {
    return {
      split_mode: 'insufficient',
      previous_count: 0,
      recent_count: sorted.length,
      by_category: [],
      by_hook: [],
      by_format: [],
      by_time_slot: [],
    };
  }

  const asOfMs = new Date(asOfIso).getTime();
  const recentStartMs = asOfMs - windowDays * 24 * 3600 * 1000;
  const prevStartMs = recentStartMs - windowDays * 24 * 3600 * 1000;

  let recentPosts = sorted.filter((p) => new Date(p.posted_at).getTime() >= recentStartMs);
  let prevPosts = sorted.filter((p) => {
    const t = new Date(p.posted_at).getTime();
    return t >= prevStartMs && t < recentStartMs;
  });
  let splitMode = `rolling_${windowDays}d`;

  // 若滚动窗口有一侧样本过少，自动按时间中位切分前后两半做跨期对照
  if (recentPosts.length < 2 || prevPosts.length < 2) {
    const mid = Math.floor(sorted.length / 2);
    prevPosts = sorted.slice(0, mid);
    recentPosts = sorted.slice(mid);
    splitMode = 'chronological_halves';
  }

  const compareDim = (fieldFn) => {
    const keys = new Set([...prevPosts.map(fieldFn), ...recentPosts.map(fieldFn)]);
    const rows = [];
    for (const key of keys) {
      const pSlice = summarizeSlice(prevPosts.filter((p) => fieldFn(p) === key));
      const rSlice = summarizeSlice(recentPosts.filter((p) => fieldFn(p) === key));
      const verdict = classifyTrend(pSlice, rSlice);
      rows.push({
        label: key,
        previous: pSlice,
        recent: rSlice,
        status: verdict.status,
        note: verdict.note,
      });
    }
    const order = { 新晋上升: 3, 持续有效: 2, 基本持平: 1, 衰减警惕: 0, 样本不足: -1 };
    return rows.sort((a, b) => (order[b.status] ?? -1) - (order[a.status] ?? -1) || b.recent.n - a.recent.n);
  };

  return {
    split_mode: splitMode,
    previous_count: prevPosts.length,
    recent_count: recentPosts.length,
    by_category: compareDim((p) => p.category || '未分类'),
    by_hook: compareDim((p) => p.hook || '未标注'),
    by_format: compareDim((p) => p.format || '纯文字'),
    by_time_slot: compareDim((p) => p.time_slot || '未知时段'),
  };
}

function evaluateApprovedInsights(insights, qualifiedPosts, drafts = []) {
  const approved = (insights || []).filter((i) => i && i.status === 'approved');
  const draftByTweetId = new Map();
  for (const d of drafts || []) {
    if (d && d.recorded_tweet_id) {
      draftByTweetId.set(String(d.recorded_tweet_id), d);
    }
  }

  return approved.map((ins) => {
    const approvedMs = ins.approved_at ? new Date(ins.approved_at).getTime() : NaN;
    const scopePosts = (qualifiedPosts || []).filter(
      (p) => !ins.scope || ins.scope === '全局' || p.category === ins.scope
    );

    const beforePosts = Number.isFinite(approvedMs)
      ? scopePosts.filter((p) => new Date(p.posted_at).getTime() < approvedMs)
      : [];
    const afterPosts = Number.isFinite(approvedMs)
      ? scopePosts.filter((p) => new Date(p.posted_at).getTime() >= approvedMs)
      : [];
    const explicitApplied = afterPosts.filter((p) => {
      const d = draftByTweetId.get(String(p.tweet_id));
      return d && Array.isArray(d.applied_insight_ids) && d.applied_insight_ids.includes(ins.id);
    });

    const beforeStat = summarizeSlice(beforePosts);
    const afterStat = summarizeSlice(afterPosts);

    let action = '样本待积累';
    let tradeoff = null;
    if (afterStat.n >= 3 && beforeStat.n >= 2) {
      const impUp =
        beforeStat.median_impressions > 0 && afterStat.median_impressions !== null
          ? afterStat.median_impressions / beforeStat.median_impressions
          : null;
      const bmUp =
        beforeStat.bookmarks_per_1000 > 0 && afterStat.bookmarks_per_1000 !== null
          ? afterStat.bookmarks_per_1000 / beforeStat.bookmarks_per_1000
          : null;

      if (impUp !== null && impUp >= 1.15 && bmUp !== null && bmUp < 0.85) {
        tradeoff = '曝光提升但收藏率下降，注意是否存在“只刷流量不留人”的代价';
      }

      const keyRatio = ins.metric === 'bookmarks_per_1000' ? (bmUp ?? impUp) : (impUp ?? bmUp);
      if (keyRatio !== null && keyRatio < 0.8) {
        action = '建议复核或撤销';
      } else {
        action = '建议继续保留';
      }
    }

    return {
      id: ins.id,
      scope: ins.scope,
      hypothesis: ins.hypothesis,
      approved_at: ins.approved_at,
      before: beforeStat,
      after: afterStat,
      explicit_applied_n: explicitApplied.length,
      recommendation: action,
      tradeoff,
    };
  });
}

function analyzePersonalStylePreferences(drafts, examples, qualifiedPosts) {
  const formalDrafts = (drafts || []).filter((d) => d && !d.is_sandbox);
  const variantCounts = { original: 0, banter: 0, technical: 0 };
  let editedCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;

  for (const d of formalDrafts) {
    if (d.selected_variant && variantCounts[d.selected_variant] !== undefined) {
      variantCounts[d.selected_variant] += 1;
    }
    if (d.edited_by_author) editedCount += 1;
    if (d.status === 'approved' || d.status === 'recorded') approvedCount += 1;
    if (d.status === 'needs_revision') rejectedCount += 1;
  }

  const totalDrafts = formalDrafts.length;
  const preferredVariant =
    totalDrafts > 0
      ? Object.entries(variantCounts).sort((a, b) => b[1] - a[1])[0][0]
      : null;

  // 结合真实发布帖看哪种开头 / 形式 / 长度 / 提问表现最好
  const rankByBookmarks = (fieldFn) => {
    const map = new Map();
    for (const p of qualifiedPosts || []) {
      const k = fieldFn(p);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(p);
    }
    return Array.from(map.entries())
      .map(([label, items]) => ({
        label,
        n: items.length,
        median_impressions: median(items.map((x) => x.impressions_48h)),
        bookmarks_per_1000: computeRate(items, 'bookmarks'),
      }))
      .filter((r) => r.n >= 2)
      .sort((a, b) => (b.bookmarks_per_1000 ?? -1) - (a.bookmarks_per_1000 ?? -1) || (b.median_impressions ?? -1) - (a.median_impressions ?? -1));
  };

  const topHooks = rankByBookmarks((p) => p.hook || '未标注');
  const topFormats = rankByBookmarks((p) => p.format || '纯文字');
  const topSlots = rankByBookmarks((p) => p.time_slot || '未知时段');
  const topLengths = rankByBookmarks((p) => p.length_bucket || '未知');

  const suggestions = [];
  if (preferredVariant) {
    const labelMap = { original: '原味版', banter: '吐槽版', technical: '技术版' };
    const ratio = Math.round((variantCounts[preferredVariant] / totalDrafts) * 100);
    suggestions.push(
      `你在审稿中最偏爱「${labelMap[preferredVariant]}」（占比 ${ratio}%，共 ${totalDrafts} 份正式草稿，手改率 ${Math.round((editedCount / totalDrafts) * 100)}%），可以把满意的手改成品点「★ 记为我的文风」持续喂给样例库。`
    );
  } else {
    suggestions.push('暂无足够正式选稿记录，先用工作台选几轮三版候选即可自动生成你的风格偏好画像。');
  }

  if (topHooks[0]) {
    suggestions.push(
      `真实数据中「${topHooks[0].label}」开头表现最靠前（n=${topHooks[0].n}，曝光中位 ${topHooks[0].median_impressions}，每千曝光收藏 ${topHooks[0].bookmarks_per_1000 ?? '无数据'}）。`
    );
  }
  if (topFormats[0]) {
    suggestions.push(
      `表现最稳的载体形式是「${topFormats[0].label}」（n=${topFormats[0].n}，每千曝光收藏 ${topFormats[0].bookmarks_per_1000 ?? '无数据'}）。`
    );
  }
  if (topSlots[0]) {
    suggestions.push(`历史表现最佳时段参考：「${topSlots[0].label}」（n=${topSlots[0].n}）。`);
  }

  return {
    total_formal_drafts: totalDrafts,
    approved_or_recorded: approvedCount,
    rejected: rejectedCount,
    hand_edit_rate: totalDrafts > 0 ? Number((editedCount / totalDrafts).toFixed(3)) : null,
    variant_counts: variantCounts,
    preferred_variant: preferredVariant,
    approved_examples_count: Array.isArray(examples)
      ? examples.filter((e) => e && e.approved_by_author === true).length
      : 0,
    top_hooks: topHooks.slice(0, 3),
    top_formats: topFormats.slice(0, 3),
    top_time_slots: topSlots.slice(0, 3),
    top_lengths: topLengths.slice(0, 3),
    suggestions,
  };
}

function generateNextWeekTopicRecommendations(ideas, reportData, crossPeriod, styleProfile, nowDate) {
  const periodPosts = reportData.all_period_posts || [];
  const totalPeriod = periodPosts.length;

  // 1. 计算近 28 天分类占比缺口
  const actualCounts = {};
  for (const p of periodPosts) {
    const cat = p.category || '未分类';
    actualCounts[cat] = (actualCounts[cat] || 0) + 1;
  }

  const mixGaps = Object.entries(TARGET_CATEGORY_MIX).map(([cat, targetRatio]) => {
    const actualCount = actualCounts[cat] || 0;
    const actualRatio = totalPeriod > 0 ? actualCount / totalPeriod : 0;
    return {
      category: cat,
      target_ratio: targetRatio,
      actual_count: actualCount,
      actual_ratio: Number(actualRatio.toFixed(3)),
      gap: Number((targetRatio - actualRatio).toFixed(3)),
    };
  });

  const underServedCats = new Set(mixGaps.filter((g) => g.gap >= 0.08).map((g) => g.category));
  const risingCats = new Set(
    (crossPeriod.by_category || [])
      .filter((c) => c.status === '新晋上升' || c.status === '持续有效')
      .map((c) => c.label)
  );
  const topSlot = styleProfile.top_time_slots[0] ? styleProfile.top_time_slots[0].label : '18:00档(17-20)';
  const topHook = styleProfile.top_hooks[0] ? styleProfile.top_hooks[0].label : '反差吐槽';
  const topFormat = styleProfile.top_formats[0] ? styleProfile.top_formats[0].label : '纯文字/实机录屏';

  // 2. 为素材库里可发的观点做数据驱动推荐排序（作者保留最终决定权）
  const nowMs = nowDate.getTime();
  const eligibleIdeas = (ideas || []).filter((item) => {
    if (!item || !item.idea || !String(item.idea).trim()) return false;
    if (item.status === 'pending') return true;
    if (item.status === 'posted' && item.allow_recycle !== false) {
      const postCount = item.post_count || 0;
      const maxR = item.max_recycles ?? 3;
      if (postCount >= maxR) return false;
      const cooldown = (item.cooldown_hours ?? 168) * 3600 * 1000;
      const lastMs = item.last_posted_at ? new Date(item.last_posted_at).getTime() : 0;
      return nowMs - lastMs >= cooldown;
    }
    return false;
  });

  const recommendedQueue = eligibleIdeas
    .map((item) => {
      let score = 0;
      const reasons = [];
      const cat = item.category || '未分类';

      if (item.status === 'pending') {
        score += 50;
        reasons.push('全新待发观点（优先首发）');
      } else {
        score += 20;
        reasons.push('冷却期满老观点（可换角度深化）');
      }
      if (item.starred) {
        score += 25;
        reasons.push('作者标星爆款素材');
      }
      if (risingCats.has(cat)) {
        score += 18;
        reasons.push(`所属「${cat}」跨周期持续有效/上升`);
      }
      if (underServedCats.has(cat)) {
        score += 12;
        reasons.push(`近期「${cat}」占比偏低，适合补齐内容结构`);
      }
      score += Math.max(0, 10 - (item.priority || 5));

      return {
        idea_id: item.id,
        status: item.status,
        category: cat,
        idea_preview: String(item.idea).slice(0, 68),
        score,
        reasons,
        suggested_slot: topSlot,
        suggested_hook: topHook,
        suggested_format: topFormat,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  // 3. 单变量下周实验建议
  const focusCat =
    (reportData.steady_leader && reportData.steady_leader.group) ||
    (mixGaps.sort((a, b) => b.gap - a.gap)[0] && mixGaps[0].category) ||
    '开发实录';

  const experimentProposal = {
    category: focusCat,
    variable: '开头切入方式（单变量对照）',
    arm_a: '先放实机结果/硬结论',
    arm_b: '先抛毒舌翻车/反差痛点',
    primary_metric: 'bookmarks_per_1000',
    sample_goal_per_arm: 10,
    review_after_days: 28,
    exploration_reserve: '保留约 20% 自由吐槽/随手发空间，无灵感日允许发 0 条',
  };

  return {
    category_mix_gaps: mixGaps,
    recommended_queue: recommendedQueue,
    experiment_proposal: experimentProposal,
    author_decision_note: '以上均为基于本地真实数据的辅助建议，系统绝不自动改人设或自动发帖，由你最终决定。',
  };
}

function buildM3Intelligence(options = {}) {
  const settings = options.settings || loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));
  const analyticsDir = options.analyticsDir || path.join(ROOT_DIR, 'data', 'analytics');
  const sandboxAnalyticsDir =
    options.sandboxAnalyticsDir || path.join(ROOT_DIR, 'data', 'sandbox', 'analytics');
  const ideasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const draftsDir = options.draftsDir || path.join(ROOT_DIR, 'data', 'drafts');
  const examplesPath = options.examplesPath || path.join(ROOT_DIR, 'config', 'writing_examples.json');

  const hasFormal = fs.existsSync(path.join(analyticsDir, 'posts.json'));
  const useSandbox =
    options.sandbox === true ||
    (!hasFormal && fs.existsSync(path.join(sandboxAnalyticsDir, 'posts.json')));
  const activeAnalyticsDir = useSandbox ? sandboxAnalyticsDir : analyticsDir;

  const reportData = buildAnalyticsReportData({
    sandbox: useSandbox,
    analyticsDir: activeAnalyticsDir,
    ideasPath,
    asOf: options.asOf,
    settings,
  });

  const insights = loadInsights(path.join(activeAnalyticsDir, 'insights.json'));
  const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
  const drafts = listDrafts(draftsDir);
  const examples = fs.existsSync(examplesPath) ? readJson(examplesPath) : [];
  const asOfDate = new Date(reportData.as_of);

  const crossPeriod = computeCrossPeriodValidation(
    reportData.all_qualified_posts,
    reportData.as_of,
    options.windowDays || 14
  );
  const insightReviews = evaluateApprovedInsights(insights, reportData.all_qualified_posts, drafts);
  const styleProfile = analyzePersonalStylePreferences(
    drafts,
    examples,
    reportData.all_qualified_posts
  );
  const topicRecommendations = generateNextWeekTopicRecommendations(
    ideas,
    reportData,
    crossPeriod,
    styleProfile,
    asOfDate
  );

  return {
    version: 'm3.0.0',
    source: useSandbox ? 'sandbox' : 'formal',
    as_of: reportData.as_of,
    as_of_beijing: reportData.as_of_beijing,
    report_week: reportData.report_week,
    cross_period: crossPeriod,
    insight_reviews: insightReviews,
    style_profile: styleProfile,
    topic_recommendations: topicRecommendations,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const sandbox = argv.includes('--sandbox');
  const asOfIdx = argv.indexOf('--as-of');
  const asOf = asOfIdx >= 0 ? argv[asOfIdx + 1] : undefined;

  const m3 = buildM3Intelligence({ sandbox, asOf });
  console.log(`[M3 智能复盘] 周次=${m3.report_week}｜数据源=${m3.source}｜跨周期切分=${m3.cross_period.split_mode}（前 ${m3.cross_period.previous_count} 条 vs 近 ${m3.cross_period.recent_count} 条）`);
  console.log('\n【跨周期分类验证】');
  for (const row of m3.cross_period.by_category) {
    console.log(
      `  - ${row.label}: ${row.status} | 前期中位=${row.previous.median_impressions ?? '—'}(n=${row.previous.n}) -> 近期中位=${row.recent.median_impressions ?? '—'}(n=${row.recent.n})`
    );
  }
  console.log('\n【个人风格偏好建议】');
  for (const s of m3.style_profile.suggestions) {
    console.log(`  - ${s}`);
  }
  console.log('\n【下周优先选题建议（作者拍板）】');
  for (const rec of m3.topic_recommendations.recommended_queue) {
    console.log(
      `  - ${rec.idea_id} [${rec.category}] (推荐分 ${rec.score}) | 建议时段=${rec.suggested_slot} | 理由：${rec.reasons.join('；')}`
    );
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  TARGET_CATEGORY_MIX,
  computeCrossPeriodValidation,
  evaluateApprovedInsights,
  analyzePersonalStylePreferences,
  generateNextWeekTopicRecommendations,
  buildM3Intelligence,
};
