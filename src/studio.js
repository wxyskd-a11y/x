'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');
const {
  loadDotEnv,
  loadSettings,
  loadIdeas,
  saveIdeasAtomic,
  saveJsonAtomic,
  readJson,
  backupFile,
  addIdeaToStore,
} = require('./store');
const {
  listDrafts,
  loadDraft,
  selectCandidate,
  editDraft,
  approveDraft,
  rejectDraft,
  attachGeminiReview,
  promoteDraftToStyleExample,
} = require('./review');
const { getWeightedLength } = require('./guardrails');
const { publishApprovedDraft } = require('./publisher');
const { prepareFormalDraft } = require('./run');
const { buildAnalyticsReportData } = require('./analytics');
const { loadInsights, approveInsight, revokeInsight } = require('./insights');
const { reviewDraftWithGemini } = require('./gemini_reviewer');
const {
  loadViralStudies,
  analyzeViralPost,
  analyzeOwnHighTrafficPosts,
} = require('./viral_analyzer');
const { buildM3Intelligence } = require('./m3_intelligence');
const { DEFAULT_REMOTE_STATE_PATH } = require('./remote');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DEFAULT_AUTH_PATH = path.join(ROOT_DIR, 'data', 'studio_auth.json');
const DEFAULT_PID_PATH = path.join(ROOT_DIR, 'logs', 'studio.pid');
const SESSION_COOKIE_NAME = 'echo_session';
const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 天免重复登录
const LOGIN_RATE_MAX = 5;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
};

const ALLOWED_MEDIA_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov',
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
};

const MAX_BODY_BYTES = 28 * 1024 * 1024;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp) return String(cfIp).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function isLoopbackClient(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) {
    return false;
  }
  const addr = String((req.socket && req.socket.remoteAddress) || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isHttpsRequest(req) {
  return String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体超出上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`JSON 解析失败：${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return out;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function hashPasswordScrypt(password, saltHex = null) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash: derived };
}

function verifyPasswordScrypt(password, salt, expectedHashHex) {
  if (!salt || !expectedHashHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHashHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function safeStrEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function loadOrCreateAuthStore(authPath) {
  if (authPath && fs.existsSync(authPath)) {
    try {
      const parsed = readJson(authPath);
      if (parsed && typeof parsed === 'object') {
        if (!parsed.session_secret) {
          parsed.session_secret = crypto.randomBytes(32).toString('hex');
          saveJsonAtomic(authPath, parsed);
        }
        return parsed;
      }
    } catch (_) {
      // Recreate below
    }
  }
  const initial = {
    username: null,
    salt: null,
    password_hash: null,
    session_secret: crypto.randomBytes(32).toString('hex'),
    created_at: new Date().toISOString(),
  };
  if (authPath) {
    saveJsonAtomic(authPath, initial);
  }
  return initial;
}

function signSessionToken(username, secret) {
  const payload = Buffer.from(
    JSON.stringify({
      u: username,
      exp: Date.now() + SESSION_TTL_SECONDS * 1000,
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeStrEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || !parsed.u || !Number.isFinite(parsed.exp) || Date.now() > parsed.exp) {
      return null;
    }
    return parsed.u;
  } catch (_) {
    return null;
  }
}

function getLocalLanIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addrs = [];
  for (const [name, list] of Object.entries(interfaces)) {
    // 跳过常见代理 TUN/虚拟网卡（如 Meta/Mihomo/Clash/vEthernet）
    if (/^(mihomo|clash|meta|sing-box|utun|tun|wintun|vethernet|wsl|docker|vbox|vmware)/i.test(name)) {
      continue;
    }
    for (const info of list || []) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      // 跳过 198.18.0.0/15 Fake-IP 段和 169.254.x.x APIPA 段
      if (/^198\.1[89]\./.test(info.address) || /^169\.254\./.test(info.address)) {
        continue;
      }
      addrs.push(info.address);
    }
  }
  return addrs;
}

function saveMediaBase64(mediaDir, filename, dataBase64) {
  const safeBase = path
    .basename(String(filename || 'media.png'))
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
  const ext = path.extname(safeBase).toLowerCase();
  if (!ALLOWED_MEDIA_EXTS.has(ext)) {
    throw new Error(`不支持的素材格式：${ext || '(无扩展名)'}（仅支持 png/jpg/webp/gif/mp4/mov）`);
  }
  const cleanB64 = String(dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length === 0) {
    throw new Error('上传的素材文件内容为空');
  }

  fs.mkdirSync(mediaDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const shortHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 6);
  const stem = path.basename(safeBase, ext).slice(0, 32) || 'media';
  const storedName = `${stamp}_${shortHash}_${stem}${ext}`;
  const fullPath = path.join(mediaDir, storedName);
  fs.writeFileSync(fullPath, buf);
  return { filename: storedName, size: buf.length, path: fullPath };
}

function serveStaticFile(res, baseDir, relativeName) {
  const cleanRel = relativeName === '/' ? 'index.html' : relativeName.replace(/^\/+/, '');
  if (cleanRel.includes('..') || cleanRel.includes('\\')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return true;
  }
  const resolved = path.resolve(baseDir, cleanRel);
  const resolvedBase = path.resolve(baseDir);
  if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return true;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

function createStudioServer(options = {}) {
  const ideasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const draftsDir = options.draftsDir || path.join(ROOT_DIR, 'data', 'drafts');
  const analyticsDir = options.analyticsDir || path.join(ROOT_DIR, 'data', 'analytics');
  const sandboxAnalyticsDir =
    options.sandboxAnalyticsDir || path.join(ROOT_DIR, 'data', 'sandbox', 'analytics');
  const mediaDir = options.mediaDir || path.join(ROOT_DIR, 'data', 'media');
  const settingsPath = options.settingsPath || path.join(ROOT_DIR, 'config', 'settings.json');
  const configDir = options.configDir || path.join(ROOT_DIR, 'config');
  const examplesPath = options.examplesPath || path.join(configDir, 'writing_examples.json');
  const previewPath = options.previewPath || path.join(ROOT_DIR, 'logs', 'dry_run_preview.md');
  const authPath = options.authPath || DEFAULT_AUTH_PATH;
  const publicDir = options.publicDir || PUBLIC_DIR;

  const lanEnabled = options.lan === true;
  const authRequired = lanEnabled || options.requireAuth === true;
  const legacyAccessToken = options.accessToken ? String(options.accessToken).trim() : null;
  const remoteStatePath = options.remoteStatePath || DEFAULT_REMOTE_STATE_PATH;
  const loginFailuresByIp = new Map();

  function checkLoginRateLimit(ip) {
    const nowMs = Date.now();
    const list = (loginFailuresByIp.get(ip) || []).filter((ts) => nowMs - ts < LOGIN_RATE_WINDOW_MS);
    loginFailuresByIp.set(ip, list);
    if (list.length >= LOGIN_RATE_MAX) {
      const retryMins = Math.ceil((LOGIN_RATE_WINDOW_MS - (nowMs - list[0])) / 60000);
      return { blocked: true, retryMins };
    }
    return { blocked: false, retryMins: 0 };
  }

  function recordLoginFailure(ip) {
    const nowMs = Date.now();
    const list = (loginFailuresByIp.get(ip) || []).filter((ts) => nowMs - ts < LOGIN_RATE_WINDOW_MS);
    list.push(nowMs);
    loginFailuresByIp.set(ip, list);
  }

  function clearLoginFailures(ip) {
    loginFailuresByIp.delete(ip);
  }

  function readRemoteTunnelInfo() {
    if (!remoteStatePath || !fs.existsSync(remoteStatePath)) {
      return { enabled: false, provider: null, url: null };
    }
    try {
      const parsed = readJson(remoteStatePath);
      if (parsed && parsed.enabled && parsed.url) {
        return { enabled: true, provider: parsed.provider || 'tunnel', url: parsed.url };
      }
    } catch (_) {
      // ignore
    }
    return { enabled: false, provider: null, url: null };
  }

  function getAuthStore() {
    return loadOrCreateAuthStore(authPath);
  }

  function getEnvAccount() {
    const u = String(options.username || process.env.STUDIO_USERNAME || '').trim();
    const p = String(options.password || process.env.STUDIO_PASSWORD || '').trim();
    return u && p ? { username: u, password: p } : null;
  }

  function hasConfiguredAccount() {
    if (getEnvAccount()) return true;
    const store = getAuthStore();
    return Boolean(store.username && store.salt && store.password_hash);
  }

  function verifyAccountCredentials(username, password) {
    const envAcc = getEnvAccount();
    if (envAcc) {
      return safeStrEqual(username, envAcc.username) && safeStrEqual(password, envAcc.password);
    }
    const store = getAuthStore();
    if (!store.username || !store.salt || !store.password_hash) {
      return false;
    }
    return (
      safeStrEqual(username, store.username) &&
      verifyPasswordScrypt(password, store.salt, store.password_hash)
    );
  }

  function getAuthenticatedUser(req, urlObj) {
    if (!authRequired) {
      return { ok: true, username: 'local' };
    }
    // 兼容可选显式 Header Token（供自动化测试或脚本）
    if (legacyAccessToken) {
      const provided =
        String(req.headers['x-studio-token'] || '').trim() ||
        String(urlObj.searchParams.get('token') || '').trim();
      if (provided && safeStrEqual(provided, legacyAccessToken)) {
        return { ok: true, username: 'token-user' };
      }
    }
    const cookies = parseCookies(req.headers.cookie || '');
    const store = getAuthStore();
    const user = verifySessionToken(cookies[SESSION_COOKIE_NAME], store.session_secret);
    if (user) {
      return { ok: true, username: user };
    }
    return { ok: false, username: null };
  }

  function buildSessionCookieHeader(username, req) {
    const store = getAuthStore();
    const token = signSessionToken(username, store.session_secret);
    const securePart = req && isHttpsRequest(req) ? '; Secure' : '';
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${securePart}`;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (
        req.method === 'GET' &&
        (pathname === '/' ||
          pathname === '/index.html' ||
          pathname === '/styles.css' ||
          pathname === '/app.js' ||
          pathname === '/manifest.json' ||
          pathname === '/icon.svg')
      ) {
        if (serveStaticFile(res, publicDir, pathname)) {
          return;
        }
      }

      // 账号登录/初始化/退出接口（无需预先登录）
      if (req.method === 'GET' && pathname === '/api/auth/status') {
        const auth = getAuthenticatedUser(req, urlObj);
        sendJson(res, 200, {
          ok: true,
          authRequired,
          needsSetup: authRequired && !hasConfiguredAccount(),
          authenticated: auth.ok,
          username: auth.username,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/setup') {
        if (!isLoopbackClient(req)) {
          sendJson(res, 403, {
            ok: false,
            error: '安全限制：首次创建账号仅允许在电脑本机（127.0.0.1）完成，禁止从外网或局域网远程初始化',
          });
          return;
        }
        if (hasConfiguredAccount()) {
          sendJson(res, 400, { ok: false, error: '账号已初始化，请直接登录' });
          return;
        }
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        if (!username || username.length < 2) {
          sendJson(res, 400, { ok: false, error: '账号名至少需要 2 个字符' });
          return;
        }
        if (password.length < 4) {
          sendJson(res, 400, { ok: false, error: '密码至少需要 4 位' });
          return;
        }
        const store = getAuthStore();
        const { salt, hash } = hashPasswordScrypt(password);
        saveJsonAtomic(authPath, {
          ...store,
          username,
          salt,
          password_hash: hash,
          updated_at: new Date().toISOString(),
        });
        sendJson(
          res,
          200,
          { ok: true, username, message: '账号设置成功，已自动登录（30天有效）' },
          { 'Set-Cookie': buildSessionCookieHeader(username, req) }
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        if (!hasConfiguredAccount()) {
          sendJson(res, 400, { ok: false, error: '尚未设置账号，请先在电脑本机完成首次初始化' });
          return;
        }
        const clientIp = getClientIp(req);
        const limit = checkLoginRateLimit(clientIp);
        if (limit.blocked) {
          sendJson(res, 429, {
            ok: false,
            error: `登录失败次数过多，已触发安全限流，请 ${limit.retryMins} 分钟后再试`,
          });
          return;
        }
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        if (!verifyAccountCredentials(username, password)) {
          recordLoginFailure(clientIp);
          sendJson(res, 401, { ok: false, error: '账号或密码错误' });
          return;
        }
        clearLoginFailures(clientIp);
        sendJson(
          res,
          200,
          { ok: true, username },
          { 'Set-Cookie': buildSessionCookieHeader(username, req) }
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` }
        );
        return;
      }

      // 其余 /api/* 接口在局域网/鉴权模式下统一校验登录态
      const auth = getAuthenticatedUser(req, urlObj);
      if (pathname.startsWith('/api/') && !auth.ok) {
        sendJson(res, 401, {
          ok: false,
          needsSetup: !hasConfiguredAccount(),
          error: '请先登录你的工作台账号',
        });
        return;
      }

      // 安全提供 data/media/ 缩略图访问
      const mediaGetMatch = pathname.match(/^\/api\/media\/([^/]+)$/);
      if (req.method === 'GET' && mediaGetMatch) {
        const rawName = decodeURIComponent(mediaGetMatch[1]);
        if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
          sendJson(res, 400, { ok: false, error: '非法文件名' });
          return;
        }
        const safeName = path.basename(rawName);
        if (!serveStaticFile(res, mediaDir, safeName)) {
          sendJson(res, 404, { ok: false, error: '素材不存在' });
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        loadDotEnv(path.join(ROOT_DIR, '.env'));
        const settings = loadSettings(settingsPath);
        const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
        const drafts = listDrafts(draftsDir);
        const port = server.address() && server.address().port ? server.address().port : 3847;
        const lanUrls = lanEnabled
          ? getLocalLanIPv4Addresses().map((ip) => `http://${ip}:${port}`)
          : [];
        const remoteInfo = readRemoteTunnelInfo();

        sendJson(res, 200, {
          ok: true,
          provider: (settings.llm && settings.llm.provider) || 'codex',
          geminiConfigured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
          auto_publish: false,
          authRequired,
          username: auth.username,
          lan: { enabled: lanEnabled, urls: lanUrls },
          remote: remoteInfo,
          ideas,
          drafts,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/media') {
        const body = await readJsonBody(req);
        const saved = saveMediaBase64(mediaDir, body.filename, body.dataBase64);
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ideas') {
        const body = await readJsonBody(req);
        const settings = loadSettings(settingsPath);
        const added = addIdeaToStore(
          ideasPath,
          {
            idea: body.idea,
            category: body.category || '踩坑避雷',
            style: body.style || '吐槽',
            draft: body.draft === true,
            facts: Array.isArray(body.facts) ? body.facts : [],
            media: Array.isArray(body.media) ? body.media : [],
          },
          settings
        );
        sendJson(res, 200, { ok: true, ...added });
        return;
      }

      const starMatch = pathname.match(/^\/api\/ideas\/([^/]+)\/star$/);
      if (req.method === 'POST' && starMatch) {
        const ideaId = decodeURIComponent(starMatch[1]);
        const ideas = loadIdeas(ideasPath);
        let target = null;
        const updated = ideas.map((item) => {
          if (item.id !== ideaId) return item;
          target = { ...item, starred: !item.starred };
          return target;
        });
        if (!target) {
          sendJson(res, 404, { ok: false, error: `未找到素材：${ideaId}` });
          return;
        }
        saveIdeasAtomic(ideasPath, updated);
        sendJson(res, 200, { ok: true, idea: target });
        return;
      }

      const updateIdeaMatch = pathname.match(/^\/api\/ideas\/([^/]+)\/update$/);
      if (req.method === 'POST' && updateIdeaMatch) {
        const ideaId = decodeURIComponent(updateIdeaMatch[1]);
        const body = await readJsonBody(req);
        const ideas = loadIdeas(ideasPath);
        let target = null;
        const allowedStatuses = new Set(['pending', 'draft', 'posted', 'archived']);
        const updated = ideas.map((item) => {
          if (item.id !== ideaId) return item;
          const nextIdeaText =
            body.idea !== undefined ? String(body.idea).trim() : item.idea;
          if (!nextIdeaText) {
            throw new Error('观点内容不能为空');
          }
          const nextStatus =
            body.status && allowedStatuses.has(body.status) ? body.status : item.status;
          target = {
            ...item,
            idea: nextIdeaText,
            category: body.category !== undefined ? String(body.category).trim() || item.category : item.category,
            style: body.style !== undefined ? String(body.style).trim() || item.style : item.style,
            status: nextStatus,
          };
          return target;
        });
        if (!target) {
          sendJson(res, 404, { ok: false, error: `未找到素材：${ideaId}` });
          return;
        }
        backupFile(ideasPath);
        saveIdeasAtomic(ideasPath, updated);
        sendJson(res, 200, { ok: true, idea: target });
        return;
      }

      const deleteIdeaMatch = pathname.match(/^\/api\/ideas\/([^/]+)\/delete$/);
      if (req.method === 'POST' && deleteIdeaMatch) {
        const ideaId = decodeURIComponent(deleteIdeaMatch[1]);
        const ideas = loadIdeas(ideasPath);
        const target = ideas.find((i) => i && i.id === ideaId);
        if (!target) {
          sendJson(res, 404, { ok: false, error: `未找到素材：${ideaId}` });
          return;
        }
        backupFile(ideasPath);
        // 已有真实发布历史的观点改为归档以防丢失历史数据；未发过的直接移除
        if ((target.post_count || 0) > 0 || (Array.isArray(target.history) && target.history.length > 0)) {
          const archived = ideas.map((i) => (i.id === ideaId ? { ...i, status: 'archived' } : i));
          saveIdeasAtomic(ideasPath, archived);
          sendJson(res, 200, { ok: true, action: 'archived', ideaId });
          return;
        }
        const remaining = ideas.filter((i) => i.id !== ideaId);
        saveIdeasAtomic(ideasPath, remaining);
        sendJson(res, 200, { ok: true, action: 'deleted', ideaId });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/prepare') {
        const body = await readJsonBody(req);
        const result = await prepareFormalDraft({
          ideasPath,
          draftsDir,
          analyticsDir,
          settingsPath,
          configDir,
          previewPath,
          ideaId: body.ideaId ? String(body.ideaId).trim() : null,
          mockLlm: body.mockLlm === true || options.mockLlm === true,
          mockGemini: options.mockGemini === true,
          codexExec: options.codexExec,
          geminiFetchFn: options.geminiFetchFn,
          disableNotifyNetwork: options.disableNotifyNetwork,
        });
        sendJson(res, 200, { ok: result.status === 'prepared' || result.status === 'skipped', ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/viral/studies') {
        const studiesPath = path.join(analyticsDir, 'viral_studies.json');
        sendJson(res, 200, { ok: true, studies: loadViralStudies(studiesPath) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/viral/analyze') {
        loadDotEnv(path.join(ROOT_DIR, '.env'));
        const body = await readJsonBody(req);
        const studiesPath = path.join(analyticsDir, 'viral_studies.json');
        const insightsPath = path.join(analyticsDir, 'insights.json');
        const resViral = await analyzeViralPost(
          {
            url: body.url,
            text: body.text,
            category: body.category || '全局',
            impressions: body.impressions,
            likes: body.likes,
            bookmarks: body.bookmarks,
            reposts: body.reposts,
            note: body.note || '',
          },
          {
            configDir,
            studiesPath,
            insightsPath,
            autoApprove: body.autoApprove !== false,
            mock: body.mock === true || options.mockViral === true,
            fetchFn: options.viralFetchFn,
            tokenPath: options.tokenPath,
            circuitPath: options.circuitPath,
          }
        );
        sendJson(res, 200, resViral);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/viral/mine-own') {
        loadDotEnv(path.join(ROOT_DIR, '.env'));
        const body = await readJsonBody(req);
        const resMine = await analyzeOwnHighTrafficPosts({
          analyticsDir,
          sandboxAnalyticsDir,
          studiesPath: path.join(analyticsDir, 'viral_studies.json'),
          insightsPath: path.join(analyticsDir, 'insights.json'),
          limit: Number(body.limit) || 3,
          autoApprove: body.autoApprove !== false,
          mock: body.mock === true || options.mockViral === true,
          fetchFn: options.viralFetchFn,
          configDir,
          settings: loadSettings(settingsPath),
        });
        sendJson(res, 200, resMine);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/analytics/m3') {
        const m3 = buildM3Intelligence({
          analyticsDir,
          sandboxAnalyticsDir,
          ideasPath,
          draftsDir,
          examplesPath,
          settings: loadSettings(settingsPath),
        });
        sendJson(res, 200, { ok: true, m3 });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/analytics/summary') {
        const formalPostsPath = path.join(analyticsDir, 'posts.json');
        const hasFormal = fs.existsSync(formalPostsPath);
        const useSandbox = !hasFormal && fs.existsSync(path.join(sandboxAnalyticsDir, 'posts.json'));
        const activeDir = useSandbox ? sandboxAnalyticsDir : analyticsDir;
        const report = buildAnalyticsReportData({
          sandbox: useSandbox,
          analyticsDir: activeDir,
          ideasPath,
          settings: loadSettings(settingsPath),
        });
        const insights = loadInsights(path.join(activeDir, 'insights.json'));
        sendJson(res, 200, {
          ok: true,
          source: useSandbox ? 'sandbox' : 'formal',
          report,
          insights,
        });
        return;
      }

      const insightMatch = pathname.match(/^\/api\/insights\/([^/]+)\/(approve|revoke)$/);
      if (req.method === 'POST' && insightMatch) {
        const ruleId = decodeURIComponent(insightMatch[1]);
        const action = insightMatch[2];
        const body = await readJsonBody(req);
        const insightsPath = path.join(analyticsDir, 'insights.json');
        const resIns =
          action === 'approve'
            ? approveInsight(ruleId, { insightsPath, allowSandbox: false })
            : revokeInsight(ruleId, body.reason || '工作台撤销', { insightsPath });
        sendJson(res, 200, { ok: true, insight: resIns });
        return;
      }

      const draftMatch = pathname.match(
        /^\/api\/drafts\/([^/]+)\/(select|edit|approve|reject|learn-style|publish|gemini-review)$/
      );
      if (req.method === 'POST' && draftMatch) {
        const draftId = decodeURIComponent(draftMatch[1]);
        const action = draftMatch[2];
        const body = await readJsonBody(req);
        const settings = loadSettings(settingsPath);

        if (action === 'select') {
          const updated = selectCandidate(draftsDir, draftId, body.variant);
          sendJson(res, 200, { ok: true, draft: updated });
          return;
        }
        if (action === 'edit') {
          const updated = editDraft(draftsDir, draftId, body.text);
          sendJson(res, 200, {
            ok: true,
            draft: updated,
            weightedLength: getWeightedLength(updated.final_text),
          });
          return;
        }
        if (action === 'approve') {
          const updated = approveDraft(draftsDir, draftId, { settings, allowSandbox: false });
          sendJson(res, 200, { ok: true, draft: updated });
          return;
        }
        if (action === 'reject') {
          const updated = rejectDraft(draftsDir, draftId, body.reason || '作者退回');
          sendJson(res, 200, { ok: true, draft: updated });
          return;
        }
        if (action === 'learn-style') {
          const resLearn = promoteDraftToStyleExample(draftsDir, draftId, examplesPath, {
            allowSandbox: false,
          });
          sendJson(res, 200, { ok: true, ...resLearn });
          return;
        }
        if (action === 'gemini-review') {
          loadDotEnv(path.join(ROOT_DIR, '.env'));
          const draft = loadDraft(draftsDir, draftId);
          const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
          const matchedIdea = ideas.find((i) => i.id === draft.idea_id) || null;
          const rev = await reviewDraftWithGemini(draft, matchedIdea, {
            configDir,
            mock: body.mock === true || options.mockGemini === true,
            fetchFn: options.geminiFetchFn,
          });
          if (!rev.ok) {
            sendJson(res, 400, rev);
            return;
          }
          const updated = attachGeminiReview(draftsDir, draftId, rev);
          sendJson(res, 200, { ok: true, review: rev, draft: updated });
          return;
        }
        if (action === 'publish') {
          loadDotEnv(path.join(ROOT_DIR, '.env'));
          const pubRes = await publishApprovedDraft({
            draftId,
            draftsDir,
            ideasPath,
            analyticsDir,
            settings,
            confirm: body.confirm === true,
            fetchFn: options.xFetchFn,
            tokenPath: options.tokenPath,
            circuitPath: options.circuitPath,
            usagePath: options.usagePath,
          });
          sendJson(res, pubRes.ok ? 200 : 400, pubRes);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
  });

  return server;
}

function cleanupPreviousStudioInstance(pidPath = DEFAULT_PID_PATH) {
  if (!pidPath || !fs.existsSync(pidPath)) return;
  try {
    const oldPid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid) {
      try {
        process.kill(oldPid, 'SIGTERM');
      } catch (_) {
        // Process already exited
      }
    }
  } catch (_) {
    // Ignore
  }
}

function writeStudioPidFile(pidPath = DEFAULT_PID_PATH) {
  try {
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, `${process.pid}\n`, 'utf8');
  } catch (_) {
    // Ignore
  }
}

function startStudioCli() {
  loadDotEnv(path.join(ROOT_DIR, '.env'));
  const argv = process.argv.slice(2);
  let port = 3847;
  let openBrowser = false;
  let lan = false;

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') {
      port = Number(argv[i + 1]) || 3847;
      i += 1;
    } else if (argv[i] === '--open') {
      openBrowser = true;
    } else if (argv[i] === '--lan') {
      lan = true;
    }
  }

  cleanupPreviousStudioInstance(DEFAULT_PID_PATH);
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  const server = createStudioServer({ lan });

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      const url = `http://127.0.0.1:${port}`;
      console.log(`[Studio] 工作台已在运行：${url}`);
      if (openBrowser && process.platform === 'win32') {
        exec(`start "" "${url}"`);
      }
      process.exit(0);
    }
    console.error(`[Studio] 启动失败：${err.message}`);
    process.exit(1);
  });

  server.listen(port, host, () => {
    writeStudioPidFile(DEFAULT_PID_PATH);
    const localUrl = `http://127.0.0.1:${port}`;
    console.log(
      `[Studio] X-Auto-Echo 随手记 & 选稿工作台已启动（${lan ? '账号密码登录 · 电脑+手机局域网模式' : '仅本机 127.0.0.1'}）`
    );
    console.log(`  电脑访问：${localUrl}`);

    if (lan) {
      const ips = getLocalLanIPv4Addresses();
      if (ips.length > 0) {
        console.log('  手机同一 Wi-Fi 打开（用你设置的账号密码登录一次，30天免重登）：');
        for (const ip of ips) {
          console.log(`    http://${ip}:${port}`);
        }
      } else {
        console.log('  未检测到非回环局域网 IPv4 地址，请确认 Wi-Fi 已连接。');
      }
      console.log('  提示：首次打开如未配置账号，直接在网页里花 5 秒设置账号密码即可（或填进 .env）。');
    }

    console.log('[Studio] 按 Ctrl+C 停止服务。');
    if (openBrowser && process.platform === 'win32') {
      exec(`start "" "${localUrl}"`);
    }
  });
}

if (require.main === module) {
  startStudioCli();
}

module.exports = {
  createStudioServer,
  saveMediaBase64,
  getLocalLanIPv4Addresses,
};
