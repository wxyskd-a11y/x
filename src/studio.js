'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');
const {
  loadDotEnv,
  loadSettings,
  loadIdeas,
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

const ROOT_DIR = path.resolve(__dirname, '..');
const ALLOWED_MEDIA_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov',
]);
const MAX_BODY_BYTES = 28 * 1024 * 1024; // 允许最大 ~20MB 媒体 base64 上传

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

function saveMediaBase64(mediaDir, filename, dataBase64) {
  const safeBase = path.basename(String(filename || 'media.png')).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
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

function renderStudioHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>X-Auto-Echo 随手记 &amp; 选稿工作台</title>
  <style>
    :root { --bg:#0b1015; --card:#151e27; --card2:#10171f; --border:#253341; --text:#e7e9ea; --muted:#8b98a5; --accent:#1d9bf0; --good:#00ba7c; --warn:#ffd400; --bad:#f4212e; }
    * { box-sizing:border-box; }
    body { margin:0; padding:20px; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; line-height:1.55; }
    .wrap { max-width:1120px; margin:0 auto; }
    .top { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:18px; }
    .top h1 { margin:0; font-size:21px; }
    .pill { display:inline-block; padding:3px 10px; border-radius:999px; font-size:12px; border:1px solid var(--border); color:var(--good); background:#0f241d; }
    .panel { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; margin-bottom:18px; }
    h2 { margin:0 0 12px 0; font-size:16px; }
    textarea, input[type="text"] { width:100%; background:var(--card2); color:var(--text); border:1px solid var(--border); border-radius:10px; padding:12px; font-size:14px; font-family:inherit; resize:vertical; }
    textarea:focus, input:focus { outline:none; border-color:var(--accent); }
    .chips { display:flex; flex-wrap:wrap; gap:8px; margin:10px 0; align-items:center; }
    .chip { cursor:pointer; padding:5px 12px; border-radius:999px; border:1px solid var(--border); background:var(--card2); color:var(--muted); font-size:13px; user-select:none; }
    .chip.active { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; }
    .dropzone { border:1.5px dashed var(--border); border-radius:10px; padding:12px; text-align:center; color:var(--muted); font-size:13px; margin:10px 0; cursor:pointer; background:var(--card2); }
    .dropzone.drag { border-color:var(--accent); color:var(--text); }
    .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:12px; }
    button { cursor:pointer; border:none; border-radius:999px; padding:9px 16px; font-size:13px; font-weight:600; background:var(--accent); color:#fff; }
    button.sec { background:#23303d; color:var(--text); }
    button.good { background:var(--good); color:#042016; }
    button.warn { background:#3d3210; color:var(--warn); border:1px solid #6b5716; }
    button.bad { background:#3a1419; color:#ff8088; border:1px solid #6b1d26; }
    button:disabled { opacity:0.5; cursor:not-allowed; }
    .toast { position:fixed; right:20px; bottom:20px; background:#1c2936; border:1px solid var(--accent); color:#fff; padding:10px 16px; border-radius:10px; font-size:13px; display:none; max-width:420px; z-index:99; }
    .draft-box { background:var(--card2); border:1px solid var(--border); border-radius:12px; padding:14px; margin-bottom:14px; }
    .draft-head { display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; font-size:12px; color:var(--muted); margin-bottom:10px; }
    .cand-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:10px; margin-bottom:12px; }
    .cand { border:1.5px solid var(--border); border-radius:10px; padding:11px; background:#141d26; cursor:pointer; }
    .cand.selected { border-color:var(--accent); background:#132433; }
    .cand .ctop { display:flex; justify-content:space-between; font-size:12px; color:var(--muted); margin-bottom:6px; }
    .cand .cbody { font-size:13.5px; white-space:pre-wrap; word-break:break-word; }
    .status { display:inline-block; padding:2px 8px; border-radius:6px; font-size:11px; font-weight:600; }
    .status.pending_review { background:#2d2912; color:var(--warn); }
    .status.approved { background:#102b21; color:var(--good); }
    .status.recorded { background:#1a2736; color:var(--accent); }
    .status.needs_revision { background:#36181c; color:#ff8088; }
    .idea-item { border-bottom:1px solid var(--border); padding:9px 0; font-size:13px; display:flex; justify-content:space-between; gap:12px; }
    .idea-item:last-child { border-bottom:none; }
    .muted { color:var(--muted); font-size:12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div>
        <h1>📻 X-Auto-Echo 随手记 &amp; 选稿工作台</h1>
        <div class="muted">仅监听本机 127.0.0.1 ｜ 绝不无人值守自动发帖，只发你亲手挑选并确认的稿件</div>
      </div>
      <span class="pill" id="modeBadge">安全模式加载中...</span>
    </div>

    <div class="panel">
      <h2>⚡ 扔一条新素材（Ctrl + Enter 秒存）</h2>
      <textarea id="ideaInput" rows="3" placeholder="随便扔一句大白话，比如：写 C 语言指针写到怀疑人生，顺手让俩 AI 帮我改 ECHO 又撞车了..."></textarea>
      <div class="chips" id="catChips">
        <span class="muted">分类：</span>
        <span class="chip active" data-val="踩坑避雷">踩坑避雷</span>
        <span class="chip" data-val="开发实录">开发实录</span>
        <span class="chip" data-val="AI 工作流">AI 工作流</span>
        <span class="chip" data-val="日常吐槽">日常吐槽</span>
        <span class="chip" data-val="个人观点">个人观点</span>
      </div>
      <div class="chips" id="styleChips">
        <span class="muted">风格：</span>
        <span class="chip active" data-val="吐槽">吐槽</span>
        <span class="chip" data-val="原味">原味</span>
        <span class="chip" data-val="技术">技术</span>
        <label style="margin-left:12px;font-size:13px;color:#8b98a5;cursor:pointer;">
          <input type="checkbox" id="draftToggle" /> 先存半成品草稿（draft）
        </label>
      </div>
      <div class="dropzone" id="dropzone">
        📎 点击或拖拽本地原创截图 / 录屏到这里（自动存进 <code>data/media/</code> 并绑定本条素材）
        <input type="file" id="mediaInput" accept=".png,.jpg,.jpeg,.webp,.gif,.mp4,.mov" multiple style="display:none" />
      </div>
      <div id="attachedMedia" class="muted"></div>
      <div class="row">
        <button id="btnAdd">存入素材库</button>
        <button id="btnAddAndGen" class="good">存入并立刻让 Codex 出三版</button>
        <button id="btnGenNext" class="sec">从素材库抽下一条让 Codex 出三版</button>
      </div>
    </div>

    <div class="panel">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <h2 style="margin:0;">🎯 待你挑选的候选稿（先看三版，挑中再批准 / 复制 / 发布）</h2>
        <button class="sec" id="btnRefresh">刷新列表</button>
      </div>
      <div id="draftsContainer"><div class="muted">加载中...</div></div>
    </div>

    <div class="panel">
      <h2>📚 素材库（data/ideas.json）</h2>
      <div id="ideasContainer"><div class="muted">加载中...</div></div>
    </div>
  </div>
  <div class="toast" id="toast"></div>

  <script>
    (function(){
      var state = { category: '踩坑避雷', style: '吐槽', media: [] };

      function esc(s) {
        return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }
      function weightedLen(str) {
        var n = 0;
        for (var ch of String(str || '')) n += ch.codePointAt(0) > 255 ? 2 : 1;
        return n;
      }
      function toast(msg, ms) {
        var el = document.getElementById('toast');
        el.textContent = msg;
        el.style.display = 'block';
        clearTimeout(el._t);
        el._t = setTimeout(function(){ el.style.display = 'none'; }, ms || 3500);
      }
      async function api(method, url, body) {
        var res = await fetch(url, {
          method: method,
          headers: { 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined
        });
        var data = await res.json();
        if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      }

      function bindChips(containerId, key) {
        document.getElementById(containerId).addEventListener('click', function(e){
          var chip = e.target.closest('.chip');
          if (!chip) return;
          this.querySelectorAll('.chip').forEach(function(c){ c.classList.remove('active'); });
          chip.classList.add('active');
          state[key] = chip.getAttribute('data-val');
        });
      }
      bindChips('catChips', 'category');
      bindChips('styleChips', 'style');

      // 拖拽 / 上传本地素材
      var dz = document.getElementById('dropzone');
      var mi = document.getElementById('mediaInput');
      dz.addEventListener('click', function(){ mi.click(); });
      dz.addEventListener('dragover', function(e){ e.preventDefault(); dz.classList.add('drag'); });
      dz.addEventListener('dragleave', function(){ dz.classList.remove('drag'); });
      dz.addEventListener('drop', function(e){ e.preventDefault(); dz.classList.remove('drag'); handleFiles(e.dataTransfer.files); });
      mi.addEventListener('change', function(){ handleFiles(mi.files); mi.value = ''; });

      async function handleFiles(files) {
        for (var f of Array.from(files || [])) {
          try {
            var b64 = await new Promise(function(resolve, reject){
              var r = new FileReader();
              r.onload = function(){ resolve(r.result); };
              r.onerror = reject;
              r.readAsDataURL(f);
            });
            var up = await api('POST', '/api/media', { filename: f.name, dataBase64: b64 });
            state.media.push(up.filename);
            renderAttachedMedia();
            toast('已保存原创素材：' + up.filename);
          } catch (err) {
            toast('上传失败：' + err.message, 5000);
          }
        }
      }
      function renderAttachedMedia() {
        var el = document.getElementById('attachedMedia');
        el.textContent = state.media.length ? ('已绑定素材：' + state.media.join('、')) : '';
      }

      async function submitIdea(andGenerate) {
        var input = document.getElementById('ideaInput');
        var text = input.value.trim();
        if (!text) { toast('请先输入一句大白话素材'); return; }
        var btn = andGenerate ? document.getElementById('btnAddAndGen') : document.getElementById('btnAdd');
        btn.disabled = true;
        try {
          var res = await api('POST', '/api/ideas', {
            idea: text,
            category: state.category,
            style: state.style,
            draft: document.getElementById('draftToggle').checked,
            media: state.media
          });
          input.value = '';
          state.media = [];
          renderAttachedMedia();
          toast('已录入素材：' + res.idea.id);
          if (andGenerate && res.idea.status === 'pending') {
            toast('正在调用 Codex 只读沙盒生成三版候选，请稍候 15~30 秒...', 15000);
            await api('POST', '/api/prepare', {});
            toast('三版候选已生成，请在下方挑选！');
          }
          await loadAll();
        } catch (err) {
          toast('操作失败：' + err.message, 5000);
        } finally {
          btn.disabled = false;
        }
      }

      document.getElementById('btnAdd').addEventListener('click', function(){ submitIdea(false); });
      document.getElementById('btnAddAndGen').addEventListener('click', function(){ submitIdea(true); });
      document.getElementById('ideaInput').addEventListener('keydown', function(e){
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submitIdea(false); }
      });
      document.getElementById('btnGenNext').addEventListener('click', async function(){
        var btn = this; btn.disabled = true;
        try {
          toast('正在调用 Codex 生成三版候选，请稍候...', 15000);
          var r = await api('POST', '/api/prepare', {});
          toast(r.status === 'prepared' ? ('已生成新候选：' + r.draft.draft_id) : (r.message || '当前无新素材可生成'));
          await loadAll();
        } catch (err) {
          toast('生成失败：' + err.message, 5000);
        } finally { btn.disabled = false; }
      });
      document.getElementById('btnRefresh').addEventListener('click', loadAll);

      async function loadAll() {
        try {
          var data = await api('GET', '/api/state');
          var badge = document.getElementById('modeBadge');
          badge.textContent = '模型: ' + data.provider + ' ｜ auto_publish=false（只发你挑的）';
          renderDrafts(data.drafts || []);
          renderIdeas(data.ideas || []);
        } catch (err) {
          toast('刷新失败：' + err.message, 5000);
        }
      }

      function renderDrafts(drafts) {
        var box = document.getElementById('draftsContainer');
        if (!drafts.length) {
          box.innerHTML = '<div class="muted">暂无正式待选草稿。可以在上方输入素材后点「存入并立刻让 Codex 出三版」。</div>';
          return;
        }
        box.innerHTML = drafts.map(function(d){
          var candsHtml = (d.candidates || []).map(function(c){
            var sel = c.variant === d.selected_variant ? ' selected' : '';
            return '<div class="cand' + sel + '" data-action="select" data-id="' + esc(d.draft_id) + '" data-variant="' + esc(c.variant) + '">' +
              '<div class="ctop"><strong>' + esc(c.label || c.variant) + '（' + esc(c.hook || '') + '）</strong><span>' + (c.weighted_length || 0) + '/280</span></div>' +
              '<div class="cbody">' + esc(c.text) + '</div></div>';
          }).join('');
          var notes = (d.review_notes || []).map(function(n){ return '<li>' + esc(n) + '</li>'; }).join('');
          var curLen = weightedLen(d.final_text);
          var canPublish = d.status === 'approved' && !d.is_sandbox;
          return '<div class="draft-box" data-draft="' + esc(d.draft_id) + '">' +
            '<div class="draft-head">' +
              '<span><strong>' + esc(d.draft_id) + '</strong> · 观点 <code>' + esc(d.idea_id) + '</code> · ' + esc(d.category) + ' · ' + esc(d.mode) + '</span>' +
              '<span class="status ' + esc(d.status) + '">' + esc(d.status) + (d.recorded_tweet_id ? (' · ID:' + esc(d.recorded_tweet_id)) : '') + '</span>' +
            '</div>' +
            '<div class="cand-grid">' + candsHtml + '</div>' +
            '<div class="muted" style="margin-bottom:4px;">当前选中正文（可手改，改完已批准稿会自动重置批准状态）｜ 加权字数：<strong class="len-counter">' + curLen + '</strong> / 280</div>' +
            '<textarea class="draft-editor" rows="4">' + esc(d.final_text) + '</textarea>' +
            (notes ? ('<ul class="muted" style="margin:6px 0 0 18px;padding:0;">' + notes + '</ul>') : '') +
            '<div class="row">' +
              '<button class="sec" data-action="save-edit" data-id="' + esc(d.draft_id) + '">保存手改</button>' +
              '<button class="good" data-action="approve" data-id="' + esc(d.draft_id) + '">批准并锁哈希</button>' +
              '<button class="sec" data-action="copy" data-id="' + esc(d.draft_id) + '">复制正文手动发 X</button>' +
              '<button class="warn" data-action="publish" data-id="' + esc(d.draft_id) + '"' + (canPublish ? '' : ' disabled') + '>通过 X API 发布此条</button>' +
              '<button class="sec" data-action="learn" data-id="' + esc(d.draft_id) + '">加入文风样例</button>' +
              '<button class="bad" data-action="reject" data-id="' + esc(d.draft_id) + '">退回</button>' +
            '</div>' +
          '</div>';
        }).join('');
      }

      document.getElementById('draftsContainer').addEventListener('input', function(e){
        if (!e.target.classList.contains('draft-editor')) return;
        var parent = e.target.closest('.draft-box');
        parent.querySelector('.len-counter').textContent = weightedLen(e.target.value);
      });

      document.getElementById('draftsContainer').addEventListener('click', async function(e){
        var el = e.target.closest('[data-action]');
        if (!el) return;
        var action = el.getAttribute('data-action');
        var id = el.getAttribute('data-id');
        var box = el.closest('.draft-box');
        var editorText = box ? box.querySelector('.draft-editor').value : '';
        try {
          if (action === 'select') {
            await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/select', { variant: el.getAttribute('data-variant') });
            toast('已切换候选版本');
            await loadAll();
          } else if (action === 'save-edit') {
            await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/edit', { text: editorText });
            toast('已保存手改正文（若原已批准已自动失效，请重新批准）');
            await loadAll();
          } else if (action === 'approve') {
            await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/edit', { text: editorText });
            await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/approve', {});
            toast('已批准并锁定内容哈希！现在可以复制手动发，或点“通过 X API 发布此条”');
            await loadAll();
          } else if (action === 'copy') {
            await navigator.clipboard.writeText(editorText);
            toast('正文已复制到剪贴板，去 X 粘贴发帖即可！');
          } else if (action === 'learn') {
            var lr = await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/learn-style', {});
            toast(lr.added ? '已加入本人认可文风样例库！' : '样例库里已有相同正文');
          } else if (action === 'reject') {
            await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/reject', { reason: '作者在工作台退回' });
            toast('已退回草稿');
            await loadAll();
          } else if (action === 'publish') {
            var pre = await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/publish', { confirm: false });
            var ok = window.confirm('确认通过 X API v2 发布这条你已批准的稿件？\\n\\n预估费用: $' + pre.estimatedCostUsd.toFixed(3) + '\\n加权字数: ' + pre.weightedLength + '/280\\n\\n' + pre.text);
            if (!ok) return;
            var pub = await api('POST', '/api/drafts/' + encodeURIComponent(id) + '/publish', { confirm: true });
            toast('发布成功！Tweet ID: ' + pub.tweetId, 6000);
            await loadAll();
          }
        } catch (err) {
          toast('操作失败：' + err.message, 5000);
        }
      });

      function renderIdeas(ideas) {
        var box = document.getElementById('ideasContainer');
        if (!ideas.length) { box.innerHTML = '<div class="muted">暂无素材</div>'; return; }
        box.innerHTML = ideas.slice().reverse().map(function(i){
          var mediaNote = (i.media && i.media.length) ? (' · 📎' + i.media.join(', ')) : '';
          return '<div class="idea-item">' +
            '<div><strong>' + esc(i.id) + '</strong> <span class="muted">[' + esc(i.category || '未分类') + ' / ' + esc(i.style || '') + ' · ' + esc(i.status) + ' · 已发 ' + (i.post_count || 0) + '/' + (i.max_recycles || 3) + esc(mediaNote) + ']</span><div style="margin-top:3px;">' + esc(i.idea) + '</div></div>' +
          '</div>';
        }).join('');
      }

      loadAll();
    })();
  </script>
</body>
</html>`;
}

function createStudioServer(options = {}) {
  const ideasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const draftsDir = options.draftsDir || path.join(ROOT_DIR, 'data', 'drafts');
  const analyticsDir = options.analyticsDir || path.join(ROOT_DIR, 'data', 'analytics');
  const mediaDir = options.mediaDir || path.join(ROOT_DIR, 'data', 'media');
  const settingsPath = options.settingsPath || path.join(ROOT_DIR, 'config', 'settings.json');
  const examplesPath = options.examplesPath || path.join(ROOT_DIR, 'config', 'writing_examples.json');
  const previewPath = options.previewPath || path.join(ROOT_DIR, 'logs', 'dry_run_preview.md');

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderStudioHtml());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const settings = loadSettings(settingsPath);
        const ideas = fs.existsSync(ideasPath) ? loadIdeas(ideasPath) : [];
        const drafts = listDrafts(draftsDir);
        sendJson(res, 200, {
          ok: true,
          provider: (settings.llm && settings.llm.provider) || 'codex',
          auto_publish: false,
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

      const draftMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/(select|edit|approve|reject|learn-style|publish)$/);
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

  return server;
}

function startStudioCli() {
  loadDotEnv(path.join(ROOT_DIR, '.env'));
  const argv = process.argv.slice(2);
  let port = 3847;
  let openBrowser = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') {
      port = Number(argv[i + 1]) || 3847;
      i += 1;
    } else if (argv[i] === '--open') {
      openBrowser = true;
    }
  }

  const server = createStudioServer();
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

  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`[Studio] X-Auto-Echo 随手记 & 选稿工作台已启动：${url}`);
    console.log('[Studio] 仅本机 127.0.0.1 可访问，按 Ctrl+C 停止服务。');
    if (openBrowser && process.platform === 'win32') {
      exec(`start "" "${url}"`);
    }
  });
}

if (require.main === module) {
  startStudioCli();
}

module.exports = {
  createStudioServer,
  saveMediaBase64,
};
