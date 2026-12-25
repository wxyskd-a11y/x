'use strict';

(function () {
  const appState = {
    activeTab: 'intake',
    category: '踩坑避雷',
    style: '吐槽',
    media: [],
    draftFilter: 'active',
    ideaFilter: 'all',
    ideaSearch: '',
    ideas: [],
    drafts: [],
    analytics: null,
    lanInfo: null,
    authMode: 'login',
    authRequired: false,
    username: null,
    geminiConfigured: false,
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function weightedLen(str) {
    let total = 0;
    for (const ch of String(str || '')) {
      total += ch.codePointAt(0) > 255 ? 2 : 1;
    }
    return total;
  }

  function toast(msg, ms = 3200) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(el._timer);
    el._timer = setTimeout(() => {
      el.style.display = 'none';
    }, ms);
  }

  // 兼容手机 HTTP 局域网环境的剪贴板复制（clipboard API 不可用时自动降级 execCommand）
  async function copyTextSafe(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (!ok) {
      throw new Error('浏览器禁止自动复制，请长按正文手动复制');
    }
  }

  function showAuthModal(needsSetup) {
    appState.authMode = needsSetup ? 'setup' : 'login';
    document.getElementById('authTitle').textContent = needsSetup
      ? '✨ 首次设置你的登录账号'
      : '🔒 登录 X-Auto-Echo 工作台';
    document.getElementById('authDesc').textContent = needsSetup
      ? '只需设置一次账号和密码，以后在手机和电脑输入账号登录，30 天内免重登。'
      : '输入你设置的账号和密码（支持手机浏览器自动填充，登录一次 30 天有效）。';
    document.getElementById('btnAuthSubmit').textContent = needsSetup ? '创建账号并登录' : '登录';
    document.getElementById('authPassword').setAttribute(
      'autocomplete',
      needsSetup ? 'new-password' : 'current-password'
    );
    document.getElementById('authError').hidden = true;
    document.getElementById('authModal').hidden = false;
  }

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showAuthModal(data.needsSetup === true);
      throw new Error('请先登录账号');
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function mediaUrl(filename) {
    return `/api/media/${encodeURIComponent(filename)}`;
  }

  function switchTab(tabName) {
    appState.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
    document.querySelectorAll('.nav-btn, .mnav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });
    if (tabName === 'analytics') {
      loadViralStudies();
      loadM3Intelligence();
      if (!appState.analytics) {
        loadAnalytics();
      }
    }
  }

  document.querySelectorAll('.nav-btn, .mnav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });
  document.querySelectorAll('[data-jump]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-jump')));
  });

  // 芯片组绑定
  function bindChipGroup(containerId, onSelect) {
    const el = document.getElementById(containerId);
    el.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      el.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      onSelect(chip.getAttribute('data-val'));
    });
  }

  bindChipGroup('catChips', (val) => { appState.category = val; });
  bindChipGroup('styleChips', (val) => { appState.style = val; });
  bindChipGroup('draftFilterChips', (val) => { appState.draftFilter = val; renderDrafts(); });
  bindChipGroup('ideaFilterChips', (val) => { appState.ideaFilter = val; renderIdeas(); });

  document.getElementById('ideaSearch').addEventListener('input', (e) => {
    appState.ideaSearch = e.target.value.trim().toLowerCase();
    renderIdeas();
  });

  // 媒体上传（手机相册/拍图 + 电脑拖拽）
  const dropzone = document.getElementById('dropzone');
  const mediaInput = document.getElementById('mediaInput');
  dropzone.addEventListener('click', () => mediaInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); mediaInput.click(); }
  });
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag');
    handleUploadFiles(e.dataTransfer.files);
  });
  mediaInput.addEventListener('change', () => {
    handleUploadFiles(mediaInput.files);
    mediaInput.value = '';
  });

  async function handleUploadFiles(fileList) {
    for (const file of Array.from(fileList || [])) {
      try {
        toast(`正在上传 ${file.name}...`, 8000);
        const dataBase64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('读取文件失败'));
          reader.readAsDataURL(file);
        });
        const res = await api('POST', '/api/media', { filename: file.name, dataBase64 });
        appState.media.push(res.filename);
        renderAttachedMedia();
        toast(`已保存素材：${res.filename}`);
      } catch (err) {
        toast(`上传失败：${err.message}`, 4500);
      }
    }
  }

  function renderAttachedMedia() {
    const box = document.getElementById('attachedMedia');
    if (appState.media.length === 0) {
      box.innerHTML = '';
      return;
    }
    box.innerHTML = appState.media
      .map((fname, idx) => {
        const isImg = /\.(png|jpe?g|webp|gif)$/i.test(fname);
        return `<div class="thumb-item">
          ${isImg ? `<img src="${esc(mediaUrl(fname))}" alt="${esc(fname)}" />` : `<span>🎬 ${esc(fname.slice(-16))}</span>`}
          <button type="button" class="thumb-remove" data-remove-media="${idx}" title="移除">×</button>
        </div>`;
      })
      .join('');
  }

  document.getElementById('attachedMedia').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-media]');
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-remove-media'));
    appState.media.splice(idx, 1);
    renderAttachedMedia();
  });

  // 录入素材
  async function submitIdea(andGenerate) {
    const input = document.getElementById('ideaInput');
    const text = input.value.trim();
    if (!text) {
      toast('先扔一句大白话再保存呀');
      input.focus();
      return;
    }
    const btnAdd = document.getElementById('btnAdd');
    const btnGen = document.getElementById('btnAddAndGen');
    btnAdd.disabled = true;
    btnGen.disabled = true;
    try {
      const added = await api('POST', '/api/ideas', {
        idea: text,
        category: appState.category,
        style: appState.style,
        draft: document.getElementById('draftToggle').checked,
        media: appState.media,
      });
      input.value = '';
      appState.media = [];
      renderAttachedMedia();
      toast(`已入库：${added.idea.id}`);
      if (andGenerate && added.idea.status === 'pending') {
        toast(`正在用你刚录入的 ${added.idea.id} 调用 Codex 生成三版候选...`, 25000);
        await api('POST', '/api/prepare', { ideaId: added.idea.id });
        toast('三版候选好了，切到“选稿”挑一版吧！');
        await loadState();
        switchTab('review');
        return;
      }
      await loadState();
    } catch (err) {
      toast(`操作失败：${err.message}`, 4500);
    } finally {
      btnAdd.disabled = false;
      btnGen.disabled = false;
    }
  }

  async function triggerPrepare(btn, ideaId = null) {
    if (btn) btn.disabled = true;
    try {
      toast(
        ideaId
          ? `正在用你选中的 ${ideaId} 调用 Codex 生成三版候选...`
          : '正在调用 Codex 生成三版候选（绝不自动发帖）...',
        25000
      );
      const res = await api('POST', '/api/prepare', ideaId ? { ideaId } : {});
      if (res.status === 'prepared') {
        toast(`新候选就绪：${res.draft.draft_id}`);
        await loadState();
        switchTab('review');
      } else {
        toast(res.message || '当前暂无待生成的新素材');
      }
    } catch (err) {
      toast(`生成失败：${err.message}`, 4500);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById('btnAdd').addEventListener('click', () => submitIdea(false));
  document.getElementById('btnAddAndGen').addEventListener('click', () => submitIdea(true));
  document.getElementById('btnGenNext').addEventListener('click', function () { triggerPrepare(this); });
  document.getElementById('btnGenFromReview').addEventListener('click', function () {
    const selectedId = document.getElementById('pickIdeaSelect').value || null;
    triggerPrepare(this, selectedId);
  });
  document.getElementById('ideaInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitIdea(false);
    }
  });

  // 渲染最新录入 + 素材库（支持手动选中任意一条直接出三版 / 编辑 / 标星 / 删除）
  function renderIdeaRow(item, compact = false) {
    const mediaThumbs = Array.isArray(item.media) && item.media.length > 0
      ? `<div class="media-thumbs">${item.media
          .map((m) =>
            /\.(png|jpe?g|webp|gif)$/i.test(m)
              ? `<div class="thumb-item"><img src="${esc(mediaUrl(m))}" alt="${esc(m)}" /></div>`
              : `<div class="thumb-item">🎬 ${esc(m.slice(-14))}</div>`
          )
          .join('')}</div>`
      : '';
    return `<div class="idea-item" style="flex-direction:column;gap:8px;">
      <div style="width:100%;display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
        <div style="min-width:0;flex:1;">
          <div class="idea-meta">
            <strong>${esc(item.id)}</strong> · ${esc(item.category || '未分类')} / ${esc(item.style || '')} ·
            <code>${esc(item.status)}</code> · 已发 ${item.post_count || 0}/${item.max_recycles || 3}
          </div>
          <div class="idea-body">${esc(item.idea)}</div>
          ${compact ? '' : mediaThumbs}
        </div>
      </div>
      <div class="row" style="margin-top:0;gap:6px;">
        <button type="button" class="btn good sm" data-gen-idea-id="${esc(item.id)}">✨ 就写这条</button>
        ${
          compact
            ? ''
            : `<button type="button" class="btn sec sm" data-edit-idea-id="${esc(item.id)}">✏️ 编辑</button>
               <button type="button" class="star-btn ${item.starred ? 'starred' : ''}" data-star-id="${esc(item.id)}">${item.starred ? '★ 已标星' : '☆ 标星'}</button>
               <button type="button" class="btn bad sm" data-del-idea-id="${esc(item.id)}">${(item.post_count || 0) > 0 ? '归档' : '删除'}</button>`
        }
      </div>
    </div>`;
  }

  function renderPickIdeaDropdown() {
    const sel = document.getElementById('pickIdeaSelect');
    if (!sel) return;
    const prevVal = sel.value;
    const opts = ['<option value="">自动按优先级抽下一条</option>'];
    for (const item of appState.ideas.slice().reverse()) {
      const shortTxt = String(item.idea || '').replace(/\s+/g, ' ').slice(0, 22);
      opts.push(
        `<option value="${esc(item.id)}">${esc(item.id)} [${esc(item.status)}] ${esc(shortTxt)}...</option>`
      );
    }
    sel.innerHTML = opts.join('');
    if (prevVal && appState.ideas.some((i) => i.id === prevVal)) {
      sel.value = prevVal;
    }
  }

  function renderIdeas() {
    renderPickIdeaDropdown();
    const recentBox = document.getElementById('recentIdeasBox');
    const latest3 = appState.ideas.slice().reverse().slice(0, 3);
    recentBox.innerHTML = latest3.length
      ? latest3.map((i) => renderIdeaRow(i, true)).join('')
      : '<div class="muted">还没有素材，在上面扔第一句吧。</div>';

    const fullBox = document.getElementById('ideasContainer');
    const filtered = appState.ideas
      .slice()
      .reverse()
      .filter((i) => {
        if (appState.ideaFilter !== 'all' && i.status !== appState.ideaFilter) return false;
        if (appState.ideaSearch) {
          const hay = `${i.id} ${i.category || ''} ${i.style || ''} ${i.idea || ''}`.toLowerCase();
          if (!hay.includes(appState.ideaSearch)) return false;
        }
        return true;
      });
    fullBox.innerHTML = filtered.length
      ? filtered.map((i) => renderIdeaRow(i, false)).join('')
      : '<div class="muted">没有匹配的素材。</div>';
  }

  async function handleIdeaListClick(e) {
    const genBtn = e.target.closest('[data-gen-idea-id]');
    if (genBtn) {
      await triggerPrepare(genBtn, genBtn.getAttribute('data-gen-idea-id'));
      return;
    }
    const starBtn = e.target.closest('[data-star-id]');
    if (starBtn) {
      try {
        await api('POST', `/api/ideas/${encodeURIComponent(starBtn.getAttribute('data-star-id'))}/star`, {});
        await loadState();
      } catch (err) {
        toast(`标星失败：${err.message}`);
      }
      return;
    }
    const editBtn = e.target.closest('[data-edit-idea-id]');
    if (editBtn) {
      const id = editBtn.getAttribute('data-edit-idea-id');
      const item = appState.ideas.find((i) => i.id === id);
      if (!item) return;
      document.getElementById('editIdeaId').value = item.id;
      document.getElementById('editIdeaText').value = item.idea || '';
      document.getElementById('editIdeaCat').value = item.category || '踩坑避雷';
      document.getElementById('editIdeaStatus').value = item.status || 'pending';
      document.getElementById('editIdeaModal').hidden = false;
      return;
    }
    const delBtn = e.target.closest('[data-del-idea-id]');
    if (delBtn) {
      const id = delBtn.getAttribute('data-del-idea-id');
      if (!window.confirm(`确定删除/归档素材 ${id} 吗？`)) return;
      try {
        const res = await api('POST', `/api/ideas/${encodeURIComponent(id)}/delete`, {});
        toast(res.action === 'archived' ? `已归档素材 ${id}（保留历史）` : `已删除素材 ${id}`);
        await loadState();
      } catch (err) {
        toast(`操作失败：${err.message}`);
      }
    }
  }

  document.getElementById('ideasContainer').addEventListener('click', handleIdeaListClick);
  document.getElementById('recentIdeasBox').addEventListener('click', handleIdeaListClick);

  document.getElementById('btnEditIdeaCancel').addEventListener('click', () => {
    document.getElementById('editIdeaModal').hidden = true;
  });
  document.getElementById('editIdeaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editIdeaId').value;
    try {
      await api('POST', `/api/ideas/${encodeURIComponent(id)}/update`, {
        idea: document.getElementById('editIdeaText').value,
        category: document.getElementById('editIdeaCat').value,
        status: document.getElementById('editIdeaStatus').value,
      });
      document.getElementById('editIdeaModal').hidden = true;
      toast(`已保存素材 ${id}`);
      await loadState();
    } catch (err) {
      toast(`保存失败：${err.message}`, 4500);
    }
  });

  // 渲染候选审核列表
  function renderDrafts() {
    const box = document.getElementById('draftsContainer');
    const pendingCount = appState.drafts.filter(
      (d) => d.status === 'pending_review' || d.status === 'approved'
    ).length;

    const deskBadge = document.getElementById('navPendingDesk');
    const mobBadge = document.getElementById('navPendingMob');
    deskBadge.textContent = String(pendingCount);
    mobBadge.textContent = String(pendingCount);
    mobBadge.hidden = pendingCount === 0;

    const filtered = appState.drafts.filter((d) => {
      if (appState.draftFilter === 'active') {
        return d.status === 'pending_review' || d.status === 'approved';
      }
      if (appState.draftFilter === 'all') return true;
      return d.status === appState.draftFilter;
    });

    if (!filtered.length) {
      box.innerHTML = '<div class="card muted">当前筛选下没有草稿。可以去「⚡ 随手记」扔新想法并让 Codex 出三版。</div>';
      return;
    }

    box.innerHTML = filtered
      .map((d) => {
        const gem = d.gemini_review || null;
        const candsHtml = (d.candidates || [])
          .map((c) => {
            const sel = c.variant === d.selected_variant ? ' selected' : '';
            const warnTags = (c.banned_warnings || []).map((w) => `套话:${w.phrase}`).join(' ');
            const isGemPick = gem && gem.ok && gem.recommended_variant === c.variant;
            const noteObj =
              gem && Array.isArray(gem.variant_notes)
                ? gem.variant_notes.find((vn) => vn.variant === c.variant)
                : null;
            return `<div class="cand${sel}" data-action="select" data-id="${esc(d.draft_id)}" data-variant="${esc(c.variant)}">
              <div class="ctop">
                <strong>${esc(c.label || c.variant)} · ${esc(c.hook || '')}${isGemPick ? '<span class="cand-rec-tag">💎 Gemini推荐</span>' : ''}</strong>
                <span>${c.weighted_length || 0}/280</span>
              </div>
              <div class="cbody">${esc(c.text)}</div>
              ${noteObj ? `<div class="muted" style="margin-top:6px;color:#9bd6ff;font-size:11.5px;">💎 ${noteObj.score ? `${noteObj.score}/10 · ` : ''}${esc(noteObj.comment)}</div>` : ''}
              ${warnTags ? `<div class="muted" style="margin-top:6px;color:#ffd400;font-size:11px;">⚠ ${esc(warnTags)}</div>` : ''}
            </div>`;
          })
          .join('');

        const geminiPanelHtml = gem && gem.ok
          ? `<div class="gemini-box">
              <div class="ghead">
                <span>💎 Gemini 交叉审稿（${esc(gem.reviewer || 'gemini')}）</span>
                <span>${gem.pass ? '✅ 通过' : '⚠ 有风险'} · 推荐：${esc(gem.recommended_variant || '未指定')}</span>
              </div>
              <div>${esc(gem.verdict || '')}</div>
              ${Array.isArray(gem.risks) && gem.risks.length ? `<ul style="margin:6px 0 0 18px;padding:0;color:#ff9ba2;">${gem.risks.map((r) => `<li>[${esc(r.type || '风险')}] ${esc(r.detail || '')}</li>`).join('')}</ul>` : ''}
              ${Array.isArray(gem.suggestions) && gem.suggestions.length ? `<ul style="margin:6px 0 0 18px;padding:0;color:#c7d4e0;">${gem.suggestions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
            </div>`
          : '';

        const curLen = weightedLen(d.final_text);
        const pct = Math.min(100, Math.round((curLen / 280) * 100));
        const over = curLen > 280;
        const canPublish = d.status === 'approved' && !d.is_sandbox;
        const notes = (d.review_notes || [])
          .map((n) => `<li>${esc(n)}</li>`)
          .join('');

        return `<article class="draft-box" data-draft="${esc(d.draft_id)}">
          <div class="draft-head">
            <div>
              <strong>${esc(d.draft_id)}</strong> · 观点 <code>${esc(d.idea_id)}</code> · ${esc(d.category || '未分类')} · ${esc(d.mode)}
            </div>
            <span class="status-pill ${esc(d.status)}">${esc(d.status)}${d.recorded_tweet_id ? ` · ${esc(d.recorded_tweet_id)}` : ''}</span>
          </div>
          <div class="cand-grid">${candsHtml}</div>
          <div class="len-bar-wrap">
            <span>手改正文（改动已批准稿会自动重置批准状态）</span>
            <div style="display:flex;align-items:center;gap:8px;">
              <div class="len-meter${over ? ' over' : ''}"><span style="width:${pct}%"></span></div>
              <strong><span class="len-counter">${curLen}</span>/280</strong>
            </div>
          </div>
          <textarea class="draft-editor" rows="4">${esc(d.final_text)}</textarea>
          ${geminiPanelHtml}
          ${notes ? `<ul class="muted" style="margin:8px 0 0 18px;padding:0;font-size:12px;">${notes}</ul>` : ''}
          <div class="row draft-actions">
            <button type="button" class="btn good sm" data-action="approve" data-id="${esc(d.draft_id)}">✓ 批准并锁哈希</button>
            <button type="button" class="btn primary sm" data-action="copy" data-id="${esc(d.draft_id)}">📋 复制去 X 发</button>
            <button type="button" class="btn sec sm" data-action="gemini-review" data-id="${esc(d.draft_id)}">💎 让 Gemini 审稿</button>
            <button type="button" class="btn warn sm" data-action="publish" data-id="${esc(d.draft_id)}" ${canPublish ? '' : 'disabled'}>🚀 X API 发此条</button>
            <button type="button" class="btn sec sm" data-action="save-edit" data-id="${esc(d.draft_id)}">保存手改</button>
            <button type="button" class="btn sec sm" data-action="learn" data-id="${esc(d.draft_id)}">★ 记为我的文风</button>
            <button type="button" class="btn bad sm" data-action="reject" data-id="${esc(d.draft_id)}">退回</button>
          </div>
        </article>`;
      })
      .join('');
  }

  document.getElementById('draftsContainer').addEventListener('input', (e) => {
    if (!e.target.classList.contains('draft-editor')) return;
    const box = e.target.closest('.draft-box');
    const len = weightedLen(e.target.value);
    box.querySelector('.len-counter').textContent = String(len);
    const meter = box.querySelector('.len-meter');
    meter.classList.toggle('over', len > 280);
    meter.firstElementChild.style.width = `${Math.min(100, Math.round((len / 280) * 100))}%`;
  });

  document.getElementById('draftsContainer').addEventListener('click', async (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.getAttribute('data-action');
    const id = el.getAttribute('data-id');
    const box = el.closest('.draft-box');
    const editorText = box ? box.querySelector('.draft-editor').value : '';

    try {
      if (action === 'select') {
        await api('POST', `/api/drafts/${encodeURIComponent(id)}/select`, {
          variant: el.getAttribute('data-variant'),
        });
        toast('已切换候选版本');
        await loadState();
      } else if (action === 'save-edit') {
        await api('POST', `/api/drafts/${encodeURIComponent(id)}/edit`, { text: editorText });
        toast('已保存手改（如原已批准请重新点批准）');
        await loadState();
      } else if (action === 'approve') {
        await api('POST', `/api/drafts/${encodeURIComponent(id)}/edit`, { text: editorText });
        await api('POST', `/api/drafts/${encodeURIComponent(id)}/approve`, {});
        toast('已批准并锁定哈希！可复制手动发，或点“X API 发此条”');
        await loadState();
      } else if (action === 'copy') {
        await copyTextSafe(editorText);
        toast('正文已复制！切去 X App 粘贴就能发');
      } else if (action === 'learn') {
        const res = await api('POST', `/api/drafts/${encodeURIComponent(id)}/learn-style`, {});
        toast(res.added ? '已加入本人认可文风样例库！' : '文风库里已有相同句子');
      } else if (action === 'gemini-review') {
        el.disabled = true;
        toast('正在调用 Gemini 交叉审核 GPT 稿件...', 15000);
        try {
          const revRes = await api('POST', `/api/drafts/${encodeURIComponent(id)}/gemini-review`, {});
          toast(`Gemini 审稿完成！推荐：${revRes.review.recommended_variant || '见卡片'}`);
          await loadState();
        } finally {
          el.disabled = false;
        }
      } else if (action === 'reject') {
        await api('POST', `/api/drafts/${encodeURIComponent(id)}/reject`, { reason: '工作台退回' });
        toast('已退回草稿');
        await loadState();
      } else if (action === 'publish') {
        const pre = await api('POST', `/api/drafts/${encodeURIComponent(id)}/publish`, { confirm: false });
        const ok = window.confirm(
          `确认通过 X API v2 发布这条你挑中并批准的稿件？\n\n预估费用: $${pre.estimatedCostUsd.toFixed(3)}\n加权字数: ${pre.weightedLength}/280\n\n${pre.text}`
        );
        if (!ok) return;
        const pub = await api('POST', `/api/drafts/${encodeURIComponent(id)}/publish`, { confirm: true });
        toast(`发布成功！Tweet ID: ${pub.tweetId}`, 6000);
        await loadState();
      }
    } catch (err) {
      toast(`操作失败：${err.message}`, 4500);
    }
  });

  // 高流量爆款拆解与自动经验吸收
  function renderViralStudyCard(study, insight = null) {
    const a = study.analysis || {};
    const statusText = insight
      ? (insight.status === 'approved' ? '✅ 已自动生效（下轮写稿直接引用）' : '📝 已存为待审候选')
      : '';
    const metricsTags = [
      study.metrics && study.metrics.impressions !== null ? `曝光 ${study.metrics.impressions}` : '',
      study.metrics && study.metrics.bookmarks !== null ? `收藏 ${study.metrics.bookmarks}` : '',
    ].filter(Boolean).join(' · ');

    return `<div class="viral-result-card">
      <div class="draft-head" style="margin-bottom:8px;">
        <strong>🔥 拆解完成（${esc(study.category)} · ${esc(study.engine)}）${metricsTags ? ` · ${esc(metricsTags)}` : ''}</strong>
        ${statusText ? `<span class="status-pill approved">${esc(statusText)}</span>` : ''}
      </div>
      <div><strong>开头钩子：</strong>${esc(a.hook_pattern)}</div>
      <div style="margin-top:4px;"><strong>结构公式：</strong>${esc(a.structure_formula)}</div>
      <div style="margin-top:4px;"><strong>传播诱因：</strong>${esc(a.share_trigger)}</div>
      <div style="margin-top:6px;color:#7cf2c8;"><strong>💡 已吸取写作经验：</strong>${esc(a.transferable_rule)}</div>
      ${a.adapted_angle_for_echo ? `<div style="margin-top:4px;" class="muted"><strong>ECHO 灵感示范：</strong>${esc(a.adapted_angle_for_echo)}</div>` : ''}
      ${a.caveat ? `<div style="margin-top:4px;color:#ffd400;font-size:12px;">⚠ 避坑提醒：${esc(a.caveat)}</div>` : ''}
    </div>`;
  }

  async function loadViralStudies() {
    const box = document.getElementById('viralStudiesBox');
    try {
      const res = await api('GET', '/api/viral/studies');
      const list = res.studies || [];
      if (!list.length) {
        box.innerHTML = '<div class="muted">还没有拆解过爆款帖。上面贴一条 X 链接或高流量正文试试！</div>';
        return;
      }
      box.innerHTML = list
        .slice(0, 8)
        .map((s) => {
          const a = s.analysis || {};
          return `<div class="viral-study-item">
            <div class="idea-meta">
              <strong>${esc(s.id)}</strong> · ${esc(s.category)} · ${esc(s.engine)}
              ${s.source_url ? ` · <a href="${esc(s.source_url)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">原帖链接</a>` : ''}
            </div>
            <div style="color:#e7e9ea;margin-bottom:3px;"><strong>经验：</strong>${esc(a.transferable_rule || '')}</div>
            <div class="muted">钩子：${esc(a.hook_pattern || '')} ｜ 结构：${esc(a.structure_formula || '')}</div>
          </div>`;
        })
        .join('');
    } catch (err) {
      box.innerHTML = `<div class="muted">加载拆解库失败：${esc(err.message)}</div>`;
    }
  }

  document.getElementById('btnViralAnalyze').addEventListener('click', async function () {
    const url = document.getElementById('viralUrlInput').value.trim();
    const text = document.getElementById('viralTextInput').value.trim();
    if (!url && !text) {
      toast('请至少填一个 X 帖子链接，或粘贴高流量正文');
      return;
    }
    const btn = this;
    btn.disabled = true;
    try {
      toast(url && !text ? '正在拉取 X 链接并调用 Gemini 拆解爆款...' : '正在拆解高流量帖子并提炼经验...', 20000);
      const res = await api('POST', '/api/viral/analyze', {
        url,
        text,
        category: document.getElementById('viralCategory').value,
        impressions: document.getElementById('viralImpressions').value,
        bookmarks: document.getElementById('viralBookmarks').value,
        autoApprove: document.getElementById('viralAutoApprove').checked,
      });
      document.getElementById('viralLatestResult').innerHTML = renderViralStudyCard(res.study, res.insight);
      document.getElementById('viralUrlInput').value = '';
      document.getElementById('viralTextInput').value = '';
      toast(res.autoApproved ? '爆款拆解完成，经验已自动生效！' : '爆款拆解完成，已存为待审经验');
      await loadViralStudies();
      await loadAnalytics();
    } catch (err) {
      toast(`拆解失败：${err.message}`, 5500);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnViralMineOwn').addEventListener('click', async function () {
    const btn = this;
    btn.disabled = true;
    try {
      toast('正在扫描高流量帖子并自动提炼经验...', 20000);
      const res = await api('POST', '/api/viral/mine-own', {
        limit: 3,
        autoApprove: document.getElementById('viralAutoApprove').checked,
      });
      if (res.analyzedCount === 0) {
        toast(res.message || '当前暂无新的高流量帖子可拆解');
      } else {
        const latest = res.results[0];
        if (latest) {
          document.getElementById('viralLatestResult').innerHTML = renderViralStudyCard(latest.study, latest.insight);
        }
        toast(`已拆解 ${res.analyzedCount} 条高流量帖并写入经验库！`);
        await loadViralStudies();
        await loadAnalytics();
      }
    } catch (err) {
      toast(`扫描失败：${err.message}`, 5000);
    } finally {
      btn.disabled = false;
    }
  });

  // M3 深度分析：跨周期验证 + 已批准经验体检 + 个人风格偏好 + 下周选题建议
  async function loadM3Intelligence() {
    const box = document.getElementById('m3Container');
    try {
      const res = await api('GET', '/api/analytics/m3');
      const m3 = res.m3;
      const cp = m3.cross_period || {};
      const sp = m3.style_profile || {};
      const tr = m3.topic_recommendations || {};

      const cpRows = (cp.by_category || [])
        .map(
          (r) => `<tr>
          <td>${esc(r.label)}</td>
          <td><span class="status-pill ${r.status === '新晋上升' || r.status === '持续有效' ? 'approved' : r.status === '衰减警惕' ? 'needs_revision' : 'pending_review'}">${esc(r.status)}</span></td>
          <td>${r.previous.median_impressions ?? '—'} (n=${r.previous.n})</td>
          <td>${r.recent.median_impressions ?? '—'} (n=${r.recent.n})</td>
          <td>${r.previous.bookmarks_per_1000 ?? '—'} → ${r.recent.bookmarks_per_1000 ?? '—'}</td>
        </tr>`
        )
        .join('');

      const insCheckHtml = (m3.insight_reviews || []).length
        ? m3.insight_reviews
            .map(
              (ir) => `<div class="insight-item">
            <div class="draft-head" style="margin-bottom:4px;">
              <strong>${esc(ir.id)} · ${esc(ir.scope)}</strong>
              <span class="status-pill ${ir.recommendation === '建议继续保留' ? 'approved' : ir.recommendation === '建议复核或撤销' ? 'needs_revision' : 'pending_review'}">${esc(ir.recommendation)}</span>
            </div>
            <div style="font-size:13px;">${esc(ir.hypothesis)}</div>
            <div class="muted" style="font-size:12px;margin-top:4px;">
              批准前(n=${ir.before.n}) 曝光中位 ${ir.before.median_impressions ?? '—'} / 收藏 ${ir.before.bookmarks_per_1000 ?? '—'} →
              批准后(n=${ir.after.n}) 曝光中位 ${ir.after.median_impressions ?? '—'} / 收藏 ${ir.after.bookmarks_per_1000 ?? '—'}
              ${ir.tradeoff ? ` ｜ ⚠ ${esc(ir.tradeoff)}` : ''}
            </div>
          </div>`
            )
            .join('')
        : '<div class="muted">暂无已批准经验进入跨期体检。</div>';

      const styleListHtml = (sp.suggestions || [])
        .map((s) => `<li style="margin-bottom:4px;">${esc(s)}</li>`)
        .join('');

      const topicQueueHtml = (tr.recommended_queue || []).length
        ? tr.recommended_queue
            .map(
              (q, idx) => `<div class="viral-study-item">
            <div class="idea-meta"><strong>#${idx + 1} ${esc(q.idea_id)}</strong> · ${esc(q.category)} · 推荐分 ${q.score} · 建议时段 ${esc(q.suggested_slot)}</div>
            <div style="margin:2px 0;">${esc(q.idea_preview)}</div>
            <div class="muted" style="font-size:12px;">推荐依据：${esc(q.reasons.join('；'))}</div>
          </div>`
            )
            .join('')
        : '<div class="muted">素材库暂无待发或已满冷却期的候选观点。</div>';

      const exp = tr.experiment_proposal || {};

      box.innerHTML = `
        <div class="card">
          <div class="card-head">
            <h2>🧠 M3 跨周期验证 &amp; 趋势体检</h2>
            <span class="status-pill ${m3.source === 'sandbox' ? 'pending_review' : 'approved'}">${m3.source === 'sandbox' ? '沙盒示例' : '正式数据'} · 前${cp.previous_count || 0}条 vs 近${cp.recent_count || 0}条</span>
          </div>
          <div class="table-scroll">
            <table>
              <thead><tr><th>分类</th><th>跨期结论</th><th>前期中位(n)</th><th>近期中位(n)</th><th>收藏/千曝变化</th></tr></thead>
              <tbody>${cpRows || '<tr><td colspan="5">样本不足，需至少 4 条合格 48h 帖才做跨期对照</td></tr>'}</tbody>
            </table>
          </div>
          <h3 style="margin:14px 0 8px;font-size:14.5px;">已批准经验真实效果复核</h3>
          ${insCheckHtml}
        </div>

        <div class="card">
          <h2>🎭 个人风格偏好画像（自动分析，绝不擅自改人设）</h2>
          <div class="muted" style="margin-bottom:8px;">
            正式选稿 ${sp.total_formal_drafts || 0} 份（原味 ${sp.variant_counts ? sp.variant_counts.original : 0} / 吐槽 ${sp.variant_counts ? sp.variant_counts.banter : 0} / 技术 ${sp.variant_counts ? sp.variant_counts.technical : 0}）｜ 文风样例 ${sp.approved_examples_count || 0} 条
          </div>
          <ul style="margin:0 0 0 18px;padding:0;font-size:13.5px;">${styleListHtml}</ul>
        </div>

        <div class="card">
          <h2>🎯 下周优先选题与实验建议（作者保留最终决定权）</h2>
          ${topicQueueHtml}
          <div class="insight-item" style="margin-top:12px;">
            <div style="font-weight:700;margin-bottom:4px;">🧪 建议单变量实验（${esc(exp.category || '开发实录')}）</div>
            <div class="muted">变量：${esc(exp.variable)} ｜ A组：${esc(exp.arm_a)} vs B组：${esc(exp.arm_b)} ｜ 主指标：<code>${esc(exp.primary_metric)}</code>（每组 ${exp.sample_goal_per_arm || 10} 条，${exp.review_after_days || 28} 天复盘）</div>
          </div>
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div class="card muted">加载 M3 分析失败：${esc(err.message)}</div>`;
    }
  }

  // 复盘看板与经验审批
  async function loadAnalytics() {
    const box = document.getElementById('analyticsContainer');
    try {
      const res = await api('GET', '/api/analytics/summary');
      appState.analytics = res;
      const r = res.report;
      const cats = r.category_summaries || [];
      const insights = res.insights || [];

      const catRows = cats
        .map((c) => {
          const ci = c.wilson_lower !== null
            ? `${(c.wilson_lower * 100).toFixed(1)}% ~ ${(c.wilson_upper * 100).toFixed(1)}%`
            : '数据不足';
          const bm = c.bookmarks_per_1000 && c.bookmarks_per_1000.value !== null
            ? `${c.bookmarks_per_1000.value} (${c.bookmarks_per_1000.valid_n})`
            : '无数据';
          const fl = c.follows_per_1000 && c.follows_per_1000.value !== null
            ? `${c.follows_per_1000.value}`
            : '无数据';
          return `<tr>
            <td>${esc(c.group)}</td>
            <td>${c.baselined_n}</td>
            <td>${c.breakouts}</td>
            <td>${c.breakout_rate !== null ? `${(c.breakout_rate * 100).toFixed(1)}%` : '—'}</td>
            <td>${esc(ci)}</td>
            <td>${c.median_impressions ?? '—'}</td>
            <td>${esc(bm)}</td>
            <td>${esc(fl)}</td>
          </tr>`;
        })
        .join('');

      const insightHtml = insights.length
        ? insights
            .map((ins) => `<div class="insight-item">
              <div class="draft-head" style="margin-bottom:6px;">
                <strong>${esc(ins.id)} · ${esc(ins.scope)}（样本 n=${ins.sample_size}）</strong>
                <span class="status-pill ${ins.status === 'approved' ? 'approved' : ins.status === 'revoked' ? 'needs_revision' : 'pending_review'}">${esc(ins.status)}</span>
              </div>
              <div style="font-size:13.5px;">${esc(ins.hypothesis)}</div>
              <div class="row" style="margin-top:8px;">
                ${ins.status !== 'approved' && !ins.is_sandbox ? `<button type="button" class="btn good sm" data-ins-act="approve" data-ins-id="${esc(ins.id)}">批准生效</button>` : ''}
                ${ins.status === 'approved' ? `<button type="button" class="btn bad sm" data-ins-act="revoke" data-ins-id="${esc(ins.id)}">撤销</button>` : ''}
                ${ins.is_sandbox ? `<span class="muted">沙盒示例经验不可批准进正式提示词</span>` : ''}
              </div>
            </div>`)
            .join('')
        : '<div class="muted">暂无待审或已批准经验。导入真实 CSV 数据并跑周报后会自动生成候选。</div>';

      box.innerHTML = `
        <div class="card compact">
          <div class="card-head">
            <h2>📊 运营复盘概览（${esc(r.report_week)}）</h2>
            <span class="status-pill ${res.source === 'sandbox' ? 'pending_review' : 'approved'}">${res.source === 'sandbox' ? '沙盒示例数据' : '正式真实数据'}</span>
          </div>
          <div class="muted">截至时间：${esc(r.as_of_beijing)} ｜ ${esc(r.coverage.note)}</div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card"><div class="klabel">近 28 天合格帖</div><div class="kval">${r.all_period_posts.length}</div></div>
          <div class="kpi-card"><div class="klabel">48h 曝光中位数</div><div class="kval">${r.overall.median_impressions ?? '无数据'}</div></div>
          <div class="kpi-card"><div class="klabel">每千曝光收藏</div><div class="kval">${r.overall.bookmarks_per_1000.value ?? '无数据'}</div></div>
          <div class="kpi-card"><div class="klabel">每千曝光关注</div><div class="kval">${r.overall.follows_per_1000.value ?? '无数据'}</div></div>
        </div>

        <div class="card">
          <h2>分类爆款率与 Wilson 95% 区间</h2>
          <div class="table-scroll">
            <table>
              <thead><tr><th>分类</th><th>样本</th><th>爆款</th><th>爆款率</th><th>95% 区间</th><th>曝光中位</th><th>收藏/千曝</th><th>关注/千曝</th></tr></thead>
              <tbody>${catRows || '<tr><td colspan="8">暂无足够数据</td></tr>'}</tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <h2>💡 经验候选与审批（仅批准后才注入同分类写作）</h2>
          ${insightHtml}
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div class="card muted">加载复盘失败：${esc(err.message)}</div>`;
    }
  }

  document.getElementById('analyticsContainer').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ins-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-ins-act');
    const id = btn.getAttribute('data-ins-id');
    try {
      await api('POST', `/api/insights/${encodeURIComponent(id)}/${act}`, {
        reason: '在工作台手动撤销',
      });
      toast(act === 'approve' ? '经验已批准生效！' : '经验已撤销');
      await loadAnalytics();
    } catch (err) {
      toast(`操作失败：${err.message}`, 4500);
    }
  });

  // 账号密码登录 / 首次初始化提交
  document.getElementById('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('authError');
    errEl.hidden = true;
    const username = document.getElementById('authUsername').value.trim();
    const password = document.getElementById('authPassword').value;
    const endpoint = appState.authMode === 'setup' ? '/api/auth/setup' : '/api/auth/login';
    try {
      await api('POST', endpoint, { username, password });
      document.getElementById('authPassword').value = '';
      document.getElementById('authModal').hidden = true;
      toast(appState.authMode === 'setup' ? '账号创建成功，已登录（30天免重登）' : `欢迎回来，${username}`);
      await loadState();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  document.getElementById('btnLogout').addEventListener('click', async () => {
    await api('POST', '/api/auth/logout', {});
    toast('已退出登录');
    await bootstrapAuth();
  });

  document.getElementById('btnLanInfo').addEventListener('click', () => {
    const modal = document.getElementById('lanModal');
    const box = document.getElementById('lanLinksBox');
    const items = [];
    if (appState.remoteInfo && appState.remoteInfo.enabled && appState.remoteInfo.url) {
      items.push({ label: `🌐 外网手机直连 (${appState.remoteInfo.provider})`, url: appState.remoteInfo.url });
    }
    for (const u of (appState.lanInfo && appState.lanInfo.urls) || []) {
      items.push({ label: '📶 同一 Wi-Fi 局域网', url: u });
    }
    box.innerHTML = items.length
      ? items
          .map(
            (it) => `<div class="lan-url-row"><div><div class="muted" style="font-size:11px;">${esc(it.label)}</div><span>${esc(it.url)}</span></div><button type="button" class="btn sec sm" data-copy-lan="${esc(it.url)}">复制</button></div>`
          )
          .join('')
      : '<div class="muted">暂无可用远程或局域网地址</div>';
    modal.hidden = false;
  });

  document.getElementById('lanLinksBox').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy-lan]');
    if (!btn) return;
    try {
      await copyTextSafe(btn.getAttribute('data-copy-lan'));
      toast('手机访问地址已复制！发给手机点开用账号密码登录即可');
    } catch (err) {
      toast(err.message);
    }
  });

  document.getElementById('btnLanClose').addEventListener('click', () => {
    document.getElementById('lanModal').hidden = true;
  });

  document.getElementById('btnRefreshAll').addEventListener('click', async () => {
    await loadState();
    if (appState.activeTab === 'analytics') {
      await loadViralStudies();
      await loadM3Intelligence();
      await loadAnalytics();
    }
    toast('已刷新');
  });

  async function loadState() {
    try {
      const data = await api('GET', '/api/state');
      appState.ideas = data.ideas || [];
      appState.drafts = data.drafts || [];
      appState.lanInfo = data.lan || null;
      appState.remoteInfo = data.remote || null;
      appState.authRequired = Boolean(data.authRequired);
      appState.username = data.username || null;
      appState.geminiConfigured = Boolean(data.geminiConfigured);
      document.getElementById('modeBadge').textContent =
        `${data.provider}${data.geminiConfigured ? ' + Gemini审稿' : ''} ｜ 只发你挑的`;
      document.getElementById('btnLanInfo').hidden =
        !(data.lan && data.lan.enabled) && !(data.remote && data.remote.enabled);
      document.getElementById('btnLogout').hidden = !data.authRequired;
      renderIdeas();
      renderDrafts();
    } catch (err) {
      if (!err.message.includes('登录')) {
        toast(`加载失败：${err.message}`, 4500);
      }
    }
  }

  async function bootstrapAuth() {
    try {
      const st = await api('GET', '/api/auth/status');
      if (st.authRequired && !st.authenticated) {
        showAuthModal(st.needsSetup === true);
        return;
      }
      await loadState();
    } catch (err) {
      toast(`初始化失败：${err.message}`, 4500);
    }
  }

  bootstrapAuth();
})();
