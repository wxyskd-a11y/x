'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, saveJsonAtomic } = require('./store');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_TOKEN_PATH = path.join(ROOT_DIR, 'data', 'x_tokens.json');
const DEFAULT_CIRCUIT_PATH = path.join(ROOT_DIR, 'logs', 'x_api_circuit.json');
const DEFAULT_USAGE_PATH = path.join(ROOT_DIR, 'logs', 'x_api_usage.json');
const X_API_BASE = 'https://api.twitter.com/2';

class XApiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'XApiError';
    this.code = code;
    this.details = details;
  }
}

function loadXTokens(tokenPath = DEFAULT_TOKEN_PATH) {
  let fileTokens = {};
  if (tokenPath && fs.existsSync(tokenPath)) {
    try {
      fileTokens = readJson(tokenPath) || {};
    } catch (_) {
      fileTokens = {};
    }
  }
  return {
    client_id: (fileTokens.client_id || process.env.X_CLIENT_ID || '').trim(),
    client_secret: (fileTokens.client_secret || process.env.X_CLIENT_SECRET || '').trim(),
    access_token: (fileTokens.access_token || process.env.X_ACCESS_TOKEN || '').trim(),
    refresh_token: (fileTokens.refresh_token || process.env.X_REFRESH_TOKEN || '').trim(),
    expires_at: fileTokens.expires_at || null,
  };
}

function saveXTokens(tokenPath, tokens) {
  saveJsonAtomic(tokenPath, {
    access_token: tokens.access_token || '',
    refresh_token: tokens.refresh_token || '',
    expires_at: tokens.expires_at || null,
    updated_at: new Date().toISOString(),
  });
}

function isXCircuitOpen(circuitPath = DEFAULT_CIRCUIT_PATH, now = new Date()) {
  if (!circuitPath || !fs.existsSync(circuitPath)) {
    return { open: false, state: null };
  }
  try {
    const state = readJson(circuitPath);
    if (!state || !state.cooldown_until) {
      return { open: false, state: null };
    }
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const untilMs = new Date(state.cooldown_until).getTime();
    if (Number.isFinite(untilMs) && nowMs < untilMs) {
      return {
        open: true,
        state,
        remainingMinutes: Math.ceil((untilMs - nowMs) / 60000),
      };
    }
    return { open: false, state };
  } catch (_) {
    return { open: false, state: null };
  }
}

function tripXCircuit(circuitPath, statusCode, reason, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  let cooldownUntil;
  if (options.resetEpochSeconds && Number.isFinite(Number(options.resetEpochSeconds))) {
    cooldownUntil = new Date(Number(options.resetEpochSeconds) * 1000 + 60 * 1000);
  } else {
    const defaultMins = statusCode === 403 ? 24 * 60 : 180;
    cooldownUntil = new Date(now.getTime() + defaultMins * 60 * 1000);
  }

  const state = {
    tripped: true,
    status_code: statusCode,
    tripped_at: now.toISOString(),
    cooldown_until: cooldownUntil.toISOString(),
    reason: String(reason || `HTTP ${statusCode}`).slice(0, 300),
  };
  saveJsonAtomic(circuitPath, state);
  return state;
}

function resetXCircuit(circuitPath = DEFAULT_CIRCUIT_PATH) {
  if (circuitPath && fs.existsSync(circuitPath)) {
    fs.unlinkSync(circuitPath);
    return true;
  }
  return false;
}

function getBeijingDateKey(date) {
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  return { dayKey: `${y}-${m}-${d}`, monthKey: `${y}-${m}` };
}

function loadUsageLedger(usagePath = DEFAULT_USAGE_PATH) {
  if (!usagePath || !fs.existsSync(usagePath)) {
    return { events: [] };
  }
  try {
    const parsed = readJson(usagePath);
    return parsed && Array.isArray(parsed.events) ? parsed : { events: [] };
  } catch (_) {
    return { events: [] };
  }
}

function checkBudgetAndLimits(usagePath, settings = {}, now = new Date()) {
  const ledger = loadUsageLedger(usagePath);
  const { dayKey, monthKey } = getBeijingDateKey(now);
  const dailyBudget = Number.isFinite(settings.daily_api_budget_usd)
    ? settings.daily_api_budget_usd
    : 0.15;
  const monthlyBudget = Number.isFinite(settings.monthly_api_budget_usd)
    ? settings.monthly_api_budget_usd
    : 3;
  const dailyPostLimit = Number.isFinite(settings.daily_post_limit)
    ? settings.daily_post_limit
    : 5;
  const minIntervalMinutes = Number.isFinite(settings.min_interval_minutes)
    ? settings.min_interval_minutes
    : 150;
  const estCost = Number.isFinite(settings.estimated_cost_per_post_usd)
    ? settings.estimated_cost_per_post_usd
    : 0.015;

  let daySpend = 0;
  let monthSpend = 0;
  let dayPosts = 0;
  let latestPostMs = -Infinity;

  for (const ev of ledger.events) {
    if (!ev || !ev.timestamp) continue;
    const evDate = new Date(ev.timestamp);
    if (!Number.isFinite(evDate.getTime())) continue;
    const keys = getBeijingDateKey(evDate);
    const cost = Number.isFinite(ev.cost_usd) ? ev.cost_usd : 0;
    if (keys.monthKey === monthKey) {
      monthSpend += cost;
    }
    if (keys.dayKey === dayKey) {
      daySpend += cost;
      if (ev.action === 'post_tweet') {
        dayPosts += 1;
      }
    }
    if (ev.action === 'post_tweet' && evDate.getTime() > latestPostMs) {
      latestPostMs = evDate.getTime();
    }
  }

  const nowMs = now.getTime();
  const minutesSinceLast =
    latestPostMs > 0 ? Math.floor((nowMs - latestPostMs) / 60000) : Infinity;

  if (dayPosts >= dailyPostLimit) {
    return {
      ok: false,
      code: 'X_DAILY_POST_LIMIT',
      message: `今日真实发帖已达上限（${dayPosts}/${dailyPostLimit}）`,
      stats: { dayPosts, daySpend, monthSpend, minutesSinceLast },
    };
  }
  if (minutesSinceLast < minIntervalMinutes) {
    return {
      ok: false,
      code: 'X_MIN_INTERVAL_NOT_MET',
      message: `距上次发帖仅 ${minutesSinceLast} 分钟，未满最小间隔 ${minIntervalMinutes} 分钟`,
      stats: { dayPosts, daySpend, monthSpend, minutesSinceLast },
    };
  }
  if (daySpend + estCost > dailyBudget + 1e-9) {
    return {
      ok: false,
      code: 'X_DAILY_BUDGET_EXCEEDED',
      message: `超出每日 API 预算上限（已估 $${daySpend.toFixed(3)} + 本次 $${estCost.toFixed(3)} > $${dailyBudget.toFixed(3)}）`,
      stats: { dayPosts, daySpend, monthSpend, minutesSinceLast },
    };
  }
  if (monthSpend + estCost > monthlyBudget + 1e-9) {
    return {
      ok: false,
      code: 'X_MONTHLY_BUDGET_EXCEEDED',
      message: `超出每月 API 预算上限（已估 $${monthSpend.toFixed(3)} + 本次 $${estCost.toFixed(3)} > $${monthlyBudget.toFixed(3)}）`,
      stats: { dayPosts, daySpend, monthSpend, minutesSinceLast },
    };
  }

  return {
    ok: true,
    estimatedCostUsd: estCost,
    stats: { dayPosts, daySpend, monthSpend, minutesSinceLast },
  };
}

function recordUsageEvent(usagePath, event) {
  const ledger = loadUsageLedger(usagePath);
  ledger.events.push({
    timestamp: new Date().toISOString(),
    ...event,
  });
  saveJsonAtomic(usagePath, ledger);
}

async function refreshOAuthToken(options = {}) {
  const tokenPath = options.tokenPath || DEFAULT_TOKEN_PATH;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const apiBase = options.apiBase || X_API_BASE;
  const tokens = loadXTokens(tokenPath);

  if (!tokens.refresh_token || !tokens.client_id) {
    throw new XApiError(
      'X_OAUTH_REFRESH_MISSING_CONFIG',
      '缺少 X_CLIENT_ID 或 X_REFRESH_TOKEN，无法自动刷新 OAuth 2.0 令牌'
    );
  }

  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (tokens.client_secret) {
    const basic = Buffer.from(`${tokens.client_id}:${tokens.client_secret}`).toString('base64');
    headers.Authorization = `Basic ${basic}`;
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
    client_id: tokens.client_id,
  });

  const resp = await fetchFn(`${apiBase}/oauth2/token`, {
    method: 'POST',
    headers,
    body: body.toString(),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new XApiError(
      'X_OAUTH_REFRESH_FAILED',
      `OAuth 2.0 Token 刷新失败（HTTP ${resp.status}）：${errText.slice(0, 200)}`,
      { status: resp.status }
    );
  }

  const data = await resp.json();
  if (!data || !data.access_token) {
    throw new XApiError('X_OAUTH_REFRESH_INVALID', 'OAuth 2.0 刷新响应缺少 access_token');
  }

  const expiresAt = Number.isFinite(data.expires_in)
    ? new Date(Date.now() + data.expires_in * 1000).toISOString()
    : null;

  const nextTokens = {
    ...tokens,
    access_token: data.access_token,
    refresh_token: data.refresh_token || tokens.refresh_token,
    expires_at: expiresAt,
  };
  saveXTokens(tokenPath, nextTokens);
  return nextTokens;
}

async function authorizedXFetch(url, init, options = {}) {
  const tokenPath = options.tokenPath || DEFAULT_TOKEN_PATH;
  const circuitPath = options.circuitPath || DEFAULT_CIRCUIT_PATH;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const now = options.now instanceof Date ? options.now : new Date();

  const circuit = isXCircuitOpen(circuitPath, now);
  if (circuit.open) {
    throw new XApiError(
      'X_API_CIRCUIT_OPEN',
      `X API 熔断生效中（剩余约 ${circuit.remainingMinutes} 分钟，冷却至 ${circuit.state.cooldown_until}）`,
      circuit.state
    );
  }

  let tokens = loadXTokens(tokenPath);
  if (!tokens.access_token) {
    throw new XApiError(
      'X_NOT_CONFIGURED',
      '缺少 X_ACCESS_TOKEN，请先在 .env 中完成 X API v2 OAuth 2.0 独立授权配置'
    );
  }

  const doRequest = async (accessToken) => {
    try {
      return await fetchFn(url, {
        ...init,
        headers: {
          ...(init.headers || {}),
          Authorization: `Bearer ${accessToken}`,
        },
      });
    } catch (netErr) {
      throw new XApiError(
        'X_API_UNCERTAIN_OUTCOME',
        `X API 请求网络异常或超时，结果不明，已暂停并请先对账防止重复发帖：${netErr.message}`
      );
    }
  };

  let resp = await doRequest(tokens.access_token);

  // 401 时若具备 refresh_token，尝试刷新一次 OAuth 2.0 令牌后重放
  if (resp.status === 401 && tokens.refresh_token && tokens.client_id) {
    tokens = await refreshOAuthToken({
      tokenPath,
      fetchFn,
      apiBase: options.apiBase,
    });
    resp = await doRequest(tokens.access_token);
  }

  if (resp.status === 403 || resp.status === 429) {
    const errBody = await resp.text().catch(() => '');
    const resetHeader =
      resp.headers && typeof resp.headers.get === 'function'
        ? resp.headers.get('x-rate-limit-reset')
        : null;
    const tripped = tripXCircuit(circuitPath, resp.status, errBody || `HTTP ${resp.status}`, {
      now,
      resetEpochSeconds: resetHeader,
    });
    throw new XApiError(
      resp.status === 429 ? 'X_API_RATE_LIMITED' : 'X_API_FORBIDDEN',
      `X API 返回 HTTP ${resp.status}，已立即触发熔断（冷却至 ${tripped.cooldown_until}）`,
      { status: resp.status, circuit: tripped }
    );
  }

  return resp;
}

async function postTweet(text, options = {}) {
  const settings = options.settings || {};
  const usagePath = options.usagePath || DEFAULT_USAGE_PATH;
  const now = options.now instanceof Date ? options.now : new Date();
  const apiBase = options.apiBase || X_API_BASE;

  const budgetCheck = checkBudgetAndLimits(usagePath, settings, now);
  if (!budgetCheck.ok) {
    throw new XApiError(budgetCheck.code, budgetCheck.message, budgetCheck.stats);
  }

  const resp = await authorizedXFetch(
    `${apiBase}/tweets`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    },
    options
  );

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new XApiError(
      'X_API_POST_FAILED',
      `X API 发帖失败（HTTP ${resp.status}）：${errBody.slice(0, 240)}`,
      { status: resp.status }
    );
  }

  const payload = await resp.json();
  const tweetId = payload && payload.data && payload.data.id ? String(payload.data.id) : null;
  if (!tweetId) {
    throw new XApiError(
      'X_API_UNCERTAIN_OUTCOME',
      'X API 返回成功但缺少 data.id，请先人工核对主页再对账'
    );
  }

  recordUsageEvent(usagePath, {
    timestamp: now.toISOString(),
    action: 'post_tweet',
    tweet_id: tweetId,
    cost_usd: budgetCheck.estimatedCostUsd,
  });

  return {
    ok: true,
    tweetId,
    text: (payload.data && payload.data.text) || text,
    postedAt: now.toISOString(),
    estimatedCostUsd: budgetCheck.estimatedCostUsd,
  };
}

async function fetchTweetMetrics(tweetIds, options = {}) {
  const ids = Array.isArray(tweetIds)
    ? tweetIds.map((id) => String(id).trim()).filter((id) => /^\d{5,}$/.test(id))
    : [];
  if (ids.length === 0) {
    return { ok: true, snapshots: [], metricScope: 'none' };
  }

  const apiBase = options.apiBase || X_API_BASE;
  const now = options.now instanceof Date ? options.now : new Date();
  const capturedAt = now.toISOString();

  // 先尝试含 non_public_metrics（曝光/主页访问），若权限不足降级为 public_metrics
  let metricScope = 'full';
  let resp;
  try {
    const urlFull = `${apiBase}/tweets?ids=${encodeURIComponent(ids.join(','))}&tweet.fields=created_at,public_metrics,non_public_metrics`;
    resp = await authorizedXFetch(urlFull, { method: 'GET' }, options);
    if (!resp.ok && (resp.status === 400 || resp.status === 401)) {
      metricScope = 'public_only';
      const urlPub = `${apiBase}/tweets?ids=${encodeURIComponent(ids.join(','))}&tweet.fields=created_at,public_metrics`;
      resp = await authorizedXFetch(urlPub, { method: 'GET' }, options);
    }
  } catch (err) {
    throw err;
  }

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new XApiError(
      'X_API_METRICS_FAILED',
      `拉取 X 推文指标失败（HTTP ${resp.status}）：${errBody.slice(0, 200)}`,
      { status: resp.status }
    );
  }

  const payload = await resp.json();
  const list = Array.isArray(payload && payload.data) ? payload.data : [];
  const snapshots = list.map((item) => {
    const pub = item.public_metrics || {};
    const nonPub = item.non_public_metrics || {};
    const impressions =
      Number.isFinite(nonPub.impression_count)
        ? nonPub.impression_count
        : Number.isFinite(pub.impression_count)
          ? pub.impression_count
          : null;

    return {
      tweet_id: String(item.id),
      posted_at: item.created_at || null,
      captured_at: capturedAt,
      text: item.text || '',
      metrics: {
        impressions,
        likes: Number.isFinite(pub.like_count) ? pub.like_count : null,
        replies: Number.isFinite(pub.reply_count) ? pub.reply_count : null,
        reposts: Number.isFinite(pub.retweet_count) ? pub.retweet_count : null,
        quotes: Number.isFinite(pub.quote_count) ? pub.quote_count : null,
        bookmarks: Number.isFinite(pub.bookmark_count) ? pub.bookmark_count : null,
        profile_visits: Number.isFinite(nonPub.user_profile_clicks)
          ? nonPub.user_profile_clicks
          : null,
        follows: null,
      },
    };
  });

  return { ok: true, snapshots, metricScope };
}

async function verifyXCredentials(options = {}) {
  const apiBase = options.apiBase || X_API_BASE;
  const resp = await authorizedXFetch(`${apiBase}/users/me`, { method: 'GET' }, options);
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new XApiError('X_AUTH_CHECK_FAILED', `账号鉴权失败（HTTP ${resp.status}）：${body.slice(0, 160)}`);
  }
  const data = await resp.json();
  return {
    ok: true,
    user: data && data.data ? data.data : null,
  };
}

module.exports = {
  XApiError,
  DEFAULT_TOKEN_PATH,
  DEFAULT_CIRCUIT_PATH,
  DEFAULT_USAGE_PATH,
  loadXTokens,
  saveXTokens,
  isXCircuitOpen,
  tripXCircuit,
  resetXCircuit,
  loadUsageLedger,
  checkBudgetAndLimits,
  recordUsageEvent,
  refreshOAuthToken,
  postTweet,
  fetchTweetMetrics,
  verifyXCredentials,
};
