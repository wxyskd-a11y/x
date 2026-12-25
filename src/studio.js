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
  addIdeaToStore,
} = require('./store');
const {
  listDrafts,
  selectCandidate,
  editDraft,
  approveDraft,
  rejectDraft,
  promoteDraftToStyleExample,
} = require('./review');
const { getWeightedLength } = require('./guardrails');
const { publishApprovedDraft } = require('./publisher');
const { prepareFormalDraft } = require('./run');
const { buildAnalyticsReportData } = require('./analytics');
const { loadInsights, approveInsight, revokeInsight } = require('./insights');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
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

function getLocalLanIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addrs = [];
  for (const list of Object.values(interfaces)) {
    for (const info of list || []) {
      if (info && info.family === 'IPv4' && !info.internal) {
        addrs.push(info.address);
      }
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
  const examplesPath = options.examplesPath || path.join(ROOT_DIR, 'config', 'writing_examples.json');
  const previewPath = options.previewPath || path.join(ROOT_DIR, 'logs', 'dry_run_preview.md');
  const publicDir = options.publicDir || PUBLIC_DIR;

  const lanEnabled = options.lan === true;
  const accessToken = lanEnabled
    ? String(options.accessToken || process.env.STUDIO_LAN_TOKEN || crypto.randomBytes(8).toString('hex')).trim()
    : null;

  function isAuthorized(req, urlObj) {
    if (!accessToken) {
      return true;
    }
    const headerToken = String(req.headers['x-studio-token'] || '').trim();
    const queryToken = String(urlObj.searchParams.get('token') || '').trim();
    const provided = headerToken || queryToken;
    if (!provided) {
      return false;
    }
    const a = Buffer.from(provided);
    const b = Buffer.from(accessToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      // 静态前端资源（HTML/CSS/JS/PWA manifest/SVG icon）无需鉴权，以便手机先打开壳页面再输入或读取口令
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

      // 所有 /api/* 接口在 --lan 模式下强制校验局域网访问口令
      if (pathname.startsWith('/api/') && !isAuthorized(req, urlObj)) {
        sendJson(res, 401, { ok: false, error: '未授权访问：缺少或错误的局域网访问口令' });
        return;
      }

      // 安全提供 data/media/ 缩略图访问（严格防路径穿越）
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
        const settings = loadSettings(settingsPath);
        const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
        const drafts = listDrafts(draftsDir);
        const port = server.address() && server.address().port ? server.address().port : 3847;
        const lanUrls = lanEnabled
          ? getLocalLanIPv4Addresses().map((ip) => `http://${ip}:${port}/?token=${encodeURIComponent(accessToken)}`)
          : [];

        sendJson(res, 200, {
          ok: true,
          provider: (settings.llm && settings.llm.provider) || 'codex',
          auto_publish: false,
          lan: { enabled: lanEnabled, urls: lanUrls },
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

      if (req.method === 'POST' && pathname === '/api/prepare') {
        const body = await readJsonBody(req);
        const result = await prepareFormalDraft({
          ideasPath,
          draftsDir,
          analyticsDir,
          settingsPath,
          previewPath,
          mockLlm: body.mockLlm === true || options.mockLlm === true,
          codexExec: options.codexExec,
          disableNotifyNetwork: options.disableNotifyNetwork,
        });
        sendJson(res, 200, { ok: result.status === 'prepared' || result.status === 'skipped', ...result });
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
        /^\/api\/drafts\/([^/]+)\/(select|edit|approve|reject|learn-style|publish)$/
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

  server.studioAccessToken = accessToken;
  return server;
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
    const localUrl = lan
      ? `http://127.0.0.1:${port}/?token=${encodeURIComponent(server.studioAccessToken)}`
      : `http://127.0.0.1:${port}`;

    console.log(`[Studio] X-Auto-Echo 随手记 & 选稿工作台已启动（${lan ? '电脑 + 手机局域网模式' : '仅本机 127.0.0.1'}）`);
    console.log(`  电脑访问：${localUrl}`);

    if (lan) {
      const ips = getLocalLanIPv4Addresses();
      console.log(`  局域网访问口令：${server.studioAccessToken}`);
      if (ips.length > 0) {
        console.log('  手机同一 Wi-Fi 打开（已带口令，可添加到主屏幕当 App 用）：');
        for (const ip of ips) {
          console.log(`    http://${ip}:${port}/?token=${encodeURIComponent(server.studioAccessToken)}`);
        }
      } else {
        console.log('  未检测到非回环局域网 IPv4 地址，请确认 Wi-Fi 已连接。');
      }
      console.log('  提示：首次在 Windows 开启局域网访问时，如弹窗请允许“专用网络”防火墙放行 Node.js。');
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
