'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  loadIdeas,
  saveIdeasAtomic,
  saveJsonAtomic,
  readJson,
  backupFile,
  recordPublished,
  beginJournal,
  updateJournal,
  completeJournal,
  listPendingJournals,
  sha256Text,
} = require('./store');
const { applyGuardrails } = require('./guardrails');
const { loadDraft, verifyApprovalIntegrity, markDraftRecorded } = require('./review');
const { postTweet, checkBudgetAndLimits, isXCircuitOpen, XApiError } = require('./x_api');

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

async function publishApprovedDraft(options = {}) {
  const {
    draftId,
    draftsDir,
    ideasPath,
    analyticsDir,
    settings = {},
    confirm = false,
    now = new Date(),
    tokenPath,
    circuitPath,
    usagePath,
    fetchFn,
    apiBase,
  } = options;

  if (!draftId) {
    return { ok: false, reason: 'missing_draft_id', error: '请指定要发布的已批准草稿 ID' };
  }

  if (settings.emergency_stop === true) {
    return { ok: false, reason: 'emergency_stop', error: 'emergency_stop 已开启，禁止一切发布操作' };
  }

  const draft = loadDraft(draftsDir, draftId);
  if (draft.is_sandbox) {
    return {
      ok: false,
      reason: 'sandbox_draft_forbidden',
      error: `草稿 ${draftId} 是沙盒模拟稿，严禁发布到真实 X 账号`,
    };
  }
  if (draft.status === 'recorded') {
    return {
      ok: false,
      reason: 'already_recorded',
      error: `草稿 ${draftId} 已登记发布（tweet_id=${draft.recorded_tweet_id}），禁止重复发帖`,
    };
  }
  if (draft.status !== 'approved' || !verifyApprovalIntegrity(draft)) {
    return {
      ok: false,
      reason: 'approval_required_or_invalid',
      error: `草稿 ${draftId} 未批准或正文被修改导致批准哈希失效，请先重新审稿并批准`,
    };
  }

  const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
  const matchedIdea = ideas.find((i) => i.id === draft.idea_id);
  const guardResult = applyGuardrails(draft.final_text, {
    history: matchedIdea ? matchedIdea.history : [],
    settings,
  });
  if (!guardResult.ok) {
    return {
      ok: false,
      reason: `guardrails_${guardResult.reason}`,
      error: `发布前风控复核未通过：${guardResult.reason}`,
      guardResult,
    };
  }

  const journalDir = path.join(analyticsDir, 'journals');
  const uncertainJournals = listPendingJournals(journalDir).filter(
    (j) => j.record && j.record.status === 'uncertain'
  );
  if (uncertainJournals.length > 0) {
    return {
      ok: false,
      reason: 'pending_reconciliation',
      error: `存在 ${uncertainJournals.length} 条结果不明的发帖流水，请先核对 X 主页并清理对账后再发新帖`,
      uncertainJournals: uncertainJournals.map((j) => j.record),
    };
  }

  const circuit = isXCircuitOpen(circuitPath, now);
  if (circuit.open) {
    return {
      ok: false,
      reason: 'X_API_CIRCUIT_OPEN',
      error: `X API 熔断生效中（剩余约 ${circuit.remainingMinutes} 分钟，冷却至 ${circuit.state.cooldown_until}）`,
    };
  }

  const budgetCheck = checkBudgetAndLimits(usagePath, settings, now);
  if (!budgetCheck.ok) {
    return {
      ok: false,
      reason: budgetCheck.code,
      error: budgetCheck.message,
    };
  }

  // 未显式传入 --confirm 时，只做发布前安全预检，绝不发出真实 HTTP 请求
  if (!confirm) {
    return {
      ok: true,
      preflightOnly: true,
      draftId: draft.draft_id,
      ideaId: draft.idea_id,
      approvedTextHash: draft.approved_text_hash,
      text: draft.final_text,
      weightedLength: guardResult.weightedLength,
      estimatedCostUsd: budgetCheck.estimatedCostUsd,
      stats: budgetCheck.stats,
    };
  }

  const { journalPath } = beginJournal(journalDir, {
    type: 'publish_approved_tweet',
    status: 'publishing',
    draft_id: draft.draft_id,
    idea_id: draft.idea_id,
    text_hash: sha256Text(draft.final_text),
  });

  let apiResult;
  try {
    apiResult = await postTweet(draft.final_text, {
      settings,
      now,
      tokenPath,
      circuitPath,
      usagePath,
      fetchFn,
      apiBase,
    });
  } catch (err) {
    if (err instanceof XApiError && err.code === 'X_API_UNCERTAIN_OUTCOME') {
      updateJournal(journalPath, {
        status: 'uncertain',
        error: err.message,
      });
    } else {
      completeJournal(journalPath);
    }
    return {
      ok: false,
      reason: (err && err.code) || 'X_API_POST_FAILED',
      error: err.message,
    };
  }

  updateJournal(journalPath, {
    status: 'tweet_created',
    tweet_id: apiResult.tweetId,
    posted_at: apiResult.postedAt,
  });

  // 1. 原子写回正式 data/ideas.json（先备份）
  let backupPath = null;
  if (matchedIdea && fs.existsSync(ideasPath)) {
    backupPath = backupFile(ideasPath);
    const updatedIdeas = recordPublished(
      ideas,
      draft.idea_id,
      {
        round: draft.round || (matchedIdea.post_count || 0) + 1,
        mode: draft.mode || 'new',
        angle: draft.angle || matchedIdea.style || draft.category,
        posted_at: apiResult.postedAt,
        tweet_id: apiResult.tweetId,
        draft_id: draft.draft_id,
        category: draft.category || matchedIdea.category || '未分类',
        text: draft.final_text,
      },
      settings
    );
    saveIdeasAtomic(ideasPath, updatedIdeas);
  }

  // 2. 标记草稿为 recorded
  markDraftRecorded(draftsDir, draft.draft_id, apiResult.tweetId, apiResult.postedAt);

  // 3. 自动登记到正式分析库 posts.json（供后续 48h 采样覆盖率追踪）
  if (analyticsDir) {
    fs.mkdirSync(analyticsDir, { recursive: true });
    const postsPath = path.join(analyticsDir, 'posts.json');
    const existingPosts = fs.existsSync(postsPath) ? readJson(postsPath) : [];
    if (!existingPosts.some((p) => p && String(p.tweet_id) === String(apiResult.tweetId))) {
      existingPosts.push({
        tweet_id: apiResult.tweetId,
        idea_id: draft.idea_id || null,
        posted_at: apiResult.postedAt,
        post_type: 'original',
        category: draft.category || '未分类',
        hook: draft.hook || '未标注',
        format: draft.format || '纯文字',
        text: draft.final_text,
        has_question: /[?？]/.test(draft.final_text),
        weighted_length: guardResult.weightedLength,
        mode: draft.mode || 'new',
        edited_by_author: Boolean(draft.edited_by_author),
        experiment_id: null,
        experiment_arm: null,
        anomaly_note: null,
        deleted: false,
        is_sandbox: false,
      });
      saveJsonAtomic(postsPath, existingPosts);
    }
  }

  completeJournal(journalPath);

  return {
    ok: true,
    preflightOnly: false,
    tweetId: apiResult.tweetId,
    postedAt: apiResult.postedAt,
    draftId: draft.draft_id,
    ideaId: draft.idea_id,
    backupPath,
    estimatedCostUsd: apiResult.estimatedCostUsd,
  };
}

module.exports = {
  formatLocalTimestamp,
  appendDryRunPreview,
  publish,
  publishApprovedDraft,
};
