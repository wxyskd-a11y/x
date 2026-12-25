'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_INBOX_MD = path.join(ROOT_DIR, 'logs', 'latest_candidates.md');

function formatCandidateNotification(draft, options = {}) {
  const studioUrl = options.studioUrl || 'http://127.0.0.1:3847';
  const lines = [
    `📻 X-Auto-Echo 新候选待你挑选（绝不自动发帖）`,
    `草稿 ID: ${draft.draft_id} | 观点: ${draft.idea_id} | 分类: ${draft.category} | 模式: ${draft.mode} (${draft.angle})`,
    '',
  ];

  for (const c of draft.candidates || []) {
    const tag = c.ok ? `通过 ${c.weighted_length}/280` : `拦截:${c.reason}`;
    lines.push(`【${c.label || c.variant} (${c.variant})｜${tag}】`);
    lines.push(c.text || '');
    lines.push('');
  }

  if (Array.isArray(draft.review_notes) && draft.review_notes.length > 0) {
    lines.push(`备注：${draft.review_notes.join('；')}`);
  }
  lines.push(`👉 打开本地工作台选稿：${studioUrl}`);
  lines.push(`👉 或命令行选稿：node src/run.js --review --select ${draft.draft_id} banter`);
  lines.push(`👉 批准并发布：node src/run.js --review --approve ${draft.draft_id} && node src/run.js --publish-approved ${draft.draft_id} --confirm`);
  return lines.join('\n');
}

async function sendCandidateNotification(draft, options = {}) {
  const message = formatCandidateNotification(draft, options);
  const inboxPath = options.inboxPath || DEFAULT_INBOX_MD;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const results = [];

  // 始终落盘一份本地最新待选摘要（离线也能立刻查看）
  fs.mkdirSync(path.dirname(inboxPath), { recursive: true });
  fs.writeFileSync(inboxPath, `${message}\n`, 'utf8');
  results.push({ channel: 'local_file', ok: true, path: inboxPath });

  if (options.disableNetwork === true) {
    return { ok: true, results, message };
  }

  const discordUrl = (options.discordWebhookUrl || process.env.NOTIFY_DISCORD_WEBHOOK_URL || '').trim();
  if (discordUrl) {
    try {
      const resp = await fetchFn(discordUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: message.slice(0, 1950) }),
      });
      results.push({ channel: 'discord', ok: resp.ok, status: resp.status });
    } catch (err) {
      results.push({ channel: 'discord', ok: false, error: err.message });
    }
  }

  const genericUrl = (options.webhookUrl || process.env.NOTIFY_WEBHOOK_URL || '').trim();
  if (genericUrl) {
    try {
      const resp = await fetchFn(genericUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'x_auto_echo.candidates_ready',
          draft_id: draft.draft_id,
          idea_id: draft.idea_id,
          category: draft.category,
          mode: draft.mode,
          candidates: draft.candidates,
          text: message,
        }),
      });
      results.push({ channel: 'webhook', ok: resp.ok, status: resp.status });
    } catch (err) {
      results.push({ channel: 'webhook', ok: false, error: err.message });
    }
  }

  return { ok: true, results, message };
}

module.exports = {
  formatCandidateNotification,
  sendCandidateNotification,
};
