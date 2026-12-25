'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_SETTINGS = {
  dry_run: true,
  auto_publish: false,
  require_manual_approval: true,
  emergency_stop: false,
  estimated_cost_per_post_usd: 0.015,
  allow_urls: false,
  max_weighted_chars: 280,
  similarity_threshold: 0.72,
  default_cooldown_hours: 168,
  min_cooldown_hours: 48,
  default_max_recycles: 3,
  active_cron: '0 9,12,15,18,21 * * *',
  timezone: 'Asia/Shanghai',
  daily_post_limit: 5,
  min_interval_minutes: 150,
  jitter_minutes: 0,
  max_llm_calls_per_run: 2,
  daily_api_budget_usd: 0.15,
  monthly_api_budget_usd: 3,
  llm: {
    provider: 'codex',
    allow_fallback_to_paid_api: false,
    codex: {
      bin: 'codex',
      auth_mode: 'chatgpt',
      model: '',
      sandbox: 'read-only',
      timeout_ms: 90000,
      max_concurrency: 1,
      quota_cooldown_minutes: 180,
    },
  },
  analytics: {
    primary_window_hours: 48,
    tolerance_hours: 2,
    baseline_posts: 30,
    min_baseline_posts: 10,
    breakout_multiple: 3,
    min_group_posts: 5,
    lookback_days: 28,
  },
};

function stripBom(content) {
  if (typeof content !== 'string') {
    return '';
  }
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const clean = stripBom(raw);
  return JSON.parse(clean);
}

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) {
    return {};
  }
  const raw = stripBom(fs.readFileSync(envPath, 'utf8'));
  const loaded = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded[key] = value;
    }
  }
  return loaded;
}

function loadSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) {
    return {
      ...DEFAULT_SETTINGS,
      llm: {
        ...DEFAULT_SETTINGS.llm,
        codex: { ...DEFAULT_SETTINGS.llm.codex },
      },
      analytics: { ...DEFAULT_SETTINGS.analytics },
    };
  }
  const parsed = readJson(settingsPath);
  const parsedLlm = parsed && typeof parsed.llm === 'object' ? parsed.llm : {};
  const parsedCodex =
    parsedLlm && typeof parsedLlm.codex === 'object' ? parsedLlm.codex : {};

  return {
    ...DEFAULT_SETTINGS,
    ...parsed,
    llm: {
      ...DEFAULT_SETTINGS.llm,
      ...parsedLlm,
      codex: {
        ...DEFAULT_SETTINGS.llm.codex,
        ...parsedCodex,
      },
    },
    analytics: {
      ...DEFAULT_SETTINGS.analytics,
      ...(parsed && typeof parsed.analytics === 'object' ? parsed.analytics : {}),
    },
  };
}

function loadIdeas(ideasPath) {
  const parsed = readJson(ideasPath);
  if (!Array.isArray(parsed)) {
    throw new Error(`观点库格式无效：${ideasPath} 必须是 JSON 数组`);
  }
  return parsed;
}

function saveJsonAtomic(filePath, data, options = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${filePath}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const writeFn = options.writeFn || ((p, c) => fs.writeFileSync(p, c, 'utf8'));
  const renameFn = options.renameFn || ((src, dst) => fs.renameSync(src, dst));

  try {
    writeFn(tmpPath, payload);
    renameFn(tmpPath, filePath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (_) {
        // Ignore cleanup failure
      }
    }
    throw err;
  }
}

function saveIdeasAtomic(ideasPath, ideas, options = {}) {
  if (!Array.isArray(ideas)) {
    throw new Error('saveIdeasAtomic 仅接受数组数据');
  }
  saveJsonAtomic(ideasPath, ideas, options);
}

function backupFile(filePath, backupDir = null) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const targetDir = backupDir || path.dirname(filePath);
  fs.mkdirSync(targetDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = path.basename(filePath);
  const backupPath = path.join(targetDir, `${base}.bak.${stamp}`);
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireFileLock(lockPath, options = {}) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });

  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 60 * 1000;
  const taskKey = options.taskKey || 'default';
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const payload = JSON.stringify(
        {
          pid: process.pid,
          token,
          taskKey,
          createdAt: new Date().toISOString(),
        },
        null,
        2
      );
      fs.writeFileSync(fd, payload, 'utf8');
      fs.closeSync(fd);
      return {
        lockPath,
        token,
        release() {
          try {
            if (!fs.existsSync(lockPath)) {
              return;
            }
            const current = readJson(lockPath);
            if (current && current.token === token) {
              fs.unlinkSync(lockPath);
            }
          } catch (_) {
            // Ignore release errors if already cleaned up
          }
        },
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      let existing = null;
      try {
        existing = readJson(lockPath);
      } catch (_) {
        existing = null;
      }

      let isStale = false;
      if (existing && Number.isInteger(existing.pid)) {
        const alive = isProcessAlive(existing.pid);
        const ageMs = existing.createdAt
          ? Date.now() - new Date(existing.createdAt).getTime()
          : Infinity;
        if (!alive) {
          isStale = true;
        } else if (options.allowAgeExpiry === true && ageMs > staleMs) {
          isStale = true;
        }
      } else {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > staleMs) {
            isStale = true;
          }
        } catch (_) {
          isStale = true;
        }
      }

      if (isStale && attempt === 0) {
        try {
          fs.unlinkSync(lockPath);
          continue;
        } catch (_) {
          // Race with another cleaner; fall through to ELOCKED
        }
      }

      const lockErr = new Error(
        `资源锁被占用（${lockPath}，持有 PID=${existing && existing.pid ? existing.pid : 'unknown'}），跳过并发重复执行`
      );
      lockErr.code = 'ELOCKED';
      lockErr.holder = existing;
      throw lockErr;
    }
  }

  const fallbackErr = new Error(`无法获取互斥锁：${lockPath}`);
  fallbackErr.code = 'ELOCKED';
  throw fallbackErr;
}

async function withFileLock(lockPath, fn, options = {}) {
  const handle = acquireFileLock(lockPath, options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}

function beginJournal(journalDir, operation) {
  fs.mkdirSync(journalDir, { recursive: true });
  const id =
    operation.id ||
    `op_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const journalPath = path.join(journalDir, `${id}.journal`);
  const record = {
    id,
    status: 'pending',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...operation,
  };
  saveJsonAtomic(journalPath, record);
  return { journalPath, record };
}

function updateJournal(journalPath, patch) {
  const existing = readJson(journalPath);
  const next = {
    ...existing,
    ...patch,
    updated_at: new Date().toISOString(),
  };
  saveJsonAtomic(journalPath, next);
  return next;
}

function completeJournal(journalPath) {
  if (fs.existsSync(journalPath)) {
    fs.unlinkSync(journalPath);
  }
}

function listPendingJournals(journalDir) {
  if (!fs.existsSync(journalDir)) {
    return [];
  }
  return fs
    .readdirSync(journalDir)
    .filter((name) => name.endsWith('.journal'))
    .map((name) => {
      const fullPath = path.join(journalDir, name);
      return { journalPath: fullPath, record: readJson(fullPath) };
    });
}

async function recoverPendingJournals(journalDir, reconcileFn) {
  const pending = listPendingJournals(journalDir);
  const recovered = [];
  for (const item of pending) {
    const outcome = await reconcileFn(item.record, item.journalPath);
    completeJournal(item.journalPath);
    recovered.push({ id: item.record.id, outcome });
  }
  return recovered;
}

function ensureSandbox(formalIdeasPath, sandboxDir) {
  fs.mkdirSync(sandboxDir, { recursive: true });
  const sandboxIdeasPath = path.join(sandboxDir, 'ideas.json');
  const sandboxDraftsDir = path.join(sandboxDir, 'drafts');
  const sandboxAnalyticsDir = path.join(sandboxDir, 'analytics');
  const sandboxReportsDir = path.join(sandboxDir, 'reports');
  const sandboxLockPath = path.join(sandboxDir, 'run.lock');
  const sandboxClockPath = path.join(sandboxDir, 'clock.json');

  fs.mkdirSync(sandboxDraftsDir, { recursive: true });
  fs.mkdirSync(sandboxAnalyticsDir, { recursive: true });
  fs.mkdirSync(sandboxReportsDir, { recursive: true });

  let initializedFromFormal = false;
  if (!fs.existsSync(sandboxIdeasPath)) {
    if (fs.existsSync(formalIdeasPath)) {
      const formalIdeas = loadIdeas(formalIdeasPath);
      saveIdeasAtomic(sandboxIdeasPath, formalIdeas);
    } else {
      saveIdeasAtomic(sandboxIdeasPath, []);
    }
    initializedFromFormal = true;
  }

  return {
    sandboxDir,
    sandboxIdeasPath,
    sandboxDraftsDir,
    sandboxAnalyticsDir,
    sandboxReportsDir,
    sandboxLockPath,
    sandboxClockPath,
    initializedFromFormal,
  };
}

function generateNextIdeaId(ideas) {
  let maxNum = 0;
  for (const item of ideas) {
    if (item && typeof item.id === 'string') {
      const match = item.id.match(/^idea_(\d+)$/);
      if (match) {
        const n = Number(match[1]);
        if (Number.isFinite(n) && n > maxNum) {
          maxNum = n;
        }
      }
    }
  }
  return `idea_${String(maxNum + 1).padStart(3, '0')}`;
}

function addIdeaToStore(ideasPath, params, settings = DEFAULT_SETTINGS, options = {}) {
  const ideaText = typeof params.idea === 'string' ? params.idea.trim() : '';
  if (!ideaText) {
    throw new Error('观点内容不能为空');
  }

  const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
  const nextId = params.id ? String(params.id).trim() : generateNextIdeaId(ideas);
  if (!nextId) {
    throw new Error('观点 ID 不能为空');
  }
  if (ideas.some((item) => item && item.id === nextId)) {
    throw new Error(`重复的观点 ID：${nextId}`);
  }

  const maxPriority = ideas.reduce(
    (max, item) => (Number.isFinite(item && item.priority) ? Math.max(max, item.priority) : max),
    0
  );

  const newIdea = {
    id: nextId,
    status: params.draft ? 'draft' : 'pending',
    priority: Number.isFinite(params.priority) ? params.priority : maxPriority + 1,
    starred: Boolean(params.starred),
    category: params.category || '踩坑避雷',
    style: params.style || '吐槽',
    idea: ideaText,
    facts: Array.isArray(params.facts) ? params.facts : [],
    sources: Array.isArray(params.sources) ? params.sources : [],
    new_evidence: Array.isArray(params.new_evidence) ? params.new_evidence : [],
    media: Array.isArray(params.media) ? params.media : [],
    allow_recycle: params.allow_recycle !== false,
    max_recycles: Number.isFinite(params.max_recycles)
      ? params.max_recycles
      : settings.default_max_recycles ?? DEFAULT_SETTINGS.default_max_recycles,
    cooldown_hours: Number.isFinite(params.cooldown_hours)
      ? params.cooldown_hours
      : settings.default_cooldown_hours ?? DEFAULT_SETTINGS.default_cooldown_hours,
    post_count: 0,
    last_posted_at: null,
    history: [],
  };

  const backupPath = options.skipBackup ? null : backupFile(ideasPath, options.backupDir);
  const updated = [...ideas, newIdea];
  saveIdeasAtomic(ideasPath, updated);

  return { idea: newIdea, backupPath, totalCount: updated.length };
}

function recordPublished(ideas, ideaId, entry, settings = DEFAULT_SETTINGS) {
  let found = false;
  const updated = ideas.map((item) => {
    if (item.id !== ideaId) {
      return item;
    }
    found = true;
    const existingHistory = Array.isArray(item.history) ? item.history : [];

    // 按 tweet_id 幂等去重
    if (
      entry &&
      entry.tweet_id &&
      existingHistory.some((h) => h && String(h.tweet_id) === String(entry.tweet_id))
    ) {
      return item;
    }

    const prevCount = Number.isFinite(item.post_count) ? item.post_count : existingHistory.length;
    const nextCount = prevCount + 1;
    const maxRecycles = Number.isFinite(item.max_recycles)
      ? item.max_recycles
      : settings.default_max_recycles ?? DEFAULT_SETTINGS.default_max_recycles;

    const history = [...existingHistory, entry];
    // 手动归档不自动恢复
    let nextStatus = item.status === 'archived' ? 'archived' : 'posted';
    if (nextCount >= maxRecycles) {
      nextStatus = 'archived';
    }

    const prevPostedMs = item.last_posted_at ? new Date(item.last_posted_at).getTime() : -Infinity;
    const entryPostedMs = entry && entry.posted_at ? new Date(entry.posted_at).getTime() : -Infinity;
    const nextLastPostedAt =
      Number.isFinite(entryPostedMs) && entryPostedMs >= prevPostedMs
        ? entry.posted_at
        : item.last_posted_at || (entry ? entry.posted_at : null);

    return {
      ...item,
      status: nextStatus,
      post_count: nextCount,
      last_posted_at: nextLastPostedAt,
      history,
    };
  });

  if (!found) {
    throw new Error(`未找到观点条目：${ideaId}`);
  }
  return updated;
}

function classifyHistoryEntry(entry) {
  const tweetId = entry && entry.tweet_id !== undefined && entry.tweet_id !== null
    ? String(entry.tweet_id).trim()
    : '';
  if (/^(dry_run_|mock_|sim_|sandbox_)/i.test(tweetId)) {
    return 'simulated';
  }
  if (/^\d{5,}$/.test(tweetId) && entry && entry.posted_at && Number.isFinite(new Date(entry.posted_at).getTime())) {
    return 'real';
  }
  return 'unknown';
}

function analyzeLegacyHistory(ideas, settings = DEFAULT_SETTINGS) {
  const simulatedRecords = [];
  const unknownRecords = [];
  const changes = [];

  const nextIdeas = ideas.map((item) => {
    const history = Array.isArray(item.history) ? item.history : [];
    const keptHistory = [];
    let removedCount = 0;

    for (const h of history) {
      const kind = classifyHistoryEntry(h);
      if (kind === 'simulated') {
        simulatedRecords.push({ idea_id: item.id, ...h });
        removedCount += 1;
      } else {
        if (kind === 'unknown') {
          unknownRecords.push({ idea_id: item.id, ...h });
        }
        keptHistory.push(h);
      }
    }

    if (removedCount === 0) {
      return item;
    }

    const realOnlyHistory = keptHistory.filter((h) => classifyHistoryEntry(h) === 'real');
    const nextCount = keptHistory.length;
    const latestPostedAt = keptHistory.reduce((latest, h) => {
      const ts = h && h.posted_at ? new Date(h.posted_at).getTime() : NaN;
      if (!Number.isFinite(ts)) {
        return latest;
      }
      if (!latest || ts > new Date(latest).getTime()) {
        return h.posted_at;
      }
      return latest;
    }, null);

    const maxRecycles = Number.isFinite(item.max_recycles)
      ? item.max_recycles
      : settings.default_max_recycles ?? DEFAULT_SETTINGS.default_max_recycles;

    let nextStatus = item.status;
    if (nextCount === 0 && (item.status === 'posted' || item.status === 'archived')) {
      nextStatus = 'pending';
    } else if (nextCount > 0 && nextCount < maxRecycles && item.status === 'archived') {
      nextStatus = 'posted';
    }

    changes.push({
      idea_id: item.id,
      removed_simulated: removedCount,
      remaining_real: realOnlyHistory.length,
      remaining_unknown: keptHistory.length - realOnlyHistory.length,
      before: {
        status: item.status,
        post_count: item.post_count,
        last_posted_at: item.last_posted_at,
      },
      after: {
        status: nextStatus,
        post_count: nextCount,
        last_posted_at: latestPostedAt,
      },
    });

    return {
      ...item,
      status: nextStatus,
      post_count: nextCount,
      last_posted_at: latestPostedAt,
      history: keptHistory,
    };
  });

  return {
    hasChanges: changes.length > 0,
    changes,
    simulatedRecords,
    unknownRecords,
    nextIdeas,
  };
}

function migrateLegacyHistory(ideasPath, options = {}) {
  const settings = options.settings || DEFAULT_SETTINGS;
  const confirm = options.confirm === true;
  const sandboxDir = options.sandboxDir || path.join(path.dirname(ideasPath), 'sandbox');
  const ideas = loadIdeas(ideasPath);
  const plan = analyzeLegacyHistory(ideas, settings);

  if (!confirm || !plan.hasChanges) {
    return {
      applied: false,
      backupPath: null,
      sandboxArchivePath: null,
      ...plan,
    };
  }

  const backupPath = backupFile(ideasPath, options.backupDir);
  fs.mkdirSync(sandboxDir, { recursive: true });
  const sandboxArchivePath = path.join(sandboxDir, 'migrated_simulated_history.json');

  const existingMigrated = fs.existsSync(sandboxArchivePath)
    ? readJson(sandboxArchivePath)
    : [];
  const merged = Array.isArray(existingMigrated) ? [...existingMigrated] : [];
  for (const rec of plan.simulatedRecords) {
    const key = `${rec.idea_id}::${rec.tweet_id}::${rec.posted_at}`;
    const exists = merged.some(
      (m) => `${m.idea_id}::${m.tweet_id}::${m.posted_at}` === key
    );
    if (!exists) {
      merged.push(rec);
    }
  }
  saveJsonAtomic(sandboxArchivePath, merged);
  saveIdeasAtomic(ideasPath, plan.nextIdeas);

  return {
    applied: true,
    backupPath,
    sandboxArchivePath,
    ...plan,
  };
}

function appendErrorLog(errorLogPath, message, context = {}) {
  const dir = path.dirname(errorLogPath);
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const safeContext = sanitizeLogContext(context);
  const contextText =
    safeContext && Object.keys(safeContext).length > 0
      ? ` | ${JSON.stringify(safeContext)}`
      : '';
  const line = `[${timestamp}] ${message}${contextText}\n`;
  fs.appendFileSync(errorLogPath, line, 'utf8');
}

function sanitizeLogContext(context) {
  if (!context || typeof context !== 'object') {
    return {};
  }
  const redactedKeys = /key|token|secret|authorization|password|cookie/i;
  const out = {};
  for (const [k, v] of Object.entries(context)) {
    if (redactedKeys.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeLogContext(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

module.exports = {
  DEFAULT_SETTINGS,
  stripBom,
  sha256Text,
  sha256File,
  readJson,
  loadDotEnv,
  loadSettings,
  loadIdeas,
  saveJsonAtomic,
  saveIdeasAtomic,
  backupFile,
  isProcessAlive,
  acquireFileLock,
  withFileLock,
  beginJournal,
  updateJournal,
  completeJournal,
  listPendingJournals,
  recoverPendingJournals,
  ensureSandbox,
  generateNextIdeaId,
  addIdeaToStore,
  recordPublished,
  classifyHistoryEntry,
  analyzeLegacyHistory,
  migrateLegacyHistory,
  appendErrorLog,
  sanitizeLogContext,
};
