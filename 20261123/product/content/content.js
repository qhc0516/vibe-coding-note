// 公众号图文导入助手 —— 内容脚本（自研版 v0.2）
// 零第三方依赖、零构建；不依赖壹伴等任何插件。
// 一期范围：识别公众号链接 -> 按队列顺序抓取正文章 -> 写入图文草稿 -> 填标题 -> 保存草稿。
// 硬约束：绝不点击「发布 / 群发 / 定时群发 / 预览」。
(() => {
  'use strict';
  if (window.__MPI_MOUNTED__) return;
  window.__MPI_MOUNTED__ = true;

  const STORE_KEY = 'mpi_queue_v1';
  const MAX_LINKS = 20;
  const LINK_RE = /^https?:\/\/mp\.weixin\.qq\.com\/s(\/|\?|$)/i;
  const STATUS_TEXT = { idle: '待处理', fetching: '抓取中', inserting: '写入中', ok: '成功', fail: '失败' };
  const SAVE_LABELS = ['保存为草稿', '保存'];
  const FORBIDDEN = /群发|发布|发表|定时|预览|删除/;

  const state = { items: [], collapsed: false, pos: null };
  let busy = false;
  let refs = {};
  let host = null;
  let root = null;

  // ---------------- 基础工具 ----------------
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shorten = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
  const textLen = (el) => ((el.innerText || el.textContent || '') + '').length;

  function htmlToText(html) {
    const box = document.createElement('div');
    box.innerHTML = html;
    return (box.textContent || '').replace(/\s+/g, ' ').trim();
  }

  async function waitState(fn, timeout) {
    const step = 100;
    let waited = 0;
    while (waited <= timeout) {
      const v = fn();
      if (v) return v;
      await sleep(step);
      waited += step;
    }
    return fn();
  }

  // ---------------- 面板骨架 ----------------
  const TEMPLATE = `
    <div class="mpi-panel" id="panel">
      <div class="mpi-head">
        <span class="mpi-title">图文导入助手</span>
        <span class="mpi-badge" id="env">检测中…</span>
        <button class="mpi-icon" id="collapse" title="收起 / 展开">—</button>
      </div>
      <div class="mpi-body">
        <div class="mpi-row">
          <button class="mpi-btn mpi-primary" id="newDraft">新建图文草稿</button>
        </div>
        <textarea class="mpi-input" id="input" placeholder="粘贴公众号文章链接，每行一条；顺序即导入顺序"></textarea>
        <div class="mpi-row">
          <button class="mpi-btn" id="addLinks">加入队列</button>
        </div>
        <div class="mpi-meta">
          <span id="count">0 条链接</span>
          <button class="mpi-link" id="clear">清空队列</button>
        </div>
        <div class="mpi-list" id="list"></div>
        <div class="mpi-row">
          <button class="mpi-btn mpi-primary" id="run">抓取并导入</button>
        </div>
        <div class="mpi-row">
          <button class="mpi-btn" id="copy">复制合并内容</button>
          <button class="mpi-btn" id="save">保存草稿</button>
        </div>
        <div class="mpi-log" id="log"></div>
        <div class="mpi-tip">仅做链接内容导入：不清洗、不套模板、不设封面。所有操作只到草稿，不会发布。</div>
      </div>
    </div>`;

  function buildPanel() {
    host = document.createElement('div');
    host.id = 'mpi-host';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + window.__MPI_CSS__ + '</style>' + TEMPLATE;
    document.documentElement.appendChild(host);

    const $ = (id) => root.getElementById(id);
    refs = {
      panel: $('panel'),
      env: $('env'),
      collapse: $('collapse'),
      input: $('input'),
      list: $('list'),
      count: $('count'),
      log: $('log'),
      btn: {
        newDraft: $('newDraft'),
        addLinks: $('addLinks'),
        clear: $('clear'),
        run: $('run'),
        copy: $('copy'),
        save: $('save'),
      },
    };
  }

  function bindEvents() {
    refs.collapse.addEventListener('click', toggleCollapse);
    refs.btn.newDraft.addEventListener('click', createDraft);
    refs.btn.addLinks.addEventListener('click', addLinks);
    refs.btn.clear.addEventListener('click', clearQueue);
    refs.btn.run.addEventListener('click', run);
    refs.btn.copy.addEventListener('click', copyAll);
    refs.btn.save.addEventListener('click', saveDraft);
    refs.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        addLinks();
      }
    });

    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'mpi:toggle') toggleCollapse();
    });

    enableDrag();
    window.addEventListener('resize', () => {
      if (state.pos) applyPos();
    });
  }

  // ---------------- 状态持久化 ----------------
  function persist() {
    const data = {
      items: state.items.map(({ html, ...rest }) => rest),
      collapsed: state.collapsed,
      pos: state.pos,
    };
    try {
      chrome.storage.local.set({ [STORE_KEY]: data });
    } catch (e) {
      log('本地保存失败：' + e.message);
    }
  }

  function restore() {
    try {
      chrome.storage.local.get(STORE_KEY, (res) => {
        const d = res && res[STORE_KEY];
        if (d) {
          state.items = Array.isArray(d.items) ? d.items : [];
          state.collapsed = !!d.collapsed;
          if (d.pos && typeof d.pos.x === 'number' && typeof d.pos.y === 'number') state.pos = d.pos;
        }
        render();
        applyCollapse();
        applyPos();
        updateEnv();
      });
    } catch (e) {
      render();
      updateEnv();
    }
  }

  // ---------------- 渲染 ----------------
  function render() {
    refs.count.textContent = state.items.length + ' 条链接';
    refs.list.textContent = '';

    state.items.forEach((it, i) => {
      const row = document.createElement('div');
      row.className = 'mpi-item';

      const idx = document.createElement('span');
      idx.className = 'mpi-idx';
      idx.textContent = String(i + 1);

      const label = document.createElement('div');
      label.className = 'mpi-label';

      const name = document.createElement('div');
      name.className = 'mpi-name';
      name.textContent = it.title || shorten(it.url, 46);
      name.title = it.url;
      label.appendChild(name);

      if (it.title) {
        const sub = document.createElement('div');
        sub.className = 'mpi-sub';
        sub.textContent = shorten(it.url, 52);
        label.appendChild(sub);
      }
      if (it.error) {
        const err = document.createElement('div');
        err.className = 'mpi-err';
        err.textContent = it.error;
        label.appendChild(err);
      }

      const status = document.createElement('span');
      status.className = 'mpi-status ' + (it.status || 'idle');
      status.textContent = STATUS_TEXT[it.status || 'idle'] || '';

      const ops = document.createElement('div');
      ops.className = 'mpi-ops';
      ops.appendChild(opBtn('↑', '上移', () => moveItem(i, -1)));
      ops.appendChild(opBtn('↓', '下移', () => moveItem(i, 1)));
      ops.appendChild(opBtn('✕', '删除', () => removeItem(i), true));

      row.append(idx, label, status, ops);
      refs.list.appendChild(row);
    });
  }

  function opBtn(text, title, onClick, danger) {
    const b = document.createElement('button');
    b.className = 'mpi-op' + (danger ? ' mpi-del' : '');
    b.textContent = text;
    b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function log(msg) {
    if (!refs.log) return;
    const line = document.createElement('div');
    line.textContent = '[' + new Date().toTimeString().slice(0, 8) + '] ' + msg;
    refs.log.appendChild(line);
    while (refs.log.childElementCount > 200) refs.log.removeChild(refs.log.firstChild);
    refs.log.scrollTop = refs.log.scrollHeight;
  }

  function setBusy(v) {
    busy = v;
    Object.values(refs.btn).forEach((b) => {
      if (b) b.disabled = v;
    });
  }

  function toggleCollapse() {
    state.collapsed = !state.collapsed;
    applyCollapse();
    persist();
  }

  function applyCollapse() {
    refs.panel.classList.toggle('collapsed', state.collapsed);
    refs.collapse.textContent = state.collapsed ? '+' : '—';
  }

  // ---------------- 面板拖拽 ----------------
  function clampPos(x, y, w, h) {
    const m = 8;
    const maxX = Math.max(m, window.innerWidth - w - m);
    const maxY = Math.max(m, window.innerHeight - h - m);
    return {
      x: Math.min(Math.max(x, m), maxX),
      y: Math.min(Math.max(y, m), maxY),
    };
  }

  function placePanel(x, y) {
    const rect = refs.panel.getBoundingClientRect();
    const p = clampPos(x, y, rect.width, rect.height);
    refs.panel.style.right = 'auto';
    refs.panel.style.left = p.x + 'px';
    refs.panel.style.top = p.y + 'px';
    state.pos = p;
  }

  function applyPos() {
    if (!state.pos) return;
    placePanel(state.pos.x, state.pos.y);
  }

  function enableDrag() {
    const head = root.querySelector('.mpi-head');
    if (!head) return;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originX = 0;
    let originY = 0;

    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest && e.target.closest('button')) return;
      const rect = refs.panel.getBoundingClientRect();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      originX = rect.left;
      originY = rect.top;
      refs.panel.classList.add('dragging');
      try {
        head.setPointerCapture(e.pointerId);
      } catch (err) {
        /* 忽略 */
      }
      e.preventDefault();
    });

    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      placePanel(originX + e.clientX - startX, originY + e.clientY - startY);
    });

    const stop = (e) => {
      if (!dragging) return;
      dragging = false;
      refs.panel.classList.remove('dragging');
      try {
        head.releasePointerCapture(e.pointerId);
      } catch (err) {
        /* 忽略 */
      }
      persist();
    };
    head.addEventListener('pointerup', stop);
    head.addEventListener('pointercancel', stop);
  }

  function setBadge(text, kind) {
    refs.env.textContent = text;
    refs.env.className = 'mpi-badge' + (kind ? ' ' + kind : '');
  }

  function isLoginPage() {
    try {
      if (document.querySelector('.login__container, .login_frame, #js_login, .login-box')) return true;
    } catch (e) {
      /* 忽略 */
    }
    return /登录|login/i.test(document.title || '');
  }

  function updateEnv() {
    if (!refs.env) return;
    if (findEditor()) return setBadge('编辑器已就绪', 'ok');
    if (isLoginPage()) return setBadge('未登录', 'warn');
    setBadge('未检测到编辑器', '');
  }

  // ---------------- 队列操作 ----------------
  function normalizeUrl(raw) {
    let u = String(raw || '').trim().replace(/^[<"'（(]+|[>"'）)]+$/g, '');
    if (/^http:\/\//i.test(u)) u = 'https://' + u.slice(7);
    return u;
  }

  function addLinks() {
    const raw = refs.input.value || '';
    const urls = raw.split(/\s+/).map(normalizeUrl).filter(Boolean);
    if (!urls.length) return log('请先粘贴链接');

    const exist = new Set(state.items.map((i) => i.url.replace(/#.*$/, '')));
    let added = 0;
    let dup = 0;
    let bad = 0;

    urls.forEach((u) => {
      if (state.items.length >= MAX_LINKS) {
        bad += 1;
        return;
      }
      if (!LINK_RE.test(u)) {
        bad += 1;
        return;
      }
      const key = u.replace(/#.*$/, '');
      if (exist.has(key)) {
        dup += 1;
        return;
      }
      exist.add(key);
      state.items.push({ id: uid(), url: u, title: '', status: 'idle', error: '' });
      added += 1;
    });

    refs.input.value = '';
    persist();
    render();

    const parts = [];
    if (added) parts.push('已加入 ' + added + ' 条');
    if (dup) parts.push('重复 ' + dup + ' 条');
    if (bad) parts.push('忽略 ' + bad + ' 条（非公众号链接或超过 ' + MAX_LINKS + ' 条上限）');
    log(parts.join('，') || '没有可用链接');
  }

  function moveItem(i, dir) {
    if (busy) return;
    const j = i + dir;
    if (j < 0 || j >= state.items.length) return;
    const tmp = state.items[i];
    state.items[i] = state.items[j];
    state.items[j] = tmp;
    persist();
    render();
  }

  function removeItem(i) {
    if (busy) return;
    state.items.splice(i, 1);
    persist();
    render();
  }

  function clearQueue() {
    if (busy) return;
    state.items = [];
    persist();
    render();
    log('队列已清空');
  }

  // ---------------- 编辑器定位 ----------------
  function findEditor() {
    const cands = [];
    const collect = (doc, depth) => {
      if (!doc || depth > 2) return;
      let nodes = [];
      try {
        nodes = doc.querySelectorAll(
          '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'
        );
      } catch (e) {
        return;
      }
      nodes.forEach((el) => {
        try {
          if (el.closest && el.closest('#mpi-host')) return;
        } catch (e) {
          /* 忽略 */
        }
        let r;
        try {
          r = el.getBoundingClientRect();
        } catch (e) {
          return;
        }
        if (!r || r.width < 240 || r.height < 100) return;
        // 排除标题类编辑区（通常较矮），避免把标题当成正文
        const selfHint =
          (el.className || '') + ' ' + (el.id || '') + ' ' +
          (el.getAttribute('data-placeholder') || '') + ' ' + (el.getAttribute('placeholder') || '');
        if (/标题|title/i.test(selfHint) && r.height < 200) return;
        cands.push({ el, doc, area: r.width * r.height });
      });
      try {
        doc.querySelectorAll('iframe').forEach((f) => {
          let d = null;
          try {
            d = f.contentDocument;
          } catch (e) {
            /* 跨域忽略 */
          }
          if (d) collect(d, depth + 1);
        });
      } catch (e) {
        /* 忽略 */
      }
    };
    collect(document, 0);
    cands.sort((a, b) => b.area - a.area);
    return cands[0] || null;
  }

  function selectEnd(doc, el) {
    try {
      const win = doc.defaultView;
      const sel = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {
      /* 忽略 */
    }
  }

  // 按体积切分正文，避免一次性插入过长 HTML 被编辑器截断
  function splitHtml(html, maxLen) {
    const box = document.createElement('div');
    box.innerHTML = html;
    const chunks = [];
    let buf = '';
    Array.prototype.forEach.call(box.childNodes, (node) => {
      const piece = node.nodeType === 1 ? node.outerHTML : node.textContent || '';
      if (!piece) return;
      if (buf && buf.length + piece.length > maxLen) {
        chunks.push(buf);
        buf = '';
      }
      buf += piece;
    });
    if (buf.trim()) chunks.push(buf);
    return chunks.length ? chunks : [html];
  }

  // 写入单段内容；返回 'insertHTML' / 'paste' / 'partial' / ''
  async function insertFragment(ed, html) {
    const doc = ed.doc;
    const win = doc.defaultView || window;
    const el = ed.el;
    const expect = htmlToText(html).replace(/\s+/g, '').length;
    const baseText = textLen(el);
    const baseImgs = el.querySelectorAll('img').length;

    const probe = () => {
      const gained = textLen(el) - baseText;
      const imgs = el.querySelectorAll('img').length - baseImgs;
      if (expect >= 8) {
        if (gained >= expect * 0.9) return 'full';
        if (gained > 2) return 'partial';
        return imgs > 0 ? 'full' : '';
      }
      return imgs > 0 || gained > 0 ? 'full' : '';
    };

    const prepare = () => {
      try {
        el.scrollIntoView({ block: 'center' });
      } catch (e) {
        /* 忽略 */
      }
      try {
        el.focus({ preventScroll: true });
      } catch (e) {
        try {
          el.focus();
        } catch (_) {
          /* 忽略 */
        }
      }
      selectEnd(doc, el);
    };

    // 策略一：浏览器原生富文本插入
    prepare();
    try {
      doc.execCommand('insertHTML', false, html);
    } catch (e) {
      log('insertHTML 异常：' + e.message);
    }
    let res = await waitState(probe, 500);
    if (res === 'full') return 'insertHTML';
    if (res === 'partial') return 'partial';

    // 策略二：模拟粘贴事件
    prepare();
    try {
      const Ctor = win.ClipboardEvent || window.ClipboardEvent;
      const dt = new DataTransfer();
      dt.setData('text/html', html);
      dt.setData('text/plain', htmlToText(html));
      el.dispatchEvent(new Ctor('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch (e) {
      log('模拟粘贴异常：' + e.message);
    }
    res = await waitState(probe, 900);
    if (res === 'full') return 'paste';
    return res === 'partial' ? 'partial' : '';
  }

  async function insertArticle(ed, html) {
    const chunks = splitHtml(html, 40000);
    let inserted = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const cur = findEditor() || ed;
      const how = await insertFragment(cur, chunks[i]);
      if (!how) {
        return { ok: false, total: chunks.length, inserted, partial: false };
      }
      inserted += 1;
      if (how === 'partial') {
        log('提示：第 ' + (i + 1) + '/' + chunks.length + ' 段内容可能被截断，请检查');
      }
      await sleep(120);
    }
    return { ok: true, total: chunks.length, inserted, partial: false };
  }

  function collectDocs() {
    const docs = [document];
    document.querySelectorAll('iframe').forEach((f) => {
      try {
        if (f.contentDocument) docs.push(f.contentDocument);
      } catch (e) {
        /* 忽略 */
      }
    });
    return docs;
  }

  function isShown(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const st = (el.ownerDocument.defaultView || window).getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05;
    } catch (e) {
      return false;
    }
  }

  function findTitleField(docs) {
    const selectors = [
      '#title',
      'input[placeholder*="标题"]',
      'textarea[placeholder*="标题"]',
      'input[aria-label*="标题"]',
      'textarea[aria-label*="标题"]',
      'input[data-placeholder*="标题"]',
      'textarea[data-placeholder*="标题"]',
      '[contenteditable="true"][data-placeholder*="标题"]',
      '[contenteditable="true"][aria-label*="标题"]',
      '[contenteditable="true"][class*="title" i]',
      '[contenteditable="true"][id*="title" i]',
      'h1[contenteditable="true"]',
    ];
    let hit = null;
    docs.some((d) => {
      for (const sel of selectors) {
        let list = [];
        try {
          list = Array.prototype.slice.call(d.querySelectorAll(sel));
        } catch (e) {
          list = [];
        }
        hit = list.find(isShown);
        if (hit) return true;
      }
      return false;
    });
    if (hit) return hit;

    docs.some((d) => {
      const list = Array.prototype.slice.call(d.querySelectorAll('input, textarea'));
      hit = list.find((el) => {
        if (!isShown(el)) return false;
        const hint = (el.placeholder || '') + ' ' + (el.className || '') + ' ' + (el.name || '') + ' ' + (el.id || '');
        return /标题|title/i.test(hint);
      });
      return !!hit;
    });
    return hit;
  }

  function fillTitle(title) {
    if (!title) return false;
    const text = title.slice(0, 64);
    const target = findTitleField(collectDocs());
    if (!target) return false;

    try {
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
        const proto = target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        target.focus();
        setter.call(target, text);
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        target.blur();
        return String(target.value).indexOf(text.slice(0, 4)) > -1;
      }

      const doc = target.ownerDocument;
      const win = doc.defaultView;
      target.focus();
      const sel = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(target);
      sel.removeAllRanges();
      sel.addRange(range);

      let ok = false;
      try {
        ok = doc.execCommand('insertText', false, text);
      } catch (e) {
        ok = false;
      }
      if (!ok || !(target.innerText || '').trim()) {
        target.textContent = text;
        try {
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        } catch (e) {
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.blur();
      return (target.innerText || target.textContent || '').indexOf(text.slice(0, 4)) > -1;
    } catch (e) {
      return false;
    }
  }

  function saveDraft() {
    if (busy) {
      log('任务进行中，请稍候再保存');
      return;
    }
    const nodes = Array.prototype.slice.call(
      document.querySelectorAll('button, a, [role="button"], .weui-desktop-btn, div, span')
    );
    const hits = nodes.filter((el) => {
      try {
        if (el.closest('#mpi-host')) return false;
      } catch (e) {
        /* 忽略 */
      }
      const t = (el.textContent || '').trim();
      if (!t || t.length > 6 || SAVE_LABELS.indexOf(t) < 0) return false;
      if (FORBIDDEN.test(t)) return false;
      return el.offsetParent !== null;
    });
    const target = hits.find(
      (el) => !Array.prototype.some.call(el.children, (c) => SAVE_LABELS.indexOf((c.textContent || '').trim()) >= 0)
    );
    if (!target) {
      log('未找到「保存为草稿」按钮，请手动保存');
      return;
    }
    target.click();
    log('已点击「' + (target.textContent || '').trim() + '」，请在页面上确认结果');
  }

  // ---------------- 封面 ----------------
  function textClickables(re, scope) {
    const doc = scope || document;
    let nodes = [];
    try {
      nodes = Array.prototype.slice.call(
        doc.querySelectorAll('button, a, [role="button"], .weui-desktop-btn, li, div, span')
      );
    } catch (e) {
      return [];
    }
    return nodes.filter((el) => {
      try {
        if (el.closest('#mpi-host')) return false;
      } catch (e) {
        /* 忽略 */
      }
      const t = (el.textContent || '').trim();
      if (!t || t.length > 14) return false;
      if (FORBIDDEN.test(t)) return false;
      return re.test(t) && isShown(el);
    });
  }

  function innermost(list) {
    return (
      list.find((el) => !Array.prototype.some.call(el.children, (c) => list.indexOf(c) >= 0)) ||
      list[0] ||
      null
    );
  }

  function dialogList() {
    const out = [];
    collectDocs().forEach((d) => {
      let list = [];
      try {
        list = Array.prototype.slice.call(
          d.querySelectorAll('[class*="dialog" i], [class*="modal" i], [role="dialog"]')
        );
      } catch (e) {
        list = [];
      }
      list.forEach((el) => {
        if (!isShown(el)) return;
        const r = el.getBoundingClientRect();
        if (r.width < 180 || r.height < 80) return;
        out.push(el);
      });
    });
    return out;
  }

  function activeDialog() {
    const list = dialogList();
    if (!list.length) return null;
    const cover = list.filter((el) => /封面|从正文|上传图片/.test(el.textContent || ''));
    const pool = cover.length ? cover : list;
    return pool[pool.length - 1];
  }

  function closeDialog() {
    const dlg = activeDialog();
    if (!dlg) return;
    const cancel = innermost(textClickables(/^(取消|关闭)$/, dlg));
    if (cancel) {
      cancel.click();
      return;
    }
    try {
      dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    } catch (e) {
      /* 忽略 */
    }
  }

  async function clickDialogText(re, wait) {
    const dlg = activeDialog();
    if (!dlg) return false;
    const btn = innermost(textClickables(re, dlg));
    if (!btn) return false;
    btn.click();
    await sleep(typeof wait === 'number' ? wait : 600);
    return true;
  }

  async function clickTextIn(scope, re, wait) {
    if (!scope) return false;
    const btn = innermost(textClickables(re, scope));
    if (!btn) return false;
    btn.click();
    await sleep(typeof wait === 'number' ? wait : 600);
    return true;
  }

  async function clickCoverText(scope, re, wait) {
    if (await clickTextIn(scope, re, wait)) return true;
    const dlg = activeDialog();
    if (dlg && isCoverScopeEl(dlg)) return clickDialogText(re, wait);
    return false;
  }

  // 逐层向外找按钮（确认按钮常在外层容器里）
  async function clickCoverTextDeep(scope, re, wait) {
    if (await clickTextIn(scope, re, wait)) return true;
    let p = scope ? scope.parentElement : null;
    let depth = 0;
    while (p && depth < 5) {
      if (isShown(p) && isCoverScopeEl(p) && (await clickTextIn(p, re, wait))) return true;
      p = p.parentElement;
      depth += 1;
    }
    return clickCoverText(scope, re, wait);
  }

  function describeEl(el) {
    if (!el) return '未找到元素';
    const cls = typeof el.className === 'string' ? el.className : '';
    return '<' + el.tagName.toLowerCase() + (cls ? ' class="' + shorten(cls, 30) + '"' : '') + '>';
  }

  function isCoverScopeEl(el) {
    if (!el) return false;
    const t = el.textContent || '';
    return /从正文选择|从正文中|正文图片|上传封面|选择封面|更换封面|封面图片/.test(t);
  }

  // 按"像不像封面入口"打分，返回多个候选（含 class/id 含 cover 的元素）
  function findCoverTriggers() {
    const cands = [];
    const seen = [];
    collectDocs().forEach((d) => {
      let nodes = [];
      try {
        nodes = Array.prototype.slice.call(
          d.querySelectorAll(
            'button, a, [role="button"], [class*="cover" i], [id*="cover" i], img, div, span, li'
          )
        );
      } catch (e) {
        nodes = [];
      }
      nodes.forEach((el) => {
        if (seen.indexOf(el) > -1) return;
        if (!isShown(el)) return;
        try {
          if (el.closest('#mpi-host')) return;
        } catch (e) {
          /* 忽略 */
        }
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 18 || r.width > 700 || r.height > 520) return;

        const t = (el.textContent || '').trim();
        if (t && FORBIDDEN.test(t)) return;
        const hint =
          ((typeof el.className === 'string' ? el.className : '') +
            ' ' +
            (el.id || '') +
            ' ' +
            (el.getAttribute('data-testid') || '')).toLowerCase();

        let score = 0;
        if (/cover|封面/.test(hint)) score += 50;
        if (/^(选择封面|更换封面|设置封面|上传封面|编辑封面)$/.test(t)) score += 60;
        else if (/封面/.test(t) && t.length <= 12) score += 30;
        try {
          if ((el.ownerDocument.defaultView || window).getComputedStyle(el).cursor === 'pointer') score += 15;
        } catch (e) {
          /* 忽略 */
        }
        if (el.getAttribute('role') === 'button' || el.tagName === 'BUTTON' || el.tagName === 'A') score += 10;
        if (!score) return;

        seen.push(el);
        cands.push({ el, score, area: r.width * r.height });
      });
    });
    cands.sort((a, b) => b.score - a.score || a.area - b.area);
    return cands.map((c) => c.el).slice(0, 6);
  }

  // 封面设置面板可能是标准弹窗，也可能是抽屉/内嵌面板
  function findCoverScope() {
    const dialogs = dialogList().filter(isCoverScopeEl);
    if (dialogs.length) return dialogs[dialogs.length - 1];

    const cands = [];
    collectDocs().forEach((d) => {
      let nodes = [];
      try {
        nodes = Array.prototype.slice.call(
          d.querySelectorAll('div, section, aside, [class*="panel" i], [class*="drawer" i]')
        );
      } catch (e) {
        nodes = [];
      }
      nodes.forEach((el) => {
        if (!isShown(el) || !isCoverScopeEl(el)) return;
        const r = el.getBoundingClientRect();
        if (r.width < 240 || r.height < 160) return;
        cands.push({ el, area: r.width * r.height });
      });
    });
    cands.sort((a, b) => a.area - b.area);
    return cands.length ? cands[0].el : null;
  }

  async function waitCoverScope(timeout) {
    const step = 200;
    let waited = 0;
    while (waited <= timeout) {
      const s = findCoverScope();
      if (s) return s;
      await sleep(step);
      waited += step;
    }
    return findCoverScope();
  }

  function imageScore(el) {
    let src = '';
    try {
      if (el.tagName === 'IMG') {
        src = el.getAttribute('src') || el.getAttribute('data-src') || '';
      } else {
        const bg = (el.ownerDocument.defaultView || window).getComputedStyle(el).backgroundImage || '';
        const m = bg.match(/url\(["']?([^"')]+)["']?\)/);
        src = m ? m[1] : '';
      }
    } catch (e) {
      src = '';
    }
    const r = el.getBoundingClientRect();
    let score = Math.min((r.width * r.height) / 10000, 5);
    if (/mmbiz|qpic/.test(src)) score += 10;
    return score;
  }

  // 封面候选：既支持 <img>，也支持用 background-image 渲染的缩略图
  function collectImageTargets(scope) {
    const out = [];
    if (!scope) return out;
    let nodes = [];
    try {
      nodes = scope.querySelectorAll('*');
    } catch (e) {
      return out;
    }
    Array.prototype.forEach.call(nodes, (el) => {
      if (!isShown(el)) return;
      try {
        if (el.closest('#mpi-host')) return;
      } catch (e) {
        /* 忽略 */
      }
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 30) return;
      if (el.tagName === 'IMG') {
        out.push(el);
        return;
      }
      try {
        const bg = (el.ownerDocument.defaultView || window).getComputedStyle(el).backgroundImage;
        if (bg && bg !== 'none' && bg.indexOf('url(') !== -1) out.push(el);
      } catch (e) {
        /* 忽略 */
      }
    });
    return out;
  }

  function findFileInput(scope) {
    let input = null;
    try {
      input = scope.querySelector('input[type="file"]');
    } catch (e) {
      input = null;
    }
    if (input) return input;

    const list = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
    const usable = list.filter((el) => {
      try {
        return !el.closest('#mpi-host');
      } catch (e) {
        return true;
      }
    });
    return usable.find((el) => /image/i.test(el.getAttribute('accept') || '')) || usable[0] || null;
  }

  function bgDownload(url) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'mpi:download', url }, (res) => {
          if (chrome.runtime.lastError) return resolve('');
          resolve(res && res.ok ? res.dataUrl : '');
        });
      } catch (e) {
        resolve('');
      }
    });
  }

  async function confirmCoverSelection(scope) {
    let clicked = false;
    let s = findCoverScope() || scope;
    if (await clickCoverTextDeep(s, /下一步|确定|完成|使用该图|使用图片|应用/, 1200)) clicked = true;
    await sleep(900);
    s = findCoverScope() || scope;
    if (await clickCoverTextDeep(s, /确定|完成|保存|应用/, 1000)) clicked = true;
    await sleep(600);
    if (clicked && findCoverScope()) closeDialog();
    // 只要点到过确认按钮，就认为已提交，避免误判后重复上传
    return clicked;
  }

  async function coverFromBody(scope) {
    await clickCoverTextDeep(scope, /从正文选择|从正文中|正文图片|正文图/, 1200);
    const s = findCoverScope() || scope;
    const list = collectImageTargets(s);
    if (!list.length) {
      log('封面面板内暂未发现可选图片');
      return false;
    }
    list.sort((a, b) => imageScore(b) - imageScore(a));
    const target = list[0];
    log('封面候选 ' + list.length + ' 个，尝试第一个 <' + target.tagName.toLowerCase() + '>');
    try {
      target.scrollIntoView({ block: 'center' });
    } catch (e) {
      /* 忽略 */
    }
    target.click();
    await sleep(800);
    return confirmCoverSelection(s);
  }

  async function coverByUpload(scope, url) {
    log('尝试通过上传入口设置封面');
    const dataUrl = await bgDownload(url);
    if (!dataUrl) {
      log('封面图下载失败，无法自动上传');
      return false;
    }
    await clickCoverText(scope, /上传封面|本地上传|从本地|上传图片|^上传$/, 900);

    const s = findCoverScope() || scope;
    const input = findFileInput(s);
    if (!input) {
      log('封面面板中未找到上传入口');
      return false;
    }
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], 'cover_' + Date.now() + '.png', { type: blob.type || 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) {
      log('封面图上传失败：' + e.message);
      return false;
    }
    await sleep(3500);
    return confirmCoverSelection(s);
  }

  async function dropCoverFile(scope, url) {
    log('尝试拖拽正文首图到封面区域');
    const dataUrl = await bgDownload(url);
    if (!dataUrl) return false;
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], 'cover_' + Date.now() + '.png', { type: blob.type || 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const win = scope.ownerDocument.defaultView || window;
      ['dragenter', 'dragover', 'drop'].forEach((type) => {
        scope.dispatchEvent(new win.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
    } catch (e) {
      log('拖拽上传失败：' + e.message);
      return false;
    }
    await sleep(3000);
    return confirmCoverSelection(scope);
  }

  async function applyCover(coverUrl) {
    const hint = coverUrl ? '（正文首图：' + shorten(coverUrl, 56) + '）' : '';
    const triggers = findCoverTriggers();
    if (!triggers.length) {
      log('未找到封面入口，请手动设置封面' + hint);
      return false;
    }

    let scope = null;
    const tries = Math.min(triggers.length, 4);
    for (let i = 0; i < tries; i += 1) {
      const trg = triggers[i];
      try {
        trg.click();
      } catch (e) {
        /* 忽略 */
      }
      scope = await waitCoverScope(2200);
      if (!scope && trg.parentElement) {
        try {
          trg.parentElement.click();
        } catch (e) {
          /* 忽略 */
        }
        scope = await waitCoverScope(1600);
      }
      if (scope) {
        log('封面设置面板已打开（入口：' + describeEl(trg) + '）');
        break;
      }
      log('入口无效，继续尝试下一个：' + describeEl(trg));
    }

    if (!scope) {
      log('已尝试 ' + tries + ' 个入口，仍未出现封面设置面板，请手动设置封面' + hint);
      return false;
    }

    // 输出面板可见文案，便于定位不同版本的结构差异
    try {
      const texts = [];
      Array.prototype.forEach.call(scope.querySelectorAll('button, a, span, div, label'), (el) => {
        if (!isShown(el)) return;
        const t = (el.textContent || '').trim();
        if (!t || t.length > 8 || texts.indexOf(t) > -1) return;
        texts.push(t);
      });
      log('面板文案：' + texts.slice(0, 12).join(' / '));
    } catch (e) {
      /* 忽略 */
    }

    // 优先"从正文选择"并取正文第一张图
    if (await coverFromBody(scope)) {
      log('封面已使用正文第一张图片');
      return true;
    }
    // 兜底一：把正文首图作为文件上传
    if (coverUrl && (await coverByUpload(scope, coverUrl))) {
      log('封面已使用正文首图上传');
      return true;
    }
    // 兜底二：拖拽正文首图到封面区域
    if (coverUrl && (await dropCoverFile(scope, coverUrl))) {
      log('封面已通过拖拽设置');
      return true;
    }

    log('未能选择封面图片，请手动设置封面' + hint);
    closeDialog();
    return false;
  }

  // ---------------- 抓取解析 ----------------
  function bgFetch(url) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'mpi:fetch', url }, (res) => {
          if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
          resolve(res || { ok: false, error: '无响应' });
        });
      } catch (e) {
        resolve({ ok: false, error: e.message || '请求失败' });
      }
    });
  }

  async function fetchText(url) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      const res = await fetch(url, { credentials: 'include', signal: ctl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) {
      const r = await bgFetch(url);
      if (!r.ok) throw new Error('网络请求失败');
      return r.text;
    }
  }

  async function fetchArticle(url) {
    const text = await fetchText(url);

    if (/环境异常|完成验证/.test(text) && text.indexOf('js_content') < 0) {
      throw new Error('触发微信验证，请先在浏览器打开该链接完成验证');
    }
    if (/该内容已被发布者删除|此内容因违规无法查看|内容已被删除/.test(text)) {
      throw new Error('文章已被删除或不可见');
    }

    const doc = new DOMParser().parseFromString(text, 'text/html');
    const content = doc.querySelector('#js_content');
    if (!content) throw new Error('未解析到正文，可能不是公众号文章');

    const title =
      ((doc.querySelector('#activity-name') || {}).textContent || '').trim() ||
      ((doc.querySelector('meta[property="og:title"]') || {}).content || '').trim();

    content.querySelectorAll('script, style').forEach((n) => n.remove());
    content.querySelectorAll('img').forEach((img) => {
      const src =
        img.getAttribute('data-src') || img.getAttribute('data-backsrc') || img.getAttribute('src');
      if (src && src.indexOf('data:') !== 0) img.setAttribute('src', src);
      img.removeAttribute('data-src');
      img.removeAttribute('data-backsrc');
    });

    let cover = '';
    const imgs = Array.prototype.slice.call(content.querySelectorAll('img'));
    for (const img of imgs) {
      const src = img.getAttribute('src') || '';
      if (src && src.indexOf('data:') !== 0) {
        cover = src;
        break;
      }
    }
    if (!cover) {
      const og = doc.querySelector('meta[property="og:image"]');
      if (og) cover = og.getAttribute('content') || '';
    }

    const html = content.innerHTML;
    if (!html || !html.trim()) throw new Error('正文为空');
    return { title, html, cover };
  }

  // ---------------- 主流程 ----------------
  async function run() {
    if (busy) return;
    if (!state.items.length) return log('队列为空，请先添加链接');
    if (!findEditor()) return log('未检测到图文编辑器：请先点「新建图文草稿」，进入编辑页再执行');

    setBusy(true);
    let firstTitle = '';
    let failCount = 0;

    try {
      state.items.forEach((it) => {
        it.status = 'idle';
        it.error = '';
      });
      render();

      // 第一步：按顺序抓取
      const ready = [];
      for (let i = 0; i < state.items.length; i += 1) {
        const it = state.items[i];
        if (!it.html) {
          it.status = 'fetching';
          render();
          try {
            const art = await fetchArticle(it.url);
            it.html = art.html;
            it.title = art.title || it.title;
            it.cover = art.cover || '';
            it.status = 'ok';
            if (!firstTitle) firstTitle = art.title || '';
            log('[' + (i + 1) + '] 抓取成功：' + shorten(art.title || it.url, 30));
          } catch (e) {
            it.status = 'fail';
            it.error = e.message;
            failCount += 1;
            render();
            persist();
            log('[' + (i + 1) + '] 抓取失败：' + e.message);
            await sleep(600);
            continue;
          }
          render();
          persist();
          await sleep(600);
        } else if (!firstTitle) {
          firstTitle = it.title || '';
        }
        ready.push(it);
      }

      if (!ready.length) {
        log('没有可导入的内容，流程结束');
        return;
      }

      // 第二步：按顺序写入
      let broken = 0;
      for (let i = 0; i < ready.length; i += 1) {
        const it = ready[i];
        const ed = findEditor();
        if (!ed) {
          log('编辑器消失，请重新进入编辑页后再试');
          break;
        }
        it.status = 'inserting';
        render();
        const r = await insertArticle(ed, it.html);
        if (!r.ok) {
          it.status = 'fail';
          it.error = '写入中断（第 ' + (r.inserted + 1) + '/' + r.total + ' 段）';
          broken += 1;
          render();
          persist();
          const rest = ready
            .slice(i + 1)
            .map((x) => x.html)
            .join('<p><br></p>');
          if (rest) {
            copyRich(rest);
            log('已把后续内容复制到剪贴板，请在编辑器中按 Ctrl+V 补全');
          }
          log('第 ' + (i + 1) + ' 篇写入中断，请检查该篇完整性');
          break;
        }
        it.status = 'ok';
        it.error = '';
        render();
        persist();
        log('已写入第 ' + (i + 1) + '/' + ready.length + ' 篇（' + r.total + ' 段）');
      }

      if (firstTitle && fillTitle(firstTitle)) log('已填充标题：' + firstTitle);
      else if (firstTitle) log('未找到标题输入框，请手动填写标题');

      const coverUrl = (ready[0] && ready[0].cover) || '';
      log('开始设置封面…');
      const coverOk = await applyCover(coverUrl);

      log(
        '导入结束：成功 ' +
          ready.filter((x) => x.status === 'ok').length +
          ' 篇，失败 ' +
          failCount +
          ' 条' +
          (broken ? '，中断 ' + broken + ' 篇' : '')
      );
      log(coverOk ? '封面已自动设置，请检查后点击「保存草稿」' : '封面未自动设置，请手动补充后保存草稿');
    } finally {
      setBusy(false);
      updateEnv();
    }
  }

  async function copyAll() {
    if (busy) return;
    if (!state.items.length) return log('队列为空');
    setBusy(true);
    try {
      const parts = [];
      for (let i = 0; i < state.items.length; i += 1) {
        const it = state.items[i];
        if (!it.html) {
          it.status = 'fetching';
          render();
          try {
            const art = await fetchArticle(it.url);
            it.html = art.html;
            it.title = art.title || it.title;
            it.status = 'ok';
          } catch (e) {
            it.status = 'fail';
            it.error = e.message;
            log('[' + (i + 1) + '] 抓取失败：' + e.message);
            render();
            persist();
            await sleep(600);
            continue;
          }
          render();
          persist();
          await sleep(600);
        }
        parts.push(it.html);
      }
      if (!parts.length) return log('没有可复制的正文');
      copyRich(parts.join('<p><br></p>'));
    } finally {
      setBusy(false);
    }
  }

  function copyRich(html) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:-99999px;top:0;width:640px;';
    box.innerHTML = html;
    document.body.appendChild(box);

    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(box);
    sel.removeAllRanges();
    sel.addRange(range);

    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {
      ok = false;
    }
    sel.removeAllRanges();
    box.remove();
    log(ok ? '已复制到剪贴板（富文本）' : '复制失败，请手动选中内容复制');
    return ok;
  }

  function createDraft() {
    const params = new URLSearchParams(location.search);
    let token = params.get('token');
    if (!token) {
      const a = document.querySelector('a[href*="token="]');
      if (a) {
        const m = (a.getAttribute('href') || '').match(/token=(\d+)/);
        if (m) token = m[1];
      }
    }
    if (!token) {
      log('未获取到 token：请先进入公众号后台首页，或手动点「图文消息 → 新建」');
      return;
    }
    log('正在打开新建图文页…（队列已保存在本地）');
    location.href =
      'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=77&token=' +
      encodeURIComponent(token) +
      '&lang=zh_CN';
  }

  // ---------------- 启动 ----------------
  function init() {
    buildPanel();
    bindEvents();
    restore();
    setInterval(() => {
      if (!busy) updateEnv();
    }, 2000);
    log('面板已就绪：录入链接 -> 新建草稿 -> 抓取并导入。');
  }

  if (document.body) init();
  else window.addEventListener('DOMContentLoaded', init, { once: true });
})();
