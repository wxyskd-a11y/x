'use strict';

const fs = require('node:fs');
const path = require('node:path');

function formatLocalTimestamp(date, timezone = 'Asia/Shanghai') {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch (_) {
    return date.toISOString();
  }
}

function appendDryRunPreview(previewPath, payload) {
  const dir = path.dirname(previewPath);
  fs.mkdirSync(dir, { recursive: true });

  const exists = fs.existsSync(previewPath);
  const header = exists
    ? ''
    : '# X-Auto-Echo Dry Run Preview\n\n> 本文件由干跑模式自动生成，用于人工审查三版候选稿、风控提示与审核备注（绝不调用真实 X API，绝不修改正式观点库）。\n\n';

  const {
    postedAt,
    localTime,
    ideaId,
    draftId,
    isSandbox,
    mode,
    round,
    angle,
    category,
    tweetId,
    weightedLength,
    maxWeightedChars,
    provider,
    text,
    candidates = [],
    reviewNotes = [],
    incrementalSummary = '',
    appliedInsightIds = [],
    blockedReason = null,
  } = payload;

  const lines = [
    `## [${localTime}] ${isSandbox ? '[SANDBOX] ' : ''}${ideaId} · ${mode === 'new' ? '新观点润色' : '忙时老帖深化'}（第 ${round} 轮）`,
    '',
    `- **草稿 ID**: \`${draftId || 'N/A'}\``,
    `- **模拟 ID**: \`${tweetId}\``,
    `- **UTC 时间**: \`${postedAt}\``,
    `- **分类 / 模式 / 角度**: ${category || '未分类'} / \`${mode}\` / ${angle}`,
    `- **主选加权字数**: ${weightedLength} / ${maxWeightedChars}`,
    `- **生成来源**: \`${provider}\``,
  ];

  if (appliedInsightIds.length > 0) {
    lines.push(`- **采用经验 ID**: \`${appliedInsightIds.join(', ')}\``);
  }
  if (incrementalSummary) {
    lines.push(`- **相对历史增量**: ${incrementalSummary}`);
  }
  if (blockedReason) {
    lines.push(`- **拦截状态**: \`${blockedReason}\``);
  }
  lines.push('');

  if (candidates.length > 0) {
    for (const c of candidates) {
      const g = c.guardResult || {};
      const statusTag = g.ok === false ? `已拦截（${g.reason}）` : `通过（${g.weightedLength ?? 0}/${maxWeightedChars}）`;
      lines.push(`### 候选 · ${c.label || c.variant}（${c.variant}）｜开头：${c.hook || '默认'}｜${statusTag}`);
      lines.push('');
      const bodyText = g.text || c.text || '';
      for (const line of bodyText.split('\n')) {
        lines.push(line.length > 0 ? `> ${line}` : '>');
      }
      lines.push('');

      const itemNotes = [];
      if (g.truncated) {
        itemNotes.push('已按句子/字素边界自动缩短，请核对原稿');
      }
      if (g.strippedUrls > 0) {
        itemNotes.push(`已剥离 ${g.strippedUrls} 处链接`);
      }
      if (g.strippedTags > 0) {
        itemNotes.push(`已清理 ${g.strippedTags} 个 #Tag`);
      }
      if (Array.isArray(g.ambiguousLinks) && g.ambiguousLinks.length > 0) {
        itemNotes.push(`存疑域名/代码名需人工确认：${g.ambiguousLinks.join(', ')}`);
      }
      if (Array.isArray(g.bannedMatches) && g.bannedMatches.length > 0) {
        itemNotes.push(
          `套话提示（可按意图保留或改写）：${g.bannedMatches.map((m) => `「${m.phrase}」`).join('、')}`
        );
      }
      if (itemNotes.length > 0) {
        lines.push(`*候选风控提示*：${itemNotes.join('；')}`);
        lines.push('');
      }
    }
  } else if (text) {
    for (const line of text.split('\n')) {
      lines.push(line.length > 0 ? `> ${line}` : '>');
    }
    lines.push('');
  }

  if (reviewNotes.length > 0) {
    lines.push('**审核备注（不进入正文）**');
    for (const note of reviewNotes) {
      lines.push(`- ${note}`);
    }
    lines.push('');
  }

  lines.push('---', '');
  fs.appendFileSync(previewPath, header + lines.join('\n'), 'utf8');
}

async function publish(options) {
  const {
    text,
    selection,
    settings = {},
    previewPath,
    now = new Date(),
    weightedLength = 0,
    provider = 'unknown',
    draftId = null,
    isSandbox = true,
    candidates = [],
    reviewNotes = [],
    incrementalSummary = '',
    appliedInsightIds = [],
    blockedReason = null,
  } = options;

  // M0 / M0.1 / M0.2 硬性约束：settings.dry_run 必须严格为 true，禁用真实发帖
  if (settings.dry_run !== true) {
    return {
      ok: false,
      dryRun: false,
      reason: 'm0_real_publish_disabled',
      error:
        '当前阶段（M0.1/M0.2）严格禁止真实调用 X API 发帖，请保持 config/settings.json 中 dry_run=true。',
    };
  }

  const postedAt = now.toISOString();
  const tweetId = `dry_run_${selection.round}`;
  const localTime = formatLocalTimestamp(now, settings.timezone || 'Asia/Shanghai');

  appendDryRunPreview(previewPath, {
    postedAt,
    localTime,
    ideaId: selection.idea.id,
    draftId,
    isSandbox,
    mode: selection.mode,
    round: selection.round,
    angle: selection.angle,
    category: selection.idea.category || '未分类',
    tweetId,
    weightedLength,
    maxWeightedChars: settings.max_weighted_chars ?? 280,
    provider,
    text,
    candidates,
    reviewNotes,
    incrementalSummary,
    appliedInsightIds,
    blockedReason,
  });

  return {
    ok: true,
    dryRun: true,
    tweetId,
    postedAt,
    previewPath,
  };
}

module.exports = {
  formatLocalTimestamp,
  appendDryRunPreview,
  publish,
};
