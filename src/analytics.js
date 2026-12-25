'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  stripBom,
  readJson,
  loadSettings,
  loadIdeas,
  saveIdeasAtomic,
  saveJsonAtomic,
  backupFile,
  recordPublished,
  beginJournal,
  updateJournal,
  completeJournal,
} = require('./store');
const { listDrafts, markDraftRecorded } = require('./review');
const { loadInsights, upsertProposedInsights } = require('./insights');
const { execCodex } = require('./codex');
const { fetchTweetMetrics } = require('./x_api');

const ROOT_DIR = path.resolve(__dirname, '..');
const ANALYTICS_VERSION = 'm0.2.0';
const BJ_OFFSET_MS = 8 * 3600 * 1000;

const VALID_POST_TYPES = new Set([
  'original',
  'reply',
  'quote',
  'repost',
  'promoted',
  'simulated',
]);

// =========================================================================
// 时间与北京时间 ISO 周计算（周一为一周开始）
// =========================================================================

function hasExplicitTimezone(str) {
  if (typeof str !== 'string') {
    return false;
  }
  return /(Z|[+-]\d{2}:?\d{2})$/i.test(str.trim());
}

function parseIsoWithTimezone(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const s = value.trim();
  if (!hasExplicitTimezone(s)) {
    return null;
  }
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) {
    return null;
  }
  return d;
}

function toBeijingParts(date) {
  const bj = new Date(date.getTime() + BJ_OFFSET_MS);
  return {
    year: bj.getUTCFullYear(),
    month: bj.getUTCMonth() + 1,
    day: bj.getUTCDate(),
    hour: bj.getUTCHours(),
    minute: bj.getUTCMinutes(),
    second: bj.getUTCSeconds(),
    dayOfWeek: bj.getUTCDay(), // 0=Sun..6=Sat
  };
}

function formatBeijingDateTime(date) {
  const p = toBeijingParts(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)} +08:00`;
}

function getBeijingIsoWeek(date) {
  const bj = new Date(date.getTime() + BJ_OFFSET_MS);
  const d = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()));
  const dayNum = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function getBeijingTimeSlot(date) {
  const { hour } = toBeijingParts(date);
  if (hour >= 7 && hour < 11) return '09:00档(07-11)';
  if (hour >= 11 && hour < 14) return '12:00档(11-14)';
  if (hour >= 14 && hour < 17) return '15:00档(14-17)';
  if (hour >= 17 && hour < 20) return '18:00档(17-20)';
  if (hour >= 20 && hour < 23) return '21:00档(20-23)';
  return '夜间档(23-07)';
}

// =========================================================================
// RFC 4180 CSV 解析器（支持 BOM、引号、逗号、嵌入换行、长数字字符串 ID）
// =========================================================================

function parseCsvRfc4180(rawContent) {
  const text = stripBom(String(rawContent || ''));
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (inQuotes) {
    throw new Error('CSV 语法错误：存在未闭合的引号');
  }

  const nonEmptyRows = rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
  if (nonEmptyRows.length === 0) {
    return [];
  }

  const headers = nonEmptyRows[0].map((h) => h.trim());
  const records = [];
  for (let rIdx = 1; rIdx < nonEmptyRows.length; rIdx += 1) {
    const values = nonEmptyRows[rIdx];
    const obj = { __rowNumber: rIdx + 1 };
    for (let cIdx = 0; cIdx < headers.length; cIdx += 1) {
      obj[headers[cIdx]] = values[cIdx] !== undefined ? values[cIdx] : '';
    }
    records.push(obj);
  }
  return records;
}

function detectJsonPrecisionLoss(rawJson) {
  // 检测 JSON 中未加引号的超长整数 tweet_id（>=16位会丢失 JS Number 精度）
  const regex = /"tweet_id"\s*:\s*(\d{16,})/g;
  const bad = [];
  let m;
  while ((m = regex.exec(rawJson)) !== null) {
    bad.push(m[1]);
  }
  return bad;
}

function parseInputFile(filePath) {
  const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    const unsafeIds = detectJsonPrecisionLoss(raw);
    if (unsafeIds.length > 0) {
      throw new Error(
        `JSON 中发现未加引号的超长数字 tweet_id（会导致精度丢失）：${unsafeIds.join(', ')}，请改为字符串格式`
      );
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('JSON 导入文件必须是数组格式');
    }
    return parsed.map((row, idx) => ({ ...row, __rowNumber: idx + 1 }));
  }
  return parseCsvRfc4180(raw);
}

// =========================================================================
// 行级校验与标准化
// =========================================================================

function isValidTweetIdString(rawId) {
  if (rawId === null || rawId === undefined) {
    return { ok: false, reason: '缺少 tweet_id' };
  }
  if (typeof rawId === 'number') {
    if (!Number.isSafeInteger(rawId)) {
      return { ok: false, reason: '数字型 tweet_id 超出安全整数范围，存在精度丢失风险' };
    }
    rawId = String(rawId);
  }
  const s = String(rawId).trim();
  if (!s) {
    return { ok: false, reason: 'tweet_id 不能为空' };
  }
  if (/[eE][+-]?\d+/.test(s) || s.includes('.')) {
    return { ok: false, reason: `tweet_id 疑似科学计数法或浮点精度丢失：${s}` };
  }
  if (/\s/.test(s)) {
    return { ok: false, reason: `tweet_id 包含空白字符：${s}` };
  }
  return { ok: true, value: s };
}

function parseOptionalNonNegInt(raw, fieldName) {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  const s = typeof raw === 'string' ? raw.trim() : String(raw);
  if (s === '' || s.toLowerCase() === 'null') {
    return { ok: true, value: null };
  }
  const num = Number(s);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
    return { ok: false, reason: `${fieldName} 必须为非负整数或留空，当前值：${raw}` };
  }
  return { ok: true, value: num };
}

function parseOptionalBool(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }
  if (typeof raw === 'boolean') {
    return raw;
  }
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return null;
}

function validateAndNormalizeRow(rawRow) {
  const rowNum = rawRow.__rowNumber || 0;
  const errors = [];

  const idCheck = isValidTweetIdString(rawRow.tweet_id);
  if (!idCheck.ok) {
    errors.push(idCheck.reason);
  }

  const postedDate = parseIsoWithTimezone(rawRow.posted_at);
  if (!postedDate) {
    errors.push(`posted_at 非法或缺少时区：${rawRow.posted_at || '(空)'}`);
  }

  const capturedDate = parseIsoWithTimezone(rawRow.captured_at);
  if (!capturedDate) {
    errors.push(`captured_at 非法或缺少时区：${rawRow.captured_at || '(空)'}`);
  }

  if (postedDate && capturedDate && capturedDate.getTime() < postedDate.getTime()) {
    errors.push('captured_at 早于 posted_at');
  }

  const rawType = String(rawRow.post_type || '').trim().toLowerCase();
  if (!rawType || !VALID_POST_TYPES.has(rawType)) {
    errors.push(`post_type 非法或缺失：${rawRow.post_type || '(空)'}`);
  }

  const rawCategory = String(rawRow.category || '').trim();
  const category = rawCategory || '未分类';

  // impressions 为必填（允许真实 0，不允许缺失或负数）
  const impCheck = parseOptionalNonNegInt(rawRow.impressions, 'impressions');
  if (!impCheck.ok) {
    errors.push(impCheck.reason);
  } else if (impCheck.value === null) {
    errors.push('缺少必填字段 impressions');
  }

  const optionalMetrics = {};
  const metricFields = [
    'likes',
    'replies',
    'reposts',
    'quotes',
    'bookmarks',
    'profile_visits',
    'follows',
    'views',
  ];
  for (const field of metricFields) {
    const check = parseOptionalNonNegInt(rawRow[field], field);
    if (!check.ok) {
      errors.push(check.reason);
    } else {
      optionalMetrics[field] = check.value;
    }
  }

  if (errors.length > 0) {
    return { ok: false, rowNumber: rowNum, errors };
  }

  const text = rawRow.text !== undefined && rawRow.text !== null ? String(rawRow.text) : '';
  const hasQuestion =
    parseOptionalBool(rawRow.has_question) !== null
      ? parseOptionalBool(rawRow.has_question)
      : /[?？]/.test(text);
  const weightedLenCheck = parseOptionalNonNegInt(rawRow.weighted_length, 'weighted_length');
  const computedWeightedLen =
    weightedLenCheck.ok && weightedLenCheck.value !== null
      ? weightedLenCheck.value
      : Array.from(text).reduce((sum, ch) => sum + (ch.codePointAt(0) > 255 ? 2 : 1), 0);

  return {
    ok: true,
    rowNumber: rowNum,
    record: {
      tweet_id: idCheck.value,
      idea_id: rawRow.idea_id ? String(rawRow.idea_id).trim() || null : null,
      posted_at: postedDate.toISOString(),
      captured_at: capturedDate.toISOString(),
      post_type: rawType,
      category,
      hook: rawRow.hook ? String(rawRow.hook).trim() || '未标注' : '未标注',
      format: rawRow.format ? String(rawRow.format).trim() || '纯文字' : '纯文字',
      text,
      has_question: hasQuestion,
      weighted_length: computedWeightedLen,
      mode: rawRow.mode ? String(rawRow.mode).trim() : null,
      edited_by_author: parseOptionalBool(rawRow.edited_by_author),
      experiment_id: rawRow.experiment_id ? String(rawRow.experiment_id).trim() || null : null,
      experiment_arm: rawRow.experiment_arm ? String(rawRow.experiment_arm).trim() || null : null,
      anomaly_note: rawRow.anomaly_note ? String(rawRow.anomaly_note).trim() || null : null,
      deleted: parseOptionalBool(rawRow.deleted) === true,
      metric_basis: rawRow.metric_basis ? String(rawRow.metric_basis).trim() : 'impressions',
      metrics: {
        impressions: impCheck.value,
        ...optionalMetrics,
      },
    },
  };
}

// =========================================================================
// 导入引擎（幂等、冲突检测、正式库登记与沙盒隔离）
// =========================================================================

function snapshotKey(tweetId, capturedAtIso) {
  return `${tweetId}::${capturedAtIso}`;
}

function diffMetrics(a, b) {
  const diffs = [];
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    if ((a ? a[k] : null) !== (b ? b[k] : null)) {
      diffs.push({ field: k, existing: a ? a[k] : null, incoming: b ? b[k] : null });
    }
  }
  return diffs;
}

function importMetricsFile(filePath, options = {}) {
  const isSandbox = options.sandbox === true;
  const confirm = options.confirm === true;
  const analyticsDir =
    options.analyticsDir ||
    (isSandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'analytics')
      : path.join(ROOT_DIR, 'data', 'analytics'));
  const ideasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const draftsDir = options.draftsDir || path.join(ROOT_DIR, 'data', 'drafts');
  const settings = options.settings || loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));

  const rawRows = parseInputFile(filePath);
  const postsPath = path.join(analyticsDir, 'posts.json');
  const snapshotsPath = path.join(analyticsDir, 'snapshots.json');

  const existingPosts = fs.existsSync(postsPath) ? readJson(postsPath) : [];
  const existingSnapshots = fs.existsSync(snapshotsPath) ? readJson(snapshotsPath) : [];

  const postMap = new Map(existingPosts.map((p) => [p.tweet_id, p]));
  const snapMap = new Map(existingSnapshots.map((s) => [snapshotKey(s.tweet_id, s.captured_at), s]));

  const rowErrors = [];
  const conflicts = [];
  const newPosts = [];
  const newSnapshots = [];
  let duplicateSkipped = 0;

  for (const rawRow of rawRows) {
    const validated = validateAndNormalizeRow(rawRow);
    if (!validated.ok) {
      rowErrors.push({ rowNumber: validated.rowNumber, errors: validated.errors });
      continue;
    }

    const rec = validated.record;
    const sKey = snapshotKey(rec.tweet_id, rec.captured_at);
    const existingSnap = snapMap.get(sKey);

    if (existingSnap) {
      const diffs = diffMetrics(existingSnap.metrics, rec.metrics);
      if (diffs.length === 0) {
        duplicateSkipped += 1;
      } else {
        conflicts.push({
          rowNumber: validated.rowNumber,
          tweet_id: rec.tweet_id,
          captured_at: rec.captured_at,
          diffs,
        });
      }
      continue;
    }

    const snapRecord = {
      tweet_id: rec.tweet_id,
      captured_at: rec.captured_at,
      metric_basis: rec.metric_basis,
      metrics: rec.metrics,
    };
    snapMap.set(sKey, snapRecord);
    newSnapshots.push(snapRecord);

    if (!postMap.has(rec.tweet_id)) {
      const postRecord = {
        tweet_id: rec.tweet_id,
        idea_id: rec.idea_id,
        posted_at: rec.posted_at,
        post_type: rec.post_type,
        category: rec.category,
        hook: rec.hook,
        format: rec.format,
        text: rec.text,
        has_question: rec.has_question,
        weighted_length: rec.weighted_length,
        mode: rec.mode,
        edited_by_author: rec.edited_by_author,
        experiment_id: rec.experiment_id,
        experiment_arm: rec.experiment_arm,
        anomaly_note: rec.anomaly_note,
        deleted: rec.deleted,
        is_sandbox: isSandbox,
      };
      postMap.set(rec.tweet_id, postRecord);
      newPosts.push(postRecord);
    } else {
      // 补齐已存在帖子的可选元信息（不覆盖原 posted_at / text）
      const prevPost = postMap.get(rec.tweet_id);
      if (!prevPost.anomaly_note && rec.anomaly_note) {
        prevPost.anomaly_note = rec.anomaly_note;
      }
      if (!prevPost.deleted && rec.deleted) {
        prevPost.deleted = true;
      }
    }
  }

  // 检查正式导入需要登记到 ideas.json 的帖子
  const formalIdeaUpdates = [];
  if (!isSandbox && fs.existsSync(ideasPath)) {
    const formalIdeas = loadIdeas(ideasPath);
    const ideaMap = new Map(formalIdeas.map((i) => [i.id, i]));
    for (const post of newPosts) {
      if (post.idea_id && post.post_type === 'original') {
        const matchedIdea = ideaMap.get(post.idea_id);
        if (matchedIdea) {
          const alreadyInHistory = (matchedIdea.history || []).some(
            (h) => h && String(h.tweet_id) === String(post.tweet_id)
          );
          if (!alreadyInHistory) {
            formalIdeaUpdates.push({
              idea_id: post.idea_id,
              tweet_id: post.tweet_id,
              posted_at: post.posted_at,
              category: post.category,
              text: post.text,
              mode: post.mode || (matchedIdea.post_count > 0 ? 'recycle' : 'new'),
            });
          }
        }
      }
    }
  }

  // 正式模式未带 --confirm 时仅输出校验与预期变更预览
  const shouldWrite = isSandbox || confirm;
  let ideasBackupPath = null;
  let recordedIdeaCount = 0;

  if (shouldWrite) {
    fs.mkdirSync(analyticsDir, { recursive: true });
    const journalDir = path.join(analyticsDir, 'journals');
    const { journalPath } = beginJournal(journalDir, {
      type: 'analytics_import',
      source: filePath,
      sandbox: isSandbox,
      new_post_ids: newPosts.map((p) => p.tweet_id),
    });

    try {
      saveJsonAtomic(postsPath, Array.from(postMap.values()));
      saveJsonAtomic(snapshotsPath, Array.from(snapMap.values()));
      updateJournal(journalPath, { status: 'analytics_saved' });

      if (!isSandbox && confirm && formalIdeaUpdates.length > 0 && fs.existsSync(ideasPath)) {
        ideasBackupPath = backupFile(ideasPath);
        let ideas = loadIdeas(ideasPath);
        const formalDrafts = fs.existsSync(draftsDir) ? listDrafts(draftsDir) : [];

        for (const upd of formalIdeaUpdates) {
          const item = ideas.find((i) => i.id === upd.idea_id);
          if (!item) continue;
          const matchingDraft = formalDrafts.find(
            (d) =>
              d.idea_id === upd.idea_id &&
              (d.status === 'approved' || d.status === 'pending_review') &&
              !d.is_sandbox
          );
          const round = (item.post_count || 0) + 1;
          ideas = recordPublished(
            ideas,
            upd.idea_id,
            {
              round,
              mode: upd.mode,
              angle: (matchingDraft && matchingDraft.angle) || item.style || upd.category,
              posted_at: upd.posted_at,
              tweet_id: upd.tweet_id,
              draft_id: matchingDraft ? matchingDraft.draft_id : null,
              category: upd.category,
              text: upd.text,
            },
            settings
          );
          if (matchingDraft) {
            markDraftRecorded(draftsDir, matchingDraft.draft_id, upd.tweet_id, upd.posted_at);
          }
          recordedIdeaCount += 1;
        }
        saveIdeasAtomic(ideasPath, ideas);
        updateJournal(journalPath, { status: 'ideas_updated' });
      }
      completeJournal(journalPath);
    } catch (err) {
      throw err;
    }
  }

  return {
    applied: shouldWrite,
    sandbox: isSandbox,
    totalRows: rawRows.length,
    importedSnapshots: newSnapshots.length,
    importedPosts: newPosts.length,
    duplicateSkipped,
    conflicts,
    rowErrors,
    formalIdeaUpdates,
    recordedIdeaCount,
    ideasBackupPath,
    analyticsDir,
  };
}

// =========================================================================
// 统计计算（无未来泄漏基准、Wilson 95% 区间、多维分组与归因）
// =========================================================================

function median(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantile(values, q) {
  if (!Array.isArray(values) || values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

function wilsonInterval(successes, total, z = 1.96) {
  if (!Number.isFinite(total) || total <= 0) {
    return { rate: null, lower: null, upper: null };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin =
    (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    rate: Number(p.toFixed(6)),
    lower: Number(Math.max(0, center - margin).toFixed(6)),
    upper: Number(Math.min(1, center + margin).toFixed(6)),
  };
}

function selectWindowSnapshot(post, snapshots, targetHours, toleranceHours, asOfMs) {
  const postedMs = new Date(post.posted_at).getTime();
  const minMs = postedMs + (targetHours - toleranceHours) * 3600 * 1000;
  const maxMs = postedMs + (targetHours + toleranceHours) * 3600 * 1000;
  const targetMs = postedMs + targetHours * 3600 * 1000;

  const eligible = snapshots
    .filter((s) => {
      const capMs = new Date(s.captured_at).getTime();
      return (
        s.metric_basis !== 'views' &&
        capMs <= asOfMs &&
        capMs >= minMs &&
        capMs <= maxMs
      );
    })
    .sort((a, b) => {
      const aMs = new Date(a.captured_at).getTime();
      const bMs = new Date(b.captured_at).getTime();
      const distDiff = Math.abs(aMs - targetMs) - Math.abs(bMs - targetMs);
      if (distDiff !== 0) {
        return distDiff;
      }
      // 平局取较早者
      return aMs - bMs;
    });

  return eligible[0] || null;
}

function computeRatePer1000(records, metricKey) {
  let sumMetric = 0;
  let sumImpressions = 0;
  let validCount = 0;
  for (const r of records) {
    const imp = r.impressions_48h;
    const val = r.metrics_48h ? r.metrics_48h[metricKey] : null;
    if (val !== null && val !== undefined && Number.isFinite(imp) && imp > 0) {
      sumMetric += val;
      sumImpressions += imp;
      validCount += 1;
    }
  }
  if (validCount === 0 || sumImpressions <= 0) {
    return { value: null, valid_n: 0, total_metric: null, total_impressions: 0 };
  }
  return {
    value: Number(((1000 * sumMetric) / sumImpressions).toFixed(2)),
    valid_n: validCount,
    total_metric: sumMetric,
    total_impressions: sumImpressions,
  };
}

function getLengthBucket(weightedLen) {
  if (!Number.isFinite(weightedLen)) return '未知';
  if (weightedLen <= 100) return '短帖(<=100)';
  if (weightedLen <= 200) return '中帖(101-200)';
  return '长帖(201-280)';
}

function summarizeGroup(label, items, options = {}) {
  const minGroupPosts = options.minGroupPosts ?? 5;
  const baselined = items.filter((r) => r.baseline_48h !== null && r.multiple !== null);
  const breakouts = baselined.filter((r) => r.is_breakout === true).length;
  const wilson = wilsonInterval(breakouts, baselined.length);

  const impressionsList = items.map((r) => r.impressions_48h).filter(Number.isFinite);
  const multiplesList = baselined.map((r) => r.multiple).filter(Number.isFinite);

  // 去掉最高曝光帖后的稳健统计
  let withoutTop1 = null;
  if (items.length >= 2) {
    const maxImp = Math.max(...impressionsList);
    let removed = false;
    const trimmed = items.filter((r) => {
      if (!removed && r.impressions_48h === maxImp) {
        removed = true;
        return false;
      }
      return true;
    });
    const trimmedBase = trimmed.filter((r) => r.multiple !== null);
    withoutTop1 = {
      n: trimmed.length,
      median_impressions: median(trimmed.map((r) => r.impressions_48h)),
      median_multiple: median(trimmedBase.map((r) => r.multiple)),
      breakouts: trimmedBase.filter((r) => r.is_breakout).length,
    };
  }

  // 检查是否包含来自同一 idea_id 的多个版本（相关性提示）
  const ideaCounts = new Map();
  for (const r of items) {
    if (r.idea_id) {
      ideaCounts.set(r.idea_id, (ideaCounts.get(r.idea_id) || 0) + 1);
    }
  }
  const hasCorrelatedVersions = Array.from(ideaCounts.values()).some((c) => c > 1);

  let tier = '样本不足';
  if (baselined.length >= 10) {
    tier = '可参与推荐排序';
  } else if (baselined.length >= minGroupPosts) {
    tier = '初步观察';
  }

  return {
    group: label,
    total_qualified: items.length,
    baselined_n: baselined.length,
    breakouts,
    breakout_rate: wilson.rate,
    wilson_lower: wilson.lower,
    wilson_upper: wilson.upper,
    tier,
    median_impressions: median(impressionsList),
    iqr_impressions:
      impressionsList.length > 0
        ? [quantile(impressionsList, 0.25), quantile(impressionsList, 0.75)]
        : null,
    median_multiple: median(multiplesList) !== null ? Number(median(multiplesList).toFixed(2)) : null,
    iqr_multiple:
      multiplesList.length > 0
        ? [Number(quantile(multiplesList, 0.25).toFixed(2)), Number(quantile(multiplesList, 0.75).toFixed(2))]
        : null,
    without_top1: withoutTop1,
    bookmarks_per_1000: computeRatePer1000(items, 'bookmarks'),
    reposts_per_1000: computeRatePer1000(items, 'reposts'),
    replies_per_1000: computeRatePer1000(items, 'replies'),
    profile_visits_per_1000: computeRatePer1000(items, 'profile_visits'),
    follows_per_1000: computeRatePer1000(items, 'follows'),
    has_correlated_versions: hasCorrelatedVersions,
    post_ids: items.map((r) => r.tweet_id),
  };
}

function buildAnalyticsReportData(options = {}) {
  const isSandbox = options.sandbox === true;
  const settings = options.settings || loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));
  const cfg = settings.analytics || {};
  const primaryWindowHours = cfg.primary_window_hours ?? 48;
  const toleranceHours = cfg.tolerance_hours ?? 2;
  const baselinePostsLimit = cfg.baseline_posts ?? 30;
  const minBaselinePosts = cfg.min_baseline_posts ?? 10;
  const breakoutMultiple = cfg.breakout_multiple ?? 3;
  const minGroupPosts = cfg.min_group_posts ?? 5;
  const lookbackDays = cfg.lookback_days ?? 28;

  const asOfDate = options.asOf
    ? parseIsoWithTimezone(options.asOf) || new Date(options.asOf)
    : new Date();
  if (!Number.isFinite(asOfDate.getTime())) {
    throw new Error(`--as-of 时间格式无效：${options.asOf}`);
  }
  const asOfMs = asOfDate.getTime();
  const reportWeek = getBeijingIsoWeek(asOfDate);

  const analyticsDir =
    options.analyticsDir ||
    (isSandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'analytics')
      : path.join(ROOT_DIR, 'data', 'analytics'));
  const ideasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');

  const postsPath = path.join(analyticsDir, 'posts.json');
  const snapshotsPath = path.join(analyticsDir, 'snapshots.json');
  const experimentsPath = path.join(analyticsDir, 'experiments.json');

  const allPosts = fs.existsSync(postsPath) ? readJson(postsPath) : [];
  const allSnapshots = fs.existsSync(snapshotsPath) ? readJson(snapshotsPath) : [];
  const experiments = fs.existsSync(experimentsPath) ? readJson(experimentsPath) : [];

  // 只纳入发帖时间 <= asOf 的帖子（严防未来数据泄漏）
  const visiblePosts = allPosts.filter((p) => new Date(p.posted_at).getTime() <= asOfMs);
  const snapsByPost = new Map();
  for (const s of allSnapshots) {
    if (new Date(s.captured_at).getTime() > asOfMs) {
      continue;
    }
    if (!snapsByPost.has(s.tweet_id)) {
      snapsByPost.set(s.tweet_id, []);
    }
    snapsByPost.get(s.tweet_id).push(s);
  }

  // 发布清单覆盖率核对
  const manifestIds = new Set();
  if (!isSandbox && fs.existsSync(ideasPath)) {
    const formalIdeas = loadIdeas(ideasPath);
    for (const idea of formalIdeas) {
      for (const h of idea.history || []) {
        if (h && h.tweet_id && /^\d{5,}$/.test(String(h.tweet_id))) {
          const postedTs = new Date(h.posted_at || 0).getTime();
          if (Number.isFinite(postedTs) && postedTs <= asOfMs) {
            manifestIds.add(String(h.tweet_id));
          }
        }
      }
    }
  }
  const hasManifest = manifestIds.size > 0;

  // 区分自然原创主帖 vs 其他类型 vs 仅 views 口径
  const naturalOriginals = [];
  const nonOriginalPosts = [];
  const viewsOnlyPosts = [];
  const audit = {
    missing_snapshot: [],
    late_capture: [],
    early_only: [],
    immature: [],
    deleted: [],
    missing_fields: [],
    missing_from_import: [],
    next_captures: [],
  };

  if (hasManifest) {
    const importedIds = new Set(visiblePosts.map((p) => p.tweet_id));
    for (const mid of manifestIds) {
      if (!importedIds.has(mid)) {
        audit.missing_from_import.push(mid);
      }
    }
  }

  for (const post of visiblePosts) {
    const postSnaps = snapsByPost.get(post.tweet_id) || [];
    const postedMs = new Date(post.posted_at).getTime();
    const ageHours = (asOfMs - postedMs) / 3600000;

    if (post.deleted) {
      audit.deleted.push({ tweet_id: post.tweet_id, posted_at: post.posted_at });
    }

    if (post.post_type !== 'original') {
      nonOriginalPosts.push({ ...post, snapshots: postSnaps });
      continue;
    }

    const viewsSnaps = postSnaps.filter((s) => s.metric_basis === 'views');
    const impSnaps = postSnaps.filter((s) => s.metric_basis !== 'views');
    if (impSnaps.length === 0 && viewsSnaps.length > 0) {
      viewsOnlyPosts.push({ ...post, latest_views: viewsSnaps[viewsSnaps.length - 1] });
      continue;
    }

    const snap2h = selectWindowSnapshot(post, impSnaps, 2, 0.25, asOfMs);
    const snap24h = selectWindowSnapshot(post, impSnaps, 24, 1, asOfMs);
    const snap48h =
      ageHours >= primaryWindowHours
        ? selectWindowSnapshot(post, impSnaps, primaryWindowHours, toleranceHours, asOfMs)
        : null;
    const snap7d = ageHours >= 168 ? selectWindowSnapshot(post, impSnaps, 168, 6, asOfMs) : null;

    if (ageHours < primaryWindowHours) {
      audit.immature.push({
        tweet_id: post.tweet_id,
        posted_at: post.posted_at,
        due_48h_at: new Date(postedMs + primaryWindowHours * 3600 * 1000).toISOString(),
      });
      audit.next_captures.push({
        tweet_id: post.tweet_id,
        window: '48h',
        due_at: new Date(postedMs + primaryWindowHours * 3600 * 1000).toISOString(),
      });
    } else if (!snap48h) {
      if (impSnaps.length === 0) {
        audit.missing_snapshot.push({ tweet_id: post.tweet_id, posted_at: post.posted_at });
      } else {
        const hasLater = impSnaps.some(
          (s) => (new Date(s.captured_at).getTime() - postedMs) / 3600000 > primaryWindowHours + toleranceHours
        );
        if (hasLater) {
          audit.late_capture.push({ tweet_id: post.tweet_id, posted_at: post.posted_at });
        } else {
          audit.early_only.push({ tweet_id: post.tweet_id, posted_at: post.posted_at });
        }
      }
    }

    if (snap48h && (snap48h.metrics.bookmarks === null || snap48h.metrics.follows === null)) {
      const missing = [];
      if (snap48h.metrics.bookmarks === null) missing.push('bookmarks');
      if (snap48h.metrics.follows === null) missing.push('follows');
      audit.missing_fields.push({ tweet_id: post.tweet_id, missing });
    }

    naturalOriginals.push({
      ...post,
      age_hours: Number(ageHours.toFixed(2)),
      week: getBeijingIsoWeek(new Date(post.posted_at)),
      time_slot: getBeijingTimeSlot(new Date(post.posted_at)),
      length_bucket: getLengthBucket(post.weighted_length),
      snap_2h: snap2h,
      snap_24h: snap24h,
      snap_48h: snap48h,
      snap_7d: snap7d,
      impressions_48h: snap48h ? snap48h.metrics.impressions : null,
      metrics_48h: snap48h ? snap48h.metrics : null,
      latest_snapshot: impSnaps.length > 0
        ? [...impSnaps].sort((a, b) => new Date(b.captured_at) - new Date(a.captured_at))[0]
        : null,
      baseline_48h: null,
      baseline_n: 0,
      multiple: null,
      is_breakout: null,
    });
  }

  // 按发布时间升序计算每条合格 48h 原创帖的无泄漏历史基准
  const qualified48h = naturalOriginals
    .filter((p) => p.snap_48h !== null && !p.deleted)
    .sort((a, b) => new Date(a.posted_at).getTime() - new Date(b.posted_at).getTime());

  for (const post of qualified48h) {
    const pPostedMs = new Date(post.posted_at).getTime();
    // 严格筛选：自己除外、发布早于本帖、且其 48h 快照采样时间 <= 本帖发布时间！
    const priorCandidates = qualified48h
      .filter((q) => {
        if (q.tweet_id === post.tweet_id) return false;
        const qPostedMs = new Date(q.posted_at).getTime();
        const qCapMs = new Date(q.snap_48h.captured_at).getTime();
        return qPostedMs < pPostedMs && qCapMs <= pPostedMs;
      })
      .sort((a, b) => new Date(b.posted_at).getTime() - new Date(a.posted_at).getTime())
      .slice(0, baselinePostsLimit);

    post.baseline_n = priorCandidates.length;
    if (priorCandidates.length >= minBaselinePosts) {
      const baseMedian = median(priorCandidates.map((q) => q.impressions_48h));
      if (baseMedian !== null && baseMedian > 0) {
        post.baseline_48h = Number(baseMedian.toFixed(2));
        post.multiple = Number((post.impressions_48h / baseMedian).toFixed(4));
        post.is_breakout = post.impressions_48h / baseMedian >= breakoutMultiple;
      }
    }
  }

  // 主周期：最近 lookback_days 天（按发帖日期入组）
  const lookbackStartMs = asOfMs - lookbackDays * 24 * 3600 * 1000;
  const periodPosts = qualified48h.filter((p) => new Date(p.posted_at).getTime() >= lookbackStartMs);
  const periodNoAnomalies = periodPosts.filter((p) => !p.anomaly_note);

  // 按分类汇总
  const byCategoryMap = new Map();
  for (const p of periodPosts) {
    const key = p.category || '未分类';
    if (!byCategoryMap.has(key)) byCategoryMap.set(key, []);
    byCategoryMap.get(key).push(p);
  }

  const categorySummaries = Array.from(byCategoryMap.entries())
    .map(([cat, items]) => summarizeGroup(cat, items, { minGroupPosts }))
    .sort((a, b) => {
      // 可推荐组优先，其次按 Wilson 下限降序，再按中位倍数降序
      const rankA = a.baselined_n >= 10 ? 2 : a.baselined_n >= minGroupPosts ? 1 : 0;
      const rankB = b.baselined_n >= 10 ? 2 : b.baselined_n >= minGroupPosts ? 1 : 0;
      if (rankA !== rankB) return rankB - rankA;
      const wlDiff = (b.wilson_lower ?? -1) - (a.wilson_lower ?? -1);
      if (wlDiff !== 0) return wlDiff;
      return (b.median_multiple ?? -1) - (a.median_multiple ?? -1);
    });

  // 不含异常标注帖的分类对照
  const noAnomalyCatMap = new Map();
  for (const p of periodNoAnomalies) {
    const key = p.category || '未分类';
    if (!noAnomalyCatMap.has(key)) noAnomalyCatMap.set(key, []);
    noAnomalyCatMap.get(key).push(p);
  }
  const categorySummariesNoAnomalies = Array.from(noAnomalyCatMap.entries()).map(([cat, items]) =>
    summarizeGroup(cat, items, { minGroupPosts })
  );

  // 排行与区间重叠判定
  const recommendedGroups = categorySummaries.filter((g) => g.baselined_n >= 10);
  const rawBreakoutLeader =
    categorySummaries
      .filter((g) => g.baselined_n > 0 && g.breakout_rate !== null)
      .sort((a, b) => (b.breakout_rate ?? -1) - (a.breakout_rate ?? -1))[0] || null;
  const steadyLeader = recommendedGroups[0] || null;
  let ciOverlapNote = null;
  if (recommendedGroups.length >= 2) {
    const first = recommendedGroups[0];
    const second = recommendedGroups[1];
    if (second.wilson_upper >= first.wilson_lower) {
      ciOverlapNote = `${first.group} 与 ${second.group} 的 95% Wilson 区间存在重叠，差异尚不明确`;
    }
  }

  // 多维分组（hook / format / length_bucket / time_slot / has_question）
  const groupByField = (list, fieldFn) => {
    const map = new Map();
    for (const p of list) {
      const k = fieldFn(p);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(p);
    }
    return Array.from(map.entries())
      .map(([k, items]) => summarizeGroup(k, items, { minGroupPosts }))
      .sort((a, b) => b.total_qualified - a.total_qualified);
  };

  const breakdowns = {
    hook: groupByField(periodPosts, (p) => p.hook || '未标注'),
    format: groupByField(periodPosts, (p) => p.format || '纯文字'),
    length_bucket: groupByField(periodPosts, (p) => p.length_bucket),
    time_slot: groupByField(periodPosts, (p) => p.time_slot),
    has_question: groupByField(periodPosts, (p) => (p.has_question ? '带提问' : '不带提问')),
  };

  // 每周曝光中位数走势（全量合格 48h 帖按北京时间周归属）
  const weekMap = new Map();
  for (const p of qualified48h) {
    if (!weekMap.has(p.week)) weekMap.set(p.week, []);
    weekMap.get(p.week).push(p);
  }
  const weeklyTrend = Array.from(weekMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, items]) => ({
      week,
      count: items.length,
      median_impressions: median(items.map((p) => p.impressions_48h)),
      breakouts: items.filter((p) => p.is_breakout === true).length,
      bookmarks_per_1000: computeRatePer1000(items, 'bookmarks').value,
    }));

  // 同一观点首发 vs 深化配对比较
  const byIdeaId = new Map();
  for (const p of qualified48h) {
    if (!p.idea_id) continue;
    if (!byIdeaId.has(p.idea_id)) byIdeaId.set(p.idea_id, []);
    byIdeaId.get(p.idea_id).push(p);
  }
  const rewritePairs = [];
  const firstPostOnly = [];
  for (const [ideaId, items] of byIdeaId.entries()) {
    const sorted = [...items].sort((a, b) => new Date(a.posted_at) - new Date(b.posted_at));
    firstPostOnly.push(sorted[0]);
    if (sorted.length >= 2) {
      const orig = sorted[0];
      const recycles = sorted.slice(1);
      rewritePairs.push({
        idea_id: ideaId,
        original_tweet_id: orig.tweet_id,
        original_impressions: orig.impressions_48h,
        original_multiple: orig.multiple,
        recycle_count: recycles.length,
        recycle_median_impressions: median(recycles.map((r) => r.impressions_48h)),
        recycle_median_multiple: median(recycles.map((r) => r.multiple).filter(Number.isFinite)),
      });
    }
  }

  // Top 3 & Bottom 3 原帖（样本不足时严禁重复列同帖！）
  const rankedByPerf = [...periodPosts].sort((a, b) => {
    const mA = a.multiple !== null ? a.multiple : -1;
    const mB = b.multiple !== null ? b.multiple : -1;
    if (mA !== mB) return mB - mA;
    return (b.impressions_48h ?? -1) - (a.impressions_48h ?? -1);
  });
  const topPosts = rankedByPerf.slice(0, 3);
  const topIdSet = new Set(topPosts.map((p) => p.tweet_id));
  const bottomPosts = [...rankedByPerf]
    .reverse()
    .filter((p) => !topIdSet.has(p.tweet_id))
    .slice(0, 3);

  // 同类相近时段成对比较（可能原因）
  const pairedComparisons = [];
  for (const [cat, items] of byCategoryMap.entries()) {
    if (items.length < 2) continue;
    const sorted = [...items].sort((a, b) => b.impressions_48h - a.impressions_48h);
    const high = sorted[0];
    const low = sorted[sorted.length - 1];
    if (high.tweet_id !== low.tweet_id) {
      pairedComparisons.push({
        category: cat,
        high: { tweet_id: high.tweet_id, impressions_48h: high.impressions_48h, multiple: high.multiple, hook: high.hook, format: high.format, time_slot: high.time_slot, anomaly_note: high.anomaly_note },
        low: { tweet_id: low.tweet_id, impressions_48h: low.impressions_48h, multiple: low.multiple, hook: low.hook, format: low.format, time_slot: low.time_slot, anomaly_note: low.anomaly_note },
      });
    }
  }

  // 整体汇总指标
  const overall = summarizeGroup('全量自然原创主帖', periodPosts, { minGroupPosts });

  // 覆盖率统计
  const matureOriginalsCount = naturalOriginals.filter((p) => p.age_hours >= primaryWindowHours && !p.deleted).length;
  const qualified48hCount = qualified48h.length;
  const coverage = {
    has_manifest: hasManifest,
    manifest_total: hasManifest ? manifestIds.size : null,
    imported_originals: naturalOriginals.length,
    mature_originals: matureOriginalsCount,
    qualified_48h: qualified48hCount,
    coverage_rate:
      hasManifest && manifestIds.size > 0
        ? Number((qualified48hCount / manifestIds.size).toFixed(4))
        : matureOriginalsCount > 0
          ? Number((qualified48hCount / matureOriginalsCount).toFixed(4))
          : null,
    note: hasManifest
      ? '基于正式发布清单计算覆盖率'
      : '未关联正式发布清单（或沙盒模式），覆盖率未知，仅展示已导入成熟帖中的 48h 合格占比',
  };

  // 生成候选经验（仅 status=proposed，必须附真实样本证据、对照值与反例）
  const proposedInsights = [];
  const bestBookmarkCat = [...categorySummaries]
    .filter((c) => c.bookmarks_per_1000.value !== null && c.bookmarks_per_1000.valid_n >= minGroupPosts)
    .sort((a, b) => b.bookmarks_per_1000.value - a.bookmarks_per_1000.value)[0];

  if (bestBookmarkCat && overall.bookmarks_per_1000.value !== null) {
    const catPosts = byCategoryMap.get(bestBookmarkCat.group) || [];
    const lowCounter = [...catPosts]
      .filter((p) => p.metrics_48h && p.metrics_48h.bookmarks !== null)
      .sort((a, b) => a.metrics_48h.bookmarks - b.metrics_48h.bookmarks)[0];

    proposedInsights.push({
      id: `rule_${reportWeek.toLowerCase().replace('-', '')}_bm_${isSandbox ? 'sbx_' : ''}01`,
      status: 'proposed',
      is_sandbox: isSandbox,
      scope: bestBookmarkCat.group,
      hypothesis: `「${bestBookmarkCat.group}」近 ${lookbackDays} 天每千曝光收藏为 ${bestBookmarkCat.bookmarks_per_1000.value}（全站 ${overall.bookmarks_per_1000.value}），可优先保留可复用的实操细节与步骤`,
      metric: 'bookmarks_per_1000',
      evidence_post_ids: bestBookmarkCat.post_ids.slice(0, 10),
      comparison: {
        group_value: bestBookmarkCat.bookmarks_per_1000.value,
        overall_value: overall.bookmarks_per_1000.value,
      },
      counterexamples: lowCounter ? [lowCounter.tweet_id] : [],
      period: reportWeek,
      report_id: reportWeek,
      sample_size: bestBookmarkCat.bookmarks_per_1000.valid_n,
      review_after_days: 28,
      created_at: asOfDate.toISOString(),
    });
  }

  if (steadyLeader) {
    const catPosts = byCategoryMap.get(steadyLeader.group) || [];
    const nonBreakout = catPosts.find((p) => p.is_breakout === false);
    proposedInsights.push({
      id: `rule_${reportWeek.toLowerCase().replace('-', '')}_bo_${isSandbox ? 'sbx_' : ''}02`,
      status: 'proposed',
      is_sandbox: isSandbox,
      scope: steadyLeader.group,
      hypothesis: `「${steadyLeader.group}」在达标样本（n=${steadyLeader.baselined_n}）中 Wilson 下限最高（${(steadyLeader.wilson_lower * 100).toFixed(1)}%），可作为下周稳定主线之一`,
      metric: 'breakout_rate',
      evidence_post_ids: steadyLeader.post_ids.slice(0, 10),
      comparison: {
        breakout_rate: steadyLeader.breakout_rate,
        wilson_lower: steadyLeader.wilson_lower,
        wilson_upper: steadyLeader.wilson_upper,
      },
      counterexamples: nonBreakout ? [nonBreakout.tweet_id] : [],
      period: reportWeek,
      report_id: reportWeek,
      sample_size: steadyLeader.baselined_n,
      review_after_days: 28,
      created_at: asOfDate.toISOString(),
    });
  }

  return {
    version: ANALYTICS_VERSION,
    sandbox: isSandbox,
    as_of: asOfDate.toISOString(),
    as_of_beijing: formatBeijingDateTime(asOfDate),
    report_week: reportWeek,
    parameters: {
      primary_window_hours: primaryWindowHours,
      tolerance_hours: toleranceHours,
      baseline_posts: baselinePostsLimit,
      min_baseline_posts: minBaselinePosts,
      breakout_multiple: breakoutMultiple,
      min_group_posts: minGroupPosts,
      lookback_days: lookbackDays,
    },
    coverage,
    audit,
    overall,
    category_summaries: categorySummaries,
    category_summaries_no_anomalies: categorySummariesNoAnomalies,
    recommended_groups: recommendedGroups,
    raw_breakout_leader: rawBreakoutLeader,
    steady_leader: steadyLeader,
    ci_overlap_note: ciOverlapNote,
    breakdowns,
    weekly_trend: weeklyTrend,
    rewrite_pairs: rewritePairs,
    first_post_only_count: firstPostOnly.length,
    top_posts: topPosts,
    bottom_posts: bottomPosts,
    paired_comparisons: pairedComparisons,
    non_original_count: nonOriginalPosts.length,
    views_only_posts: viewsOnlyPosts,
    all_period_posts: periodPosts,
    all_qualified_posts: qualified48h,
    experiments,
    proposed_insights: proposedInsights,
  };
}

// =========================================================================
// 周报 Markdown 渲染（第 7 节完整 5 部分）
// =========================================================================

function fmtPct(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '数据不足';
  return `${(val * 100).toFixed(1)}%`;
}

function fmtNum(val, suffix = '') {
  if (val === null || val === undefined || !Number.isFinite(val)) return '无数据';
  return `${val}${suffix}`;
}

function renderMarkdownReport(data) {
  const lines = [];
  const badge = data.sandbox ? '【沙盒合成数据 · 严禁用于正式决策】' : '【正式数据】';

  lines.push(`# X-Auto-Echo 每周复盘报告（${data.report_week}） ${badge}`);
  lines.push('');
  lines.push(`- **数据截至时间（北京时间）**：${data.as_of_beijing}（UTC \`${data.as_of}\`）`);
  lines.push(`- **统计口径版本**：\`${data.version}\`｜主窗：\`${data.parameters.primary_window_hours}h ± ${data.parameters.tolerance_hours}h\`｜近 \`${data.parameters.lookback_days}\` 天｜爆款阈值：\`>= ${data.parameters.breakout_multiple}x\`（基准池最近 ${data.parameters.baseline_posts} 条，最少 ${data.parameters.min_baseline_posts} 条）`);
  lines.push(`- **覆盖率与限制**：${data.coverage.note}｜已导入自然原创 ${data.coverage.imported_originals} 条，成熟 ${data.coverage.mature_originals} 条，合格 48h 快照 ${data.coverage.qualified_48h} 条`);
  lines.push(`- **异常与缺测**：漏采 ${data.audit.missing_snapshot.length}｜晚采 ${data.audit.late_capture.length}｜仅早采 ${data.audit.early_only.length}｜待成熟 ${data.audit.immature.length}｜已删 ${data.audit.deleted.length}｜缺字段 ${data.audit.missing_fields.length}｜非原创分离 ${data.non_original_count}｜仅 views 口径 ${data.views_only_posts.length}`);
  lines.push('');

  // 1. 一句结论
  lines.push('## 1. 一句结论');
  lines.push('');
  if (data.all_period_posts.length === 0) {
    lines.push('- **当前周期无合格 48h 原创帖数据（数据不足）**，请先按 48h 窗口补录真实快照后再复盘。');
  } else {
    const boText = data.steady_leader
      ? `**${data.steady_leader.group}**（爆款 ${data.steady_leader.breakouts}/${data.steady_leader.baselined_n} = ${fmtPct(data.steady_leader.breakout_rate)}，95% Wilson ${fmtPct(data.steady_leader.wilson_lower)}～${fmtPct(data.steady_leader.wilson_upper)}）`
      : data.raw_breakout_leader
        ? `数据不足（暂未满 10 条推荐门槛；原始最高为 ${data.raw_breakout_leader.group} ${data.raw_breakout_leader.breakouts}/${data.raw_breakout_leader.baselined_n}，仅作观察）`
        : '数据不足（尚无满足基准条件的合格样本）';

    const stableLeader = [...data.category_summaries]
      .filter((c) => c.total_qualified >= data.parameters.min_group_posts && c.median_impressions !== null)
      .sort((a, b) => b.median_impressions - a.median_impressions)[0];
    const stableText = stableLeader
      ? `**${stableLeader.group}**（48h 曝光中位数 ${stableLeader.median_impressions}，去最高帖后 ${fmtNum(stableLeader.without_top1 && stableLeader.without_top1.median_impressions)}）`
      : '数据不足（尚无满 5 条样本分类）';

    const bmLeader = [...data.category_summaries]
      .filter((c) => c.bookmarks_per_1000.value !== null && c.bookmarks_per_1000.valid_n >= data.parameters.min_group_posts)
      .sort((a, b) => b.bookmarks_per_1000.value - a.bookmarks_per_1000.value)[0];
    const bmText = bmLeader
      ? `**${bmLeader.group}**（每千曝光收藏 ${bmLeader.bookmarks_per_1000.value}，有效分母 n=${bmLeader.bookmarks_per_1000.valid_n}）`
      : '数据不足（缺少足够的有效收藏样本）';

    const followLeader = [...data.category_summaries]
      .filter((c) => c.follows_per_1000.value !== null && c.follows_per_1000.valid_n >= data.parameters.min_group_posts)
      .sort((a, b) => b.follows_per_1000.value - a.follows_per_1000.value)[0];
    const followText = followLeader
      ? `**${followLeader.group}**（每千曝光新增关注 ${followLeader.follows_per_1000.value}，有效分母 n=${followLeader.follows_per_1000.valid_n}）`
      : `**无单帖归因关注数据，无法判断涨粉**（参考全站每千曝光主页访问：${fmtNum(data.overall.profile_visits_per_1000.value)}，有效分母 n=${data.overall.profile_visits_per_1000.valid_n}）`;

    lines.push(`- **哪类爆款率高**：${boText}${data.ci_overlap_note ? `；注：${data.ci_overlap_note}` : ''}`);
    lines.push(`- **哪类平时更稳**：${stableText}`);
    lines.push(`- **哪类值得收藏**：${bmText}`);
    lines.push(`- **哪类带来关注**：${followText}`);
  }
  lines.push('');

  // 2. 图表与原帖
  lines.push('## 2. 分类排行、趋势与原帖对照');
  lines.push('');
  lines.push('### 分类爆款率与稳健性（近 ' + data.parameters.lookback_days + ' 天）');
  lines.push('');
  if (data.category_summaries.length === 0) {
    lines.push('暂无分类数据（数据不足）。');
  } else {
    lines.push('| 主分类 | 合格帖 | 有基准样本 | 爆款数 | 爆款率 | 95% Wilson 区间 | 曝光中位数 | 去最高帖中位数 | 每千曝光收藏(n) | 每千曝光关注(n) | 状态 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |');
    for (const c of data.category_summaries) {
      const ci =
        c.wilson_lower !== null ? `${fmtPct(c.wilson_lower)}～${fmtPct(c.wilson_upper)}` : '数据不足';
      const bm =
        c.bookmarks_per_1000.value !== null
          ? `${c.bookmarks_per_1000.value} (${c.bookmarks_per_1000.valid_n})`
          : '无数据';
      const fl =
        c.follows_per_1000.value !== null
          ? `${c.follows_per_1000.value} (${c.follows_per_1000.valid_n})`
          : '无数据（不可判涨粉）';
      const corr = c.has_correlated_versions ? '（含同观点多版本）' : '';
      lines.push(
        `| ${c.group} | ${c.total_qualified} | ${c.baselined_n} | ${c.breakouts} | ${fmtPct(c.breakout_rate)} | ${ci} | ${fmtNum(c.median_impressions)} | ${fmtNum(c.without_top1 && c.without_top1.median_impressions)} | ${bm} | ${fl} | ${c.tier}${corr} |`
      );
    }
  }
  lines.push('');

  lines.push('### 每周 48h 曝光中位数走势（北京时间周一为始）');
  lines.push('');
  if (data.weekly_trend.length === 0) {
    lines.push('暂无周趋势数据。');
  } else {
    lines.push('| 周次 | 合格帖数 | 48h 曝光中位数 | 爆款数 | 每千曝光收藏 |');
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const w of data.weekly_trend) {
      lines.push(`| ${w.week} | ${w.count} | ${fmtNum(w.median_impressions)} | ${w.breakouts} | ${fmtNum(w.bookmarks_per_1000)} |`);
    }
  }
  lines.push('');

  lines.push('### 同一观点重写效果配对（首发 vs 深化）');
  lines.push('');
  if (data.rewrite_pairs.length === 0) {
    lines.push(`暂无有效配对样本（有效对数=0；按观点仅取首发帖数=${data.first_post_only_count}）。`);
  } else {
    lines.push(`有效配对观点数：${data.rewrite_pairs.length}（按观点仅取首发共 ${data.first_post_only_count} 条）`);
    lines.push('');
    lines.push('| idea_id | 首发曝光 | 首发倍数 | 深化次数 | 深化曝光中位数 | 深化倍数中位数 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const p of data.rewrite_pairs) {
      lines.push(
        `| ${p.idea_id} | ${p.original_impressions} | ${fmtNum(p.original_multiple, 'x')} | ${p.recycle_count} | ${fmtNum(p.recycle_median_impressions)} | ${fmtNum(p.recycle_median_multiple, 'x')} |`
      );
    }
  }
  lines.push('');

  lines.push('### 表现最好（Top 3）与最差（Bottom 3）原帖');
  lines.push('');
  const renderPostLine = (p, idx) =>
    `${idx + 1}. \`${p.tweet_id}\`｜${p.category}｜开头：${p.hook}｜发布：${formatBeijingDateTime(new Date(p.posted_at))}｜48h曝光：${p.impressions_48h}｜基准倍数：${p.multiple !== null ? `${p.multiple.toFixed(2)}x` : '无基准'}${p.anomaly_note ? `｜标注：${p.anomaly_note}` : ''}\n   > ${String(p.text || '').replace(/\r?\n/g, ' ')}`;

  lines.push('**表现最好**');
  if (data.top_posts.length === 0) {
    lines.push('- 暂无样本');
  } else {
    data.top_posts.forEach((p, idx) => lines.push(renderPostLine(p, idx)));
  }
  lines.push('');
  lines.push('**表现最差（与 Top 3 严格去重，样本不足时不重复列同帖）**');
  if (data.bottom_posts.length === 0) {
    lines.push('- 样本不足，无额外最差帖可列');
  } else {
    data.bottom_posts.forEach((p, idx) => lines.push(renderPostLine(p, idx)));
  }
  lines.push('');

  if (data.audit.next_captures.length > 0) {
    lines.push('### 下一批待采时间（48h 窗口）');
    for (const c of data.audit.next_captures.slice(0, 10)) {
      lines.push(`- \`${c.tweet_id}\`：${formatBeijingDateTime(new Date(c.due_at))}（${c.window}）`);
    }
    lines.push('');
  }

  // 3. 可能原因
  lines.push('## 3. 可能原因（区分观察、猜测与行动）');
  lines.push('');
  if (data.paired_comparisons.length === 0) {
    lines.push('- 当前同类样本不足 2 条，暂无法做同类成对对比。');
  } else {
    for (const pair of data.paired_comparisons.slice(0, 3)) {
      lines.push(`- **观察（${pair.category}）**：\`${pair.high.tweet_id}\`（${pair.high.impressions_48h} 曝光，开头=${pair.high.hook}，形式=${pair.high.format}，时段=${pair.high.time_slot}）显著高于 \`${pair.low.tweet_id}\`（${pair.low.impressions_48h} 曝光，开头=${pair.low.hook}，形式=${pair.low.format}，时段=${pair.low.time_slot}）。`);
      lines.push(`- **猜测**：差异可能与开头切入方式（${pair.high.hook} vs ${pair.low.hook}）或发布时段/外部转发有关${pair.high.anomaly_note ? `（高曝光帖标注：${pair.high.anomaly_note}）` : ''}，不能据此断言平台算法规则，也不从单条爆款自动改写作者人设。`);
    }
  }
  lines.push(`- **异常帖排除对照**：排除作者标注异常帖后剩余 ${data.category_summaries_no_anomalies.reduce((s, c) => s + c.total_qualified, 0)} 条，详见离线看板对照表。`);
  lines.push('');

  // 4. 下一轮实验
  lines.push('## 4. 下一轮单变量实验建议');
  lines.push('');
  lines.push('- **实验设计原则**：一次只改一个变量（例如同类「开发实录」交替测试「先放实机结果」vs「先讲翻车痛点」），轮换发布时段，主指标提前锁定 `bookmarks_per_1000`，每组目标 10 条、4 周复盘，样本不足则延长或标未决，严禁为凑样本重复刷帖。');
  lines.push('- **保留自由探索**：保留约 20% 自由选题空间，允许无灵感日发 0 条。');
  lines.push('');

  // 5. 上次建议有效吗 & 经验候选
  lines.push('## 5. 上次建议复盘与本周经验候选（仅 proposed，需人工批准）');
  lines.push('');
  if (data.experiments.length === 0) {
    lines.push('- 上周暂无已登记的进行中实验，可从下周起记录实验编号 `experiment_id` 以便自动对照收益与代价。');
  } else {
    for (const exp of data.experiments) {
      lines.push(`- 实验 \`${exp.id}\`（${exp.variable || '单变量'}）：状态=${exp.status || 'running'}｜主指标=${exp.metric || 'bookmarks_per_1000'}`);
    }
  }
  lines.push('');
  if (data.proposed_insights.length === 0) {
    lines.push('- 本周无满足样本证据门槛的新增经验候选。');
  } else {
    for (const ins of data.proposed_insights) {
      lines.push(`- **[\`${ins.id}\`]**（\`${ins.status}\`｜范围：${ins.scope}｜样本 n=${ins.sample_size}）：${ins.hypothesis}`);
      lines.push(`  - 证据帖：\`${ins.evidence_post_ids.join(', ')}\`｜反例：\`${ins.counterexamples.join(', ') || '无'}\``);
    }
  }
  lines.push('');

  if (data.codex_analysis) {
    lines.push('## 6. Codex 深度归因与内容创作经验提炼（只读分析）');
    lines.push('');
    if (data.codex_analysis.ok) {
      const ca = data.codex_analysis.result;
      lines.push(`- **一句话总评**：${ca.summary || '无'}`);
      if (Array.isArray(ca.attribution_notes) && ca.attribution_notes.length > 0) {
        lines.push('- **归因观察与猜测**：');
        for (const note of ca.attribution_notes) {
          lines.push(`  - ${note}`);
        }
      }
      if (Array.isArray(ca.next_week_experiments) && ca.next_week_experiments.length > 0) {
        lines.push('- **下周建议尝试的实验**：');
        for (const exp of ca.next_week_experiments) {
          lines.push(`  - ${exp}`);
        }
      }
      if (Array.isArray(ca.risks) && ca.risks.length > 0) {
        lines.push('- **统计与内容风险提示**：');
        for (const risk of ca.risks) {
          lines.push(`  - ${risk}`);
        }
      }
      if (
        Array.isArray(data.codex_analysis.accepted_insights) &&
        data.codex_analysis.accepted_insights.length > 0
      ) {
        lines.push('- **已入库待审经验（status=proposed，需人工批准）**：');
        for (const ins of data.codex_analysis.accepted_insights) {
          lines.push(
            `  - [\`${ins.id}\`]（${ins.scope}｜样本 n=${ins.sample_size}）：${ins.hypothesis}`
          );
        }
      }
    } else {
      lines.push(
        `- **Codex 分析未执行（已保留本地确定性周报，未回退付费 API）**：\`${data.codex_analysis.code || 'ERROR'}\` — ${data.codex_analysis.error}`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

// =========================================================================
// 离线单页 HTML 看板（零 CDN / 严格 XSS 转义 / 交互式筛选与 SVG 图表）
// =========================================================================

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderDashboardHtml(data) {
  const clientPayload = {
    version: data.version,
    sandbox: data.sandbox,
    as_of_beijing: data.as_of_beijing,
    report_week: data.report_week,
    parameters: data.parameters,
    coverage: data.coverage,
    audit_counts: {
      missing_snapshot: data.audit.missing_snapshot.length,
      late_capture: data.audit.late_capture.length,
      early_only: data.audit.early_only.length,
      immature: data.audit.immature.length,
      deleted: data.audit.deleted.length,
      missing_fields: data.audit.missing_fields.length,
    },
    category_summaries: data.category_summaries,
    weekly_trend: data.weekly_trend,
    top_posts: data.top_posts.map((p) => ({
      tweet_id: p.tweet_id,
      category: p.category,
      hook: p.hook,
      format: p.format,
      posted_at_bj: formatBeijingDateTime(new Date(p.posted_at)),
      impressions_48h: p.impressions_48h,
      multiple: p.multiple,
      text: p.text,
      anomaly_note: p.anomaly_note,
    })),
    bottom_posts: data.bottom_posts.map((p) => ({
      tweet_id: p.tweet_id,
      category: p.category,
      hook: p.hook,
      format: p.format,
      posted_at_bj: formatBeijingDateTime(new Date(p.posted_at)),
      impressions_48h: p.impressions_48h,
      multiple: p.multiple,
      text: p.text,
      anomaly_note: p.anomaly_note,
    })),
    posts: data.all_qualified_posts.map((p) => ({
      tweet_id: p.tweet_id,
      week: p.week,
      category: p.category,
      hook: p.hook,
      format: p.format,
      posted_at: p.posted_at,
      posted_at_bj: formatBeijingDateTime(new Date(p.posted_at)),
      impressions_48h: p.impressions_48h,
      multiple: p.multiple,
      is_breakout: p.is_breakout,
      bookmarks: p.metrics_48h ? p.metrics_48h.bookmarks : null,
      follows: p.metrics_48h ? p.metrics_48h.follows : null,
      text: p.text,
    })),
    proposed_insights: data.proposed_insights,
  };

  const titleBadge = data.sandbox ? ' [沙盒合成数据]' : '';

  const categoryRowsHtml = data.category_summaries
    .map((c) => {
      const ci =
        c.wilson_lower !== null ? `${fmtPct(c.wilson_lower)} ~ ${fmtPct(c.wilson_upper)}` : '数据不足';
      const bm =
        c.bookmarks_per_1000.value !== null
          ? `${c.bookmarks_per_1000.value} (n=${c.bookmarks_per_1000.valid_n})`
          : '无数据';
      const fl =
        c.follows_per_1000.value !== null
          ? `${c.follows_per_1000.value} (n=${c.follows_per_1000.valid_n})`
          : '无数据（不可判涨粉）';
      return `<tr data-cat="${escapeHtml(c.group)}">
        <td>${escapeHtml(c.group)}</td>
        <td>${c.total_qualified}</td>
        <td>${c.baselined_n}</td>
        <td>${c.breakouts}</td>
        <td>${escapeHtml(fmtPct(c.breakout_rate))}</td>
        <td>${escapeHtml(ci)}</td>
        <td>${escapeHtml(fmtNum(c.median_impressions))}</td>
        <td>${escapeHtml(fmtNum(c.without_top1 && c.without_top1.median_impressions))}</td>
        <td>${escapeHtml(bm)}</td>
        <td>${escapeHtml(fl)}</td>
        <td>${escapeHtml(c.tier)}</td>
      </tr>`;
    })
    .join('\n');

  const topCardsHtml = data.top_posts
    .map(
      (p) => `<div class="post-card" data-cat="${escapeHtml(p.category)}">
      <div class="meta"><strong>Top</strong> · <code>${escapeHtml(p.tweet_id)}</code> · ${escapeHtml(p.category)} · ${escapeHtml(p.hook)} · ${escapeHtml(formatBeijingDateTime(new Date(p.posted_at)))} · 48h曝光 ${p.impressions_48h} · 倍数 ${p.multiple !== null ? `${p.multiple.toFixed(2)}x` : '无基准'}</div>
      <div class="body">${escapeHtml(p.text)}</div>
    </div>`
    )
    .join('\n');

  const bottomCardsHtml = data.bottom_posts
    .map(
      (p) => `<div class="post-card low" data-cat="${escapeHtml(p.category)}">
      <div class="meta"><strong>Bottom</strong> · <code>${escapeHtml(p.tweet_id)}</code> · ${escapeHtml(p.category)} · ${escapeHtml(p.hook)} · ${escapeHtml(formatBeijingDateTime(new Date(p.posted_at)))} · 48h曝光 ${p.impressions_48h} · 倍数 ${p.multiple !== null ? `${p.multiple.toFixed(2)}x` : '无基准'}</div>
      <div class="body">${escapeHtml(p.text)}</div>
    </div>`
    )
    .join('\n');

  const categories = ['全部', ...Array.from(new Set(data.all_qualified_posts.map((p) => p.category)))];
  const weeks = ['近28天', '全部周期', ...data.weekly_trend.map((w) => w.week)];

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>X-Auto-Echo 离线复盘看板 (${escapeHtml(data.report_week)})${escapeHtml(titleBadge)}</title>
  <style>
    :root { --bg:#0f1419; --card:#17202a; --border:#263340; --text:#e7e9ea; --muted:#8b98a5; --accent:#1d9bf0; --good:#00ba7c; --warn:#ffd400; --bad:#f4212e; }
    * { box-sizing: border-box; }
    body { margin:0; padding:24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background:var(--bg); color:var(--text); line-height:1.6; }
    .wrap { max-width:1180px; margin:0 auto; }
    header { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px 22px; margin-bottom:18px; }
    h1 { margin:0 0 8px 0; font-size:22px; }
    h2 { margin:20px 0 10px 0; font-size:17px; color:#fff; }
    .banner { font-size:13px; color:var(--muted); display:flex; flex-wrap:wrap; gap:14px; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; background:#2b3a4a; color:var(--warn); margin-left:8px; }
    .controls { display:flex; gap:12px; flex-wrap:wrap; margin:16px 0; align-items:center; }
    select { background:var(--card); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px 10px; font-size:13px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:12px; margin-bottom:18px; }
    .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
    .kpi .label { font-size:12px; color:var(--muted); }
    .kpi .val { font-size:22px; font-weight:700; margin-top:4px; }
    .panel { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; margin-bottom:18px; overflow-x:auto; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { border-bottom:1px solid var(--border); padding:8px 10px; text-align:left; white-space:nowrap; }
    th { color:var(--muted); font-weight:600; }
    .post-card { background:#121a22; border:1px solid var(--border); border-left:4px solid var(--good); border-radius:8px; padding:12px 14px; margin-bottom:10px; }
    .post-card.low { border-left-color:var(--bad); }
    .post-card .meta { font-size:12px; color:var(--muted); margin-bottom:6px; }
    .post-card .body { font-size:14px; white-space:pre-wrap; word-break:break-word; }
    svg { width:100%; height:auto; display:block; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>X-Auto-Echo 离线复盘看板（${escapeHtml(data.report_week)}）${data.sandbox ? '<span class="badge">沙盒合成数据</span>' : ''}</h1>
      <div class="banner">
        <span>截至时间：${escapeHtml(data.as_of_beijing)}</span>
        <span>覆盖说明：${escapeHtml(data.coverage.note)}</span>
        <span>合格48h帖：${data.coverage.qualified_48h}</span>
        <span>缺测/漏采：${data.audit.missing_snapshot.length}｜晚采：${data.audit.late_capture.length}｜待成熟：${data.audit.immature.length}</span>
        <span>口径：${data.parameters.primary_window_hours}h ± ${data.parameters.tolerance_hours}h，爆款 &gt;= ${data.parameters.breakout_multiple}x</span>
      </div>
    </header>

    <div class="controls">
      <label>周期筛选：
        <select id="periodFilter">
          ${weeks.map((w) => `<option value="${escapeHtml(w)}">${escapeHtml(w)}</option>`).join('')}
        </select>
      </label>
      <label>分类筛选：
        <select id="catFilter">
          ${categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
        </select>
      </label>
      <span id="filterStats" style="font-size:13px;color:#8b98a5;"></span>
    </div>

    <div class="grid">
      <div class="kpi"><div class="label">近 ${data.parameters.lookback_days} 天合格原创帖</div><div class="val">${data.all_period_posts.length}</div></div>
      <div class="kpi"><div class="label">48h 曝光中位数</div><div class="val">${escapeHtml(fmtNum(data.overall.median_impressions))}</div></div>
      <div class="kpi"><div class="label">每千曝光收藏</div><div class="val">${escapeHtml(fmtNum(data.overall.bookmarks_per_1000.value))}</div></div>
      <div class="kpi"><div class="label">每千曝光关注</div><div class="val">${escapeHtml(data.overall.follows_per_1000.value !== null ? String(data.overall.follows_per_1000.value) : '无数据')}</div></div>
    </div>

    <div class="panel">
      <h2>分类爆款率与 95% Wilson 区间</h2>
      <div id="wilsonChart"></div>
      <table>
        <thead>
          <tr><th>主分类</th><th>合格帖</th><th>有基准</th><th>爆款数</th><th>爆款率</th><th>95% Wilson</th><th>曝光中位数</th><th>去最高帖</th><th>收藏/千曝</th><th>关注/千曝</th><th>状态</th></tr>
        </thead>
        <tbody id="catTableBody">
          ${categoryRowsHtml || '<tr><td colspan="11">数据不足</td></tr>'}
        </tbody>
      </table>
    </div>

    <div class="panel">
      <h2>每周 48h 曝光中位数走势</h2>
      <div id="trendChart"></div>
    </div>

    <div class="panel">
      <h2>代表原帖（Top 3 与 Bottom 3，已去重）</h2>
      ${topCardsHtml || '<p>暂无样本</p>'}
      ${bottomCardsHtml || '<p style="color:#8b98a5">样本不足，无额外最差帖</p>'}
    </div>
  </div>

  <script>
    (function () {
      var DATA = ${safeJsonForScript(clientPayload)};
      function esc(s) {
        return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }
      function renderWilsonSvg() {
        var el = document.getElementById('wilsonChart');
        var rows = DATA.category_summaries.filter(function(c){ return c.baselined_n > 0; });
        if (!rows.length) { el.textContent = '暂无满足基准门槛的分类区间图'; return; }
        var h = rows.length * 36 + 24;
        var svg = ['<svg viewBox="0 0 720 ' + h + '">'];
        rows.forEach(function(c, idx){
          var y = 20 + idx * 36;
          var x0 = 150, w = 480;
          var lx = x0 + (c.wilson_lower || 0) * w;
          var ux = x0 + (c.wilson_upper || 0) * w;
          var px = x0 + (c.breakout_rate || 0) * w;
          svg.push('<text x="8" y="' + (y + 5) + '" fill="#e7e9ea" font-size="12">' + esc(c.group) + ' (n=' + c.baselined_n + ')</text>');
          svg.push('<line x1="' + x0 + '" y1="' + y + '" x2="' + (x0 + w) + '" y2="' + y + '" stroke="#263340" stroke-width="2"/>');
          svg.push('<line x1="' + lx + '" y1="' + y + '" x2="' + ux + '" y2="' + y + '" stroke="#1d9bf0" stroke-width="6" stroke-linecap="round"/>');
          svg.push('<circle cx="' + px + '" cy="' + y + '" r="5" fill="#00ba7c"/>');
          svg.push('<text x="' + (x0 + w + 10) + '" y="' + (y + 5) + '" fill="#8b98a5" font-size="11">' + ((c.breakout_rate||0)*100).toFixed(1) + '%</text>');
        });
        svg.push('</svg>');
        el.innerHTML = svg.join('');
      }
      function renderTrendSvg() {
        var el = document.getElementById('trendChart');
        var rows = DATA.weekly_trend || [];
        if (!rows.length) { el.textContent = '暂无周走势数据'; return; }
        var maxV = Math.max.apply(null, rows.map(function(r){ return r.median_impressions || 1; }));
        var w = 720, h = 180, pad = 40;
        var step = rows.length > 1 ? (w - pad * 2) / (rows.length - 1) : 0;
        var pts = rows.map(function(r, i){
          var x = pad + (rows.length > 1 ? i * step : (w - pad * 2) / 2);
          var y = h - pad - ((r.median_impressions || 0) / maxV) * (h - pad * 2);
          return { x: x, y: y, r: r };
        });
        var poly = pts.map(function(p){ return p.x + ',' + p.y; }).join(' ');
        var svg = ['<svg viewBox="0 0 ' + w + ' ' + h + '">'];
        if (pts.length > 1) {
          svg.push('<polyline fill="none" stroke="#1d9bf0" stroke-width="2.5" points="' + poly + '"/>');
        }
        pts.forEach(function(p){
          svg.push('<circle cx="' + p.x + '" cy="' + p.y + '" r="4.5" fill="#00ba7c"/>');
          svg.push('<text x="' + p.x + '" y="' + (p.y - 10) + '" text-anchor="middle" fill="#e7e9ea" font-size="11">' + esc(p.r.median_impressions) + '</text>');
          svg.push('<text x="' + p.x + '" y="' + (h - 12) + '" text-anchor="middle" fill="#8b98a5" font-size="11">' + esc(p.r.week) + '</text>');
        });
        svg.push('</svg>');
        el.innerHTML = svg.join('');
      }
      function applyFilters() {
        var cat = document.getElementById('catFilter').value;
        var period = document.getElementById('periodFilter').value;
        var rows = document.querySelectorAll('#catTableBody tr[data-cat]');
        rows.forEach(function(tr){
          tr.style.display = (cat === '全部' || tr.getAttribute('data-cat') === cat) ? '' : 'none';
        });
        var cards = document.querySelectorAll('.post-card[data-cat]');
        cards.forEach(function(card){
          card.style.display = (cat === '全部' || card.getAttribute('data-cat') === cat) ? '' : 'none';
        });
        var matched = DATA.posts.filter(function(p){
          var okCat = cat === '全部' || p.category === cat;
          var okPer = period === '全部周期' || period === '近28天' || p.week === period;
          return okCat && okPer;
        });
        document.getElementById('filterStats').textContent = '当前筛选匹配合格帖：' + matched.length + ' 条';
      }
      renderWilsonSvg();
      renderTrendSvg();
      document.getElementById('catFilter').addEventListener('change', applyFilters);
      document.getElementById('periodFilter').addEventListener('change', applyFilters);
      applyFilters();
    })();
  </script>
</body>
</html>
`;
}

async function analyzeReportWithCodex(data, options = {}) {
  const configDir = options.configDir || path.join(ROOT_DIR, 'config');
  const promptPath = path.join(configDir, 'prompts', 'weekly_analysis.md');
  const personaPath = path.join(configDir, 'persona.md');
  const schemaPath = path.join(configDir, 'schemas', 'weekly_analysis.schema.json');

  const taskPrompt = fs.existsSync(promptPath)
    ? stripBom(fs.readFileSync(promptPath, 'utf8')).trim()
    : '请只读分析 <data> 中的周报统计数据，提炼内容创作经验，输出 JSON。';
  const persona = fs.existsSync(personaPath)
    ? stripBom(fs.readFileSync(personaPath, 'utf8')).trim()
    : '';

  const compactSummary = {
    report_week: data.report_week,
    as_of_beijing: data.as_of_beijing,
    sandbox: data.sandbox,
    parameters: data.parameters,
    coverage: data.coverage,
    overall: data.overall,
    category_summaries: data.category_summaries,
    weekly_trend: data.weekly_trend,
    rewrite_pairs: data.rewrite_pairs,
    top_posts: data.top_posts.map((p) => ({
      tweet_id: p.tweet_id,
      category: p.category,
      hook: p.hook,
      format: p.format,
      impressions_48h: p.impressions_48h,
      multiple: p.multiple,
      anomaly_note: p.anomaly_note,
      text: p.text,
    })),
    bottom_posts: data.bottom_posts.map((p) => ({
      tweet_id: p.tweet_id,
      category: p.category,
      hook: p.hook,
      format: p.format,
      impressions_48h: p.impressions_48h,
      multiple: p.multiple,
      text: p.text,
    })),
    paired_comparisons: data.paired_comparisons,
  };

  const fullPrompt = [
    persona,
    '',
    '---',
    '',
    taskPrompt,
    '',
    '<data>',
    JSON.stringify(compactSummary, null, 2).replace(/<\/data>/gi, '</data_escaped>'),
    '</data>',
  ]
    .filter(Boolean)
    .join('\n');

  const codexRunner = typeof options.codexExec === 'function' ? options.codexExec : execCodex;
  const validPostIdSet = new Set((data.all_qualified_posts || []).map((p) => p.tweet_id));

  try {
    const res = await codexRunner({
      prompt: fullPrompt,
      schemaPath,
      settings: options.settings,
      codexConfig: options.codexConfig,
      circuitPath: options.circuitPath,
      lockDir: options.lockDir,
      now: new Date(data.as_of),
      taskKey: `weekly_analysis_${data.report_week}`,
    });

    const parsed = res.parsed || {};
    const rawInsights = Array.isArray(parsed.proposed_insights) ? parsed.proposed_insights : [];
    const acceptedInsights = [];

    rawInsights.forEach((item, idx) => {
      if (!item || !item.hypothesis) return;
      const verifiedIds = (Array.isArray(item.evidence_post_ids) ? item.evidence_post_ids : []).filter(
        (id) => validPostIdSet.has(String(id))
      );
      if (verifiedIds.length === 0) {
        return; // 拒绝无真实证据或幻觉 ID 的经验
      }
      const verifiedCounters = (Array.isArray(item.counterexamples) ? item.counterexamples : []).filter(
        (id) => validPostIdSet.has(String(id))
      );
      acceptedInsights.push({
        id: `rule_${data.report_week.toLowerCase().replace('-', '')}_codex_${data.sandbox ? 'sbx_' : ''}${String(idx + 1).padStart(2, '0')}`,
        status: 'proposed',
        source: 'codex-weekly-analysis',
        is_sandbox: data.sandbox,
        scope: item.scope || '全局',
        hypothesis: String(item.hypothesis).trim(),
        metric: item.metric || 'bookmarks_per_1000',
        evidence_post_ids: verifiedIds,
        counterexamples: verifiedCounters,
        period: data.report_week,
        report_id: data.report_week,
        sample_size: verifiedIds.length,
        review_after_days: 28,
        created_at: data.as_of,
      });
    });

    return {
      ok: true,
      result: parsed,
      accepted_insights: acceptedInsights,
    };
  } catch (err) {
    return {
      ok: false,
      code: err && err.code ? err.code : 'CODEX_ANALYSIS_FAILED',
      error: err && err.message ? err.message : String(err),
      accepted_insights: [],
    };
  }
}

async function generateReportsWithCodex(options = {}) {
  const isSandbox = options.sandbox === true;
  const data = buildAnalyticsReportData(options);
  const codexAnalysis = await analyzeReportWithCodex(data, options);
  data.codex_analysis = codexAnalysis;

  const reportsDir =
    options.reportsDir ||
    (isSandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'reports')
      : path.join(ROOT_DIR, 'reports'));
  const analyticsDir =
    options.analyticsDir ||
    (isSandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'analytics')
      : path.join(ROOT_DIR, 'data', 'analytics'));

  fs.mkdirSync(reportsDir, { recursive: true });
  const mdPath = path.join(reportsDir, `${data.report_week}.md`);
  const htmlPath = path.join(reportsDir, 'dashboard.html');
  const insightsPath = path.join(analyticsDir, 'insights.json');

  const markdown = renderMarkdownReport(data);
  const html = renderDashboardHtml(data);

  fs.writeFileSync(mdPath, markdown, 'utf8');
  fs.writeFileSync(htmlPath, html, 'utf8');

  const allProposed = [
    ...(data.proposed_insights || []),
    ...(codexAnalysis.accepted_insights || []),
  ];
  if (allProposed.length > 0) {
    upsertProposedInsights(insightsPath, allProposed);
  }

  return {
    data,
    codexAnalysis,
    mdPath,
    htmlPath,
    insightsPath,
    markdown,
    html,
  };
}

async function syncMetricsFromX(options = {}) {
  const analyticsDir = options.analyticsDir || path.join(ROOT_DIR, 'data', 'analytics');
  const postsPath = path.join(analyticsDir, 'posts.json');
  const snapshotsPath = path.join(analyticsDir, 'snapshots.json');

  const existingPosts = fs.existsSync(postsPath) ? readJson(postsPath) : [];
  const existingSnapshots = fs.existsSync(snapshotsPath) ? readJson(snapshotsPath) : [];

  const targetIds =
    Array.isArray(options.tweetIds) && options.tweetIds.length > 0
      ? options.tweetIds
      : existingPosts
          .filter((p) => p && !p.is_sandbox && !p.deleted && /^\d{5,}$/.test(String(p.tweet_id)))
          .map((p) => String(p.tweet_id));

  if (targetIds.length === 0) {
    return { ok: true, synced: 0, metricScope: 'none', message: '暂无可采样的正式推文 ID' };
  }

  const fetched = await fetchTweetMetrics(targetIds, options);
  const snapMap = new Map(existingSnapshots.map((s) => [snapshotKey(s.tweet_id, s.captured_at), s]));
  let added = 0;

  for (const item of fetched.snapshots) {
    if (item.metrics.impressions === null) {
      continue;
    }
    const key = snapshotKey(item.tweet_id, item.captured_at);
    if (!snapMap.has(key)) {
      snapMap.set(key, {
        tweet_id: item.tweet_id,
        captured_at: item.captured_at,
        metric_basis: 'impressions',
        metrics: item.metrics,
      });
      added += 1;
    }
  }

  if (added > 0) {
    fs.mkdirSync(analyticsDir, { recursive: true });
    saveJsonAtomic(snapshotsPath, Array.from(snapMap.values()));
  }

  return {
    ok: true,
    synced: added,
    fetchedCount: fetched.snapshots.length,
    metricScope: fetched.metricScope,
  };
}

function generateReports(options = {}) {
  const isSandbox = options.sandbox === true;
  const data = buildAnalyticsReportData(options);
  const reportsDir =
    options.reportsDir ||
    (isSandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'reports')
      : path.join(ROOT_DIR, 'reports'));
  const analyticsDir =
    options.analyticsDir ||
    (isSandbox
      ? path.join(ROOT_DIR, 'data', 'sandbox', 'analytics')
      : path.join(ROOT_DIR, 'data', 'analytics'));

  fs.mkdirSync(reportsDir, { recursive: true });
  const mdPath = path.join(reportsDir, `${data.report_week}.md`);
  const htmlPath = path.join(reportsDir, 'dashboard.html');
  const insightsPath = path.join(analyticsDir, 'insights.json');

  const markdown = renderMarkdownReport(data);
  const html = renderDashboardHtml(data);

  fs.writeFileSync(mdPath, markdown, 'utf8');
  fs.writeFileSync(htmlPath, html, 'utf8');

  if (data.proposed_insights.length > 0) {
    upsertProposedInsights(insightsPath, data.proposed_insights);
  }

  return {
    data,
    mdPath,
    htmlPath,
    insightsPath,
    markdown,
    html,
  };
}

// =========================================================================
// CLI 入口
// =========================================================================

function parseAnalyticsArgs(argv) {
  const cmd = argv[0] || 'help';
  const args = {
    cmd,
    filePath: null,
    sandbox: false,
    confirm: false,
    withCodex: false,
    ids: null,
    asOf: null,
    analyticsDir: null,
    reportsDir: null,
    ideasPath: null,
  };

  let idx = 1;
  if (cmd === 'import') {
    args.filePath = argv[1] ? path.resolve(argv[1]) : null;
    idx = 2;
  }

  for (let i = idx; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--sandbox') {
      args.sandbox = true;
    } else if (token === '--confirm') {
      args.confirm = true;
    } else if (token === '--with-codex') {
      args.withCodex = true;
    } else if (token === '--ids') {
      args.ids = String(argv[i + 1] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (token === '--as-of') {
      args.asOf = argv[i + 1];
      i += 1;
    } else if (token === '--analytics-dir') {
      args.analyticsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--reports-dir') {
      args.reportsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--ideas') {
      args.ideasPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--help' || token === '-h') {
      args.cmd = 'help';
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }
  return args;
}

async function main() {
  let args;
  try {
    args = parseAnalyticsArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[参数错误] ${err.message}`);
    process.exit(1);
  }

  if (args.cmd === 'help') {
    console.log(
      [
        'X-Auto-Echo 离线分析 CLI (M0.2)',
        '',
        '用法：',
        '  node src/analytics.js import <csv|json> --sandbox',
        '  node src/analytics.js import <csv|json> [--confirm]',
        '  node src/analytics.js report [--sandbox] [--as-of 2026-12-25T12:00:00+08:00] [--with-codex]',
        '  node src/analytics.js sync-x [--ids id1,id2]    # 按 X API 权限自动采样正式推文指标',
      ].join('\n')
    );
    return;
  }

  try {
    if (args.cmd === 'import') {
      if (!args.filePath || !fs.existsSync(args.filePath)) {
        throw new Error(`找不到导入文件：${args.filePath || '(未指定)'}`);
      }
      const res = importMetricsFile(args.filePath, {
        sandbox: args.sandbox,
        confirm: args.confirm,
        analyticsDir: args.analyticsDir,
        ideasPath: args.ideasPath,
      });

      console.log(
        [
          `[Analytics] 导入${res.applied ? '完成' : '预检（正式写入请加 --confirm）'}（${res.sandbox ? 'SANDBOX' : 'FORMAL'}）`,
          `  总行数: ${res.totalRows} | 新增快照: ${res.importedSnapshots} | 新增帖子: ${res.importedPosts} | 重复跳过: ${res.duplicateSkipped}`,
          `  行级错误: ${res.rowErrors.length} | 同键冲突: ${res.conflicts.length}`,
          !res.sandbox ? `  待登记/已登记正式历史: ${res.formalIdeaUpdates.length}（本次写入 ${res.recordedIdeaCount}）` : '',
        ]
          .filter(Boolean)
          .join('\n')
      );
      if (res.rowErrors.length > 0) {
        for (const e of res.rowErrors) {
          console.log(`  [行错误 #${e.rowNumber}] ${e.errors.join('；')}`);
        }
      }
      if (res.conflicts.length > 0) {
        for (const c of res.conflicts) {
          console.log(`  [快照冲突 #${c.rowNumber}] ${c.tweet_id} @ ${c.captured_at}: ${JSON.stringify(c.diffs)}`);
        }
      }
      return;
    }

    if (args.cmd === 'report') {
      const reportOpts = {
        sandbox: args.sandbox,
        asOf: args.asOf,
        analyticsDir: args.analyticsDir,
        reportsDir: args.reportsDir,
        ideasPath: args.ideasPath,
      };
      const res = args.withCodex
        ? await generateReportsWithCodex(reportOpts)
        : generateReports(reportOpts);
      const codexCount =
        res.codexAnalysis && res.codexAnalysis.accepted_insights
          ? res.codexAnalysis.accepted_insights.length
          : 0;
      console.log(
        [
          `[Analytics] 周报与离线看板生成成功（${res.data.sandbox ? 'SANDBOX 隔离输出' : 'FORMAL 正式输出'}）`,
          `  周次: ${res.data.report_week} | 截至: ${res.data.as_of_beijing}`,
          `  周报 Markdown: ${res.mdPath}`,
          `  离线看板 HTML: ${res.htmlPath}`,
          `  新增统计经验候选: ${res.data.proposed_insights.length}（状态均为 proposed，需人工批准）`,
          args.withCodex
            ? `  Codex 深度复盘: ${res.codexAnalysis.ok ? `成功（新增待审经验 ${codexCount} 条）` : `熔断/未执行（${res.codexAnalysis.code}）`}`
            : '',
        ]
          .filter(Boolean)
          .join('\n')
      );
      return;
    }

    if (args.cmd === 'sync-x') {
      const { loadDotEnv } = require('./store');
      loadDotEnv(path.join(ROOT_DIR, '.env'));
      const res = await syncMetricsFromX({
        analyticsDir: args.analyticsDir,
        tweetIds: args.ids,
      });
      console.log(
        `[Analytics] X 指标采样完成：拉取 ${res.fetchedCount || 0} 条，新增快照 ${res.synced} 条（权限口径=${res.metricScope}）`
      );
      return;
    }

    throw new Error(`未知子命令：${args.cmd}`);
  } catch (err) {
    console.error(`[Analytics] 执行失败：${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  ANALYTICS_VERSION,
  parseCsvRfc4180,
  detectJsonPrecisionLoss,
  parseInputFile,
  validateAndNormalizeRow,
  importMetricsFile,
  getBeijingIsoWeek,
  wilsonInterval,
  median,
  quantile,
  buildAnalyticsReportData,
  renderMarkdownReport,
  renderDashboardHtml,
  analyzeReportWithCodex,
  syncMetricsFromX,
  generateReports,
  generateReportsWithCodex,
  escapeHtml,
  safeJsonForScript,
};
