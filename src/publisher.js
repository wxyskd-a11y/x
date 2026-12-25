'use strict';

const fs = require('fs');
const path = require('path');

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
    : '# X-Auto-Echo Dry Run Preview\n\n> 本文件由干跑模式自动生成，用于人工审查语气、信息密度与风控结果（不会调用真实 X API）。\n\n';

  const {
    postedAt,
    localTime,
    ideaId,
    mode,
    round,
    angle,
    tweetId,
    weightedLength,
    maxWeightedChars,
    provider,
    text,
  } = payload;

  const quotedBody = text
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');

  const entry = [
    `## [${localTime}] ${ideaId} · ${mode === 'new' ? '新观点润色' : '忙时老帖深化'}（第 ${round} 轮）`,
    '',
    `- **Tweet ID**: \`${tweetId}\``,
    `- **UTC 时间**: \`${postedAt}\``,
    `- **模式 / 角度**: \`${mode}\` / ${angle}`,
    `- **加权字数**: ${weightedLength} / ${maxWeightedChars}`,
    `- **生成来源**: \`${provider}\``,
    '',
    quotedBody,
    '',
    '---',
    '',
  ].join('\n');

  fs.appendFileSync(previewPath, header + entry, 'utf8');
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
  } = options;

  const isDryRun = settings.dry_run !== false;
  const postedAt = now.toISOString();

  if (isDryRun) {
    const tweetId = `dry_run_${selection.round}`;
    const localTime = formatLocalTimestamp(now, settings.timezone || 'Asia/Shanghai');

    appendDryRunPreview(previewPath, {
      postedAt,
      localTime,
      ideaId: selection.idea.id,
      mode: selection.mode,
      round: selection.round,
      angle: selection.angle,
      tweetId,
      weightedLength,
      maxWeightedChars: settings.max_weighted_chars ?? 280,
      provider,
      text,
    });

    return {
      ok: true,
      dryRun: true,
      tweetId,
      postedAt,
      previewPath,
    };
  }

  // M0 硬性约束：严禁联网调用真实 X API
  return {
    ok: false,
    dryRun: false,
    reason: 'm0_real_publish_disabled',
    error:
      'M0 阶段禁止真实调用 X API 发帖（请保持 config/settings.json 中 dry_run=true 或使用 --dry-run）。真实发帖将在 M1 阶段接入。',
  };
}

module.exports = {
  formatLocalTimestamp,
  appendDryRunPreview,
  publish,
};
