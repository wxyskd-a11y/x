'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, saveJsonAtomic } = require('./store');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_INSIGHTS_PATH = path.join(ROOT_DIR, 'data', 'analytics', 'insights.json');

function loadInsights(insightsPath = DEFAULT_INSIGHTS_PATH) {
  if (!insightsPath || !fs.existsSync(insightsPath)) {
    return [];
  }
  const parsed = readJson(insightsPath);
  return Array.isArray(parsed) ? parsed : [];
}

function saveInsights(insightsPath, list) {
  saveJsonAtomic(insightsPath, list);
}

function hasValidEvidence(insight) {
  if (!insight || typeof insight !== 'object') {
    return false;
  }
  const ids = Array.isArray(insight.evidence_post_ids)
    ? insight.evidence_post_ids.filter((id) => typeof id === 'string' && id.trim().length > 0)
    : [];
  const sampleSize = Number(insight.sample_size);
  return ids.length > 0 && Number.isFinite(sampleSize) && sampleSize > 0;
}

function isInsightExpired(insight, now = new Date()) {
  if (!insight || !insight.approved_at) {
    return true;
  }
  const approvedMs = new Date(insight.approved_at).getTime();
  if (!Number.isFinite(approvedMs)) {
    return true;
  }
  const reviewDays = Number.isFinite(insight.review_after_days)
    ? insight.review_after_days
    : 28;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  return nowMs > approvedMs + reviewDays * 24 * 3600 * 1000;
}

function getActiveInsights(options = {}) {
  const insightsPath = options.insightsPath || DEFAULT_INSIGHTS_PATH;
  const scope = options.scope || null;
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const all = Array.isArray(options.insights) ? options.insights : loadInsights(insightsPath);

  return all.filter((ins) => {
    if (!ins || ins.status !== 'approved') {
      return false;
    }
    // 无证据的样例永不生效
    if (!hasValidEvidence(ins)) {
      return false;
    }
    // 合成/沙盒标记经验绝不进入正式提示词
    if (ins.is_sandbox === true || ins.report_id === 'demo') {
      return false;
    }
    // 到期自动失效，需重新复核
    if (isInsightExpired(ins, now)) {
      return false;
    }
    if (scope && ins.scope && ins.scope !== '全局' && ins.scope !== scope) {
      return false;
    }
    return true;
  });
}

function upsertProposedInsights(insightsPath, candidates) {
  const existing = loadInsights(insightsPath);
  const byId = new Map(existing.map((item) => [item.id, item]));
  let added = 0;

  for (const cand of candidates) {
    if (!cand || !cand.id) {
      continue;
    }
    // 报告只生成 proposed 候选，且必须附真实样本证据
    if (!hasValidEvidence(cand)) {
      continue;
    }
    const prev = byId.get(cand.id);
    if (prev) {
      // 已批准或已撤销的经验不被重复报告覆盖状态
      if (prev.status === 'approved' || prev.status === 'revoked') {
        continue;
      }
      byId.set(cand.id, { ...prev, ...cand, status: 'proposed' });
    } else {
      byId.set(cand.id, {
        ...cand,
        status: 'proposed',
        approved_at: null,
        revoked_at: null,
        revoke_reason: null,
      });
      added += 1;
    }
  }

  const next = Array.from(byId.values());
  saveInsights(insightsPath, next);
  return { added, total: next.length, insights: next };
}

function approveInsight(id, options = {}) {
  const insightsPath = options.insightsPath || DEFAULT_INSIGHTS_PATH;
  const now = options.now instanceof Date ? options.now : new Date();
  const list = loadInsights(insightsPath);
  const idx = list.findIndex((item) => item && item.id === id);
  if (idx < 0) {
    throw new Error(`未找到经验候选：${id}`);
  }
  const target = list[idx];
  if (!hasValidEvidence(target)) {
    throw new Error(`经验 ${id} 缺少真实样本证据（evidence_post_ids / sample_size），禁止批准生效`);
  }
  if (target.is_sandbox === true && options.allowSandbox !== true) {
    throw new Error(`经验 ${id} 来自沙盒合成数据，禁止批准进入正式写作提示词`);
  }

  const updated = {
    ...target,
    status: 'approved',
    approved_at: now.toISOString(),
    revoked_at: null,
    revoke_reason: null,
  };
  list[idx] = updated;
  saveInsights(insightsPath, list);
  return updated;
}

function revokeInsight(id, reason = '作者主动撤销', options = {}) {
  const insightsPath = options.insightsPath || DEFAULT_INSIGHTS_PATH;
  const now = options.now instanceof Date ? options.now : new Date();
  const list = loadInsights(insightsPath);
  const idx = list.findIndex((item) => item && item.id === id);
  if (idx < 0) {
    throw new Error(`未找到经验记录：${id}`);
  }
  const updated = {
    ...list[idx],
    status: 'revoked',
    revoked_at: now.toISOString(),
    revoke_reason: String(reason || '作者主动撤销'),
  };
  list[idx] = updated;
  saveInsights(insightsPath, list);
  return updated;
}

function parseInsightsArgs(argv) {
  const cmd = argv[0] || 'list';
  const args = {
    cmd,
    id: null,
    reason: '作者主动撤销',
    sandbox: false,
    insightsPath: null,
  };

  let idx = 1;
  if (cmd === 'approve' || cmd === 'revoke') {
    args.id = argv[1];
    idx = 2;
  }

  for (let i = idx; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--sandbox') {
      args.sandbox = true;
    } else if (token === '--reason') {
      args.reason = argv[i + 1] || args.reason;
      i += 1;
    } else if (token === '--file') {
      args.insightsPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--help' || token === '-h') {
      args.cmd = 'help';
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  if (!args.insightsPath) {
    args.insightsPath = args.sandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'analytics', 'insights.json')
      : DEFAULT_INSIGHTS_PATH;
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseInsightsArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[参数错误] ${err.message}`);
    process.exit(1);
  }

  if (args.cmd === 'help') {
    console.log(
      [
        'X-Auto-Echo 经验管理 CLI',
        '',
        '用法：',
        '  node src/insights.js list [--sandbox]',
        '  node src/insights.js approve <rule_id> [--sandbox]',
        '  node src/insights.js revoke <rule_id> [--reason "理由"] [--sandbox]',
      ].join('\n')
    );
    return;
  }

  try {
    if (args.cmd === 'list') {
      const all = loadInsights(args.insightsPath);
      if (all.length === 0) {
        console.log('[Insights] 当前暂无经验候选或已批准经验。');
        return;
      }
      console.log(`[Insights] 共 ${all.length} 条记录（${args.insightsPath}）：`);
      for (const item of all) {
        const expired = item.status === 'approved' && isInsightExpired(item) ? ' [已过期]' : '';
        console.log(
          `  - ${item.id} | status=${item.status}${expired} | scope=${item.scope} | n=${item.sample_size} | ${item.hypothesis}`
        );
      }
      return;
    }

    if (args.cmd === 'approve') {
      if (!args.id) {
        throw new Error('approve 需要指定经验 ID');
      }
      const res = approveInsight(args.id, {
        insightsPath: args.insightsPath,
        allowSandbox: args.sandbox,
      });
      console.log(`[Insights] 已批准经验 ${res.id}（scope=${res.scope}，有效期 ${res.review_after_days || 28} 天）`);
      return;
    }

    if (args.cmd === 'revoke') {
      if (!args.id) {
        throw new Error('revoke 需要指定经验 ID');
      }
      const res = revokeInsight(args.id, args.reason, { insightsPath: args.insightsPath });
      console.log(`[Insights] 已撤销经验 ${res.id}（原因：${res.revoke_reason}）`);
      return;
    }

    throw new Error(`未知子命令：${args.cmd}`);
  } catch (err) {
    console.error(`[Insights] 操作失败：${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  loadInsights,
  saveInsights,
  hasValidEvidence,
  isInsightExpired,
  getActiveInsights,
  upsertProposedInsights,
  approveInsight,
  revokeInsight,
};
