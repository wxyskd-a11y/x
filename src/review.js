'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  readJson,
  saveJsonAtomic,
  sha256Text,
} = require('./store');
const { applyGuardrails } = require('./guardrails');

const VALID_STATUSES = new Set([
  'pending_review',
  'approved',
  'needs_revision',
  'recorded',
]);

function buildTaskKey(idea, round) {
  const versionHash = sha256Text(
    `${idea.idea || ''}|${JSON.stringify(idea.facts || [])}|${JSON.stringify(idea.new_evidence || [])}`
  ).slice(0, 8);
  return `${idea.id}::r${round}::v${versionHash}`;
}

function draftFilePath(draftsDir, draftId) {
  return path.join(draftsDir, `${draftId}.json`);
}

function listDrafts(draftsDir, filter = {}) {
  if (!draftsDir || !fs.existsSync(draftsDir)) {
    return [];
  }
  const files = fs
    .readdirSync(draftsDir)
    .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'));

  const drafts = [];
  for (const name of files) {
    try {
      const parsed = readJson(path.join(draftsDir, name));
      if (parsed && parsed.draft_id) {
        drafts.push(parsed);
      }
    } catch (_) {
      // Ignore malformed unrelated JSON
    }
  }

  return drafts
    .filter((d) => {
      if (filter.status && d.status !== filter.status) {
        return false;
      }
      if (filter.idea_id && d.idea_id !== filter.idea_id) {
        return false;
      }
      if (filter.task_key && d.task_key !== filter.task_key) {
        return false;
      }
      return true;
    })
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
}

function loadDraft(draftsDir, draftId) {
  const fp = draftFilePath(draftsDir, draftId);
  if (!fs.existsSync(fp)) {
    throw new Error(`未找到草稿：${draftId}`);
  }
  return readJson(fp);
}

function saveDraft(draftsDir, draft) {
  fs.mkdirSync(draftsDir, { recursive: true });
  saveJsonAtomic(draftFilePath(draftsDir, draft.draft_id), draft);
  return draft;
}

function getActiveDrafts(draftsDir) {
  return listDrafts(draftsDir).filter(
    (d) => d.status === 'pending_review' || d.status === 'approved'
  );
}

function getActiveDraftIdeaIds(draftsDir, ideas = null) {
  const active = getActiveDrafts(draftsDir);
  const ideaMap = new Map();
  if (Array.isArray(ideas)) {
    for (const item of ideas) {
      if (item && item.id) {
        ideaMap.set(item.id, item);
      }
    }
  }

  const ids = new Set();
  for (const d of active) {
    if (!d.idea_id) {
      continue;
    }
    const idea = ideaMap.get(d.idea_id);
    if (d.is_sandbox && idea && Number.isFinite(d.round) && Number.isFinite(idea.post_count)) {
      // 沙盒已模拟推进该轮时，不阻断后续冷却深化轮次
      if (d.round <= idea.post_count) {
        continue;
      }
    }
    ids.add(d.idea_id);
  }
  return ids;
}

function computeSimpleDiff(beforeText, afterText) {
  const beforeLines = String(beforeText || '').split('\n');
  const afterLines = String(afterText || '').split('\n');
  const removed = beforeLines.filter((line) => !afterLines.includes(line));
  const added = afterLines.filter((line) => !beforeLines.includes(line));
  return {
    changed: beforeText !== afterText,
    before_length: Array.from(String(beforeText || '')).length,
    after_length: Array.from(String(afterText || '')).length,
    removed_lines: removed,
    added_lines: added,
  };
}

function createDraft(draftsDir, payload) {
  const {
    selection,
    candidates,
    selectedCandidate,
    reviewNotes = [],
    incrementalSummary = '',
    appliedInsightIds = [],
    isSandbox = false,
    provider = 'mock-llm',
    now = new Date(),
  } = payload;

  const taskKey = buildTaskKey(selection.idea, selection.round);
  const existing = listDrafts(draftsDir, { task_key: taskKey }).find(
    (d) => d.status === 'pending_review' || d.status === 'approved'
  );
  if (existing) {
    return { draft: existing, deduplicated: true };
  }

  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const prefix = isSandbox ? 'sbx_draft' : 'draft';
  const draftId = `${prefix}_${selection.idea.id}_r${selection.round}_${stamp}`;

  const primary = selectedCandidate || candidates.find((c) => c.guardResult && c.guardResult.ok) || candidates[0];
  const initialText = primary ? (primary.guardResult ? primary.guardResult.text : primary.text) : '';

  const draft = {
    draft_id: draftId,
    task_key: taskKey,
    idea_id: selection.idea.id,
    is_sandbox: Boolean(isSandbox),
    mode: selection.mode,
    round: selection.round,
    angle: selection.angle,
    category: selection.idea.category || '未分类',
    hook: (primary && primary.hook) || '痛点直给',
    format: (primary && primary.format) || '纯文字',
    provider,
    source_idea: selection.idea.idea,
    candidates: candidates.map((c) => ({
      variant: c.variant,
      label: c.label,
      hook: c.hook,
      format: c.format,
      raw_text: c.text,
      text: c.guardResult ? c.guardResult.text : c.text,
      ok: c.guardResult ? c.guardResult.ok : true,
      reason: c.guardResult ? c.guardResult.reason : null,
      weighted_length: c.guardResult ? c.guardResult.weightedLength : 0,
      truncated: c.guardResult ? c.guardResult.truncated : false,
      banned_warnings: c.guardResult ? c.guardResult.bannedMatches : [],
      ambiguous_links: c.guardResult ? c.guardResult.ambiguousLinks : [],
    })),
    selected_variant: primary ? primary.variant : null,
    initial_draft: initialText,
    final_text: initialText,
    edited_by_author: false,
    edit_diff: null,
    status: 'pending_review',
    review_notes: reviewNotes,
    incremental_summary: incrementalSummary,
    applied_insight_ids: appliedInsightIds,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    approved_at: null,
    approved_text_hash: null,
    approval_invalidated_at: null,
    rejection_reason: null,
    recorded_tweet_id: null,
    recorded_at: null,
  };

  saveDraft(draftsDir, draft);
  return { draft, deduplicated: false };
}

function selectCandidate(draftsDir, draftId, variant, now = new Date()) {
  const draft = loadDraft(draftsDir, draftId);
  if (draft.status === 'recorded') {
    throw new Error(`草稿 ${draftId} 已登记发布记录，禁止再切换候选`);
  }
  const target = (draft.candidates || []).find((c) => c.variant === variant);
  if (!target) {
    throw new Error(`草稿 ${draftId} 中不存在候选版本：${variant}`);
  }
  if (!target.ok) {
    throw new Error(`候选版本 ${variant} 未通过风控检查（${target.reason}），不能直接选用`);
  }

  const wasApproved = draft.status === 'approved';
  const next = {
    ...draft,
    selected_variant: target.variant,
    hook: target.hook || draft.hook,
    format: target.format || draft.format,
    initial_draft: target.text,
    final_text: target.text,
    edited_by_author: false,
    edit_diff: null,
    status: 'pending_review',
    approved_at: null,
    approved_text_hash: null,
    approval_invalidated_at: wasApproved ? now.toISOString() : draft.approval_invalidated_at,
    updated_at: now.toISOString(),
  };

  return saveDraft(draftsDir, next);
}

function editDraft(draftsDir, draftId, newText, now = new Date()) {
  const draft = loadDraft(draftsDir, draftId);
  if (draft.status === 'recorded') {
    throw new Error(`草稿 ${draftId} 已登记发布记录，禁止修改正文`);
  }
  const trimmed = String(newText || '').trim();
  if (!trimmed) {
    throw new Error('修改后的正文不能为空');
  }

  const wasApproved = draft.status === 'approved';
  const textChanged = trimmed !== draft.final_text;
  const diff = computeSimpleDiff(draft.initial_draft, trimmed);

  const next = {
    ...draft,
    final_text: trimmed,
    edited_by_author: true,
    edit_diff: diff,
    // 改动获批正文后批准立即失效
    status: wasApproved && textChanged ? 'pending_review' : draft.status === 'needs_revision' ? 'pending_review' : draft.status,
    approved_at: wasApproved && textChanged ? null : draft.approved_at,
    approved_text_hash: wasApproved && textChanged ? null : draft.approved_text_hash,
    approval_invalidated_at: wasApproved && textChanged ? now.toISOString() : draft.approval_invalidated_at,
    updated_at: now.toISOString(),
  };

  return saveDraft(draftsDir, next);
}

function approveDraft(draftsDir, draftId, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const draft = loadDraft(draftsDir, draftId);
  if (draft.status === 'recorded') {
    throw new Error(`草稿 ${draftId} 已登记发布记录`);
  }
  if (draft.is_sandbox && options.allowSandbox !== true) {
    throw new Error(
      `草稿 ${draftId} 为模拟沙盒稿，禁止进入正式批准队列（如需测试沙盒审稿请显式传入 --sandbox）`
    );
  }

  const activeDrafts = getActiveDrafts(draftsDir);
  const guardResult = applyGuardrails(draft.final_text, {
    history: options.history || [],
    activeDrafts,
    currentDraftId: draft.draft_id,
    settings: options.settings || {},
  });

  if (!guardResult.ok) {
    throw new Error(`批准前风控校验未通过：${guardResult.reason}`);
  }

  const next = {
    ...draft,
    final_text: guardResult.text,
    status: 'approved',
    approved_at: now.toISOString(),
    approved_text_hash: sha256Text(guardResult.text),
    rejection_reason: null,
    updated_at: now.toISOString(),
  };

  return saveDraft(draftsDir, next);
}

function verifyApprovalIntegrity(draft) {
  if (!draft || draft.status !== 'approved' || !draft.approved_text_hash) {
    return false;
  }
  return sha256Text(draft.final_text) === draft.approved_text_hash;
}

function rejectDraft(draftsDir, draftId, reason = '需作者修改', now = new Date()) {
  const draft = loadDraft(draftsDir, draftId);
  if (draft.status === 'recorded') {
    throw new Error(`草稿 ${draftId} 已登记发布记录，不能退回`);
  }
  const next = {
    ...draft,
    status: 'needs_revision',
    approved_at: null,
    approved_text_hash: null,
    rejection_reason: String(reason || '需作者修改'),
    updated_at: now.toISOString(),
  };
  return saveDraft(draftsDir, next);
}

function markDraftRecorded(draftsDir, draftId, tweetId, postedAt = new Date().toISOString()) {
  const draft = loadDraft(draftsDir, draftId);
  const next = {
    ...draft,
    status: 'recorded',
    recorded_tweet_id: String(tweetId),
    recorded_at: postedAt,
    updated_at: new Date().toISOString(),
  };
  return saveDraft(draftsDir, next);
}

function attachGeminiReview(draftsDir, draftId, reviewResult) {
  const draft = loadDraft(draftsDir, draftId);
  const next = {
    ...draft,
    gemini_review: reviewResult,
    updated_at: new Date().toISOString(),
  };
  return saveDraft(draftsDir, next);
}

function promoteDraftToStyleExample(draftsDir, draftId, examplesPath, options = {}) {
  const draft = loadDraft(draftsDir, draftId);
  if (draft.is_sandbox && options.allowSandbox !== true) {
    throw new Error('禁止将模拟沙盒稿写入正式文风样例库');
  }
  const text = String(draft.final_text || '').trim();
  if (!text) {
    throw new Error('草稿正文为空，无法学习为文风样例');
  }

  const existing = fs.existsSync(examplesPath) ? readJson(examplesPath) : [];
  const list = Array.isArray(existing) ? [...existing] : [];
  const targetHash = sha256Text(text);
  if (list.some((item) => item && sha256Text(item.text) === targetHash)) {
    return { added: false, examplesPath, total: list.length };
  }

  const nextId = `ex_${String(list.length + 1).padStart(3, '0')}`;
  const entry = {
    id: nextId,
    category: draft.category || '未分类',
    style: draft.selected_variant || '原味',
    approved_by_author: true,
    source_draft_id: draft.draft_id,
    text,
    notes: options.notes || '作者主动认可并加入文风学习库',
  };
  list.push(entry);
  saveJsonAtomic(examplesPath, list);
  return { added: true, entry, examplesPath, total: list.length };
}

module.exports = {
  VALID_STATUSES,
  buildTaskKey,
  listDrafts,
  loadDraft,
  saveDraft,
  getActiveDrafts,
  getActiveDraftIdeaIds,
  computeSimpleDiff,
  createDraft,
  selectCandidate,
  editDraft,
  approveDraft,
  verifyApprovalIntegrity,
  rejectDraft,
  markDraftRecorded,
  attachGeminiReview,
  promoteDraftToStyleExample,
};
