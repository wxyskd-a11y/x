'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  dry_run: true,
  max_weighted_chars: 280,
  default_cooldown_hours: 48,
  default_max_recycles: 5,
  allow_urls: false,
  similarity_threshold: 0.72,
  active_cron: '0 9,12,15,18,21 * * *',
  timezone: 'Asia/Shanghai',
};

function stripBom(content) {
  if (typeof content !== 'string') {
    return '';
  }
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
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
    return { ...DEFAULT_SETTINGS };
  }
  const parsed = readJson(settingsPath);
  return {
    ...DEFAULT_SETTINGS,
    ...parsed,
  };
}

function loadIdeas(ideasPath) {
  const parsed = readJson(ideasPath);
  if (!Array.isArray(parsed)) {
    throw new Error(`观点库格式无效：${ideasPath} 必须是 JSON 数组`);
  }
  return parsed;
}

function saveIdeasAtomic(ideasPath, ideas) {
  if (!Array.isArray(ideas)) {
    throw new Error('saveIdeasAtomic 仅接受数组数据');
  }
  const dir = path.dirname(ideasPath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${ideasPath}.tmp`;
  const payload = `${JSON.stringify(ideas, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, ideasPath);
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

function recordPublished(ideas, ideaId, entry, settings = DEFAULT_SETTINGS) {
  let found = false;
  const updated = ideas.map((item) => {
    if (item.id !== ideaId) {
      return item;
    }
    found = true;
    const prevCount = Number.isFinite(item.post_count) ? item.post_count : 0;
    const nextCount = prevCount + 1;
    const maxRecycles = Number.isFinite(item.max_recycles)
      ? item.max_recycles
      : settings.default_max_recycles ?? DEFAULT_SETTINGS.default_max_recycles;

    const history = Array.isArray(item.history) ? [...item.history, entry] : [entry];
    const nextStatus = nextCount >= maxRecycles ? 'archived' : 'posted';

    return {
      ...item,
      status: nextStatus,
      post_count: nextCount,
      last_posted_at: entry.posted_at,
      history,
    };
  });

  if (!found) {
    throw new Error(`未找到观点条目：${ideaId}`);
  }
  return updated;
}

function appendErrorLog(errorLogPath, message, context = {}) {
  const dir = path.dirname(errorLogPath);
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const contextText =
    context && Object.keys(context).length > 0 ? ` | ${JSON.stringify(context)}` : '';
  const line = `[${timestamp}] ${message}${contextText}\n`;
  fs.appendFileSync(errorLogPath, line, 'utf8');
}

module.exports = {
  DEFAULT_SETTINGS,
  stripBom,
  readJson,
  loadDotEnv,
  loadSettings,
  loadIdeas,
  saveIdeasAtomic,
  recordPublished,
  appendErrorLog,
};
