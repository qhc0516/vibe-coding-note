// 公众号图文导入助手 —— 内容脚本（自研版 v0.3）
// 零第三方依赖、零构建；不依赖壹伴等任何插件。
// 范围：插槽队列（链接 / 图片）-> 每个插槽对应同一草稿里的一篇文章，
// 按插槽顺序「新建内容 -> 填标题 -> 粘贴正文」，导入后可按插槽顺序同步文章顺序。
// 硬约束：绝不点击「发布 / 群发 / 定时群发 / 预览」。
(() => {
  'use strict';
  if (window.__MPI_MOUNTED__) return;
  window.__MPI_MOUNTED__ = true;

  const STORE_KEY = 'mpi_queue_v1';
  const IMG_STORE_KEY = 'mpi_images_v1';
  const MAX_SLOTS = 8; // 公众号一个草稿最多 8 篇图文
  const IMG_BYTES_LIMIT = 6 * 1024 * 1024; // 图片插槽本地缓存上限
  const CONFIG_KEY = 'mpi_config_v1';
  // API 建草稿所需的全部信息，由扩展设置页写入 chrome.storage.local
  const DEFAULT_CONFIG = {
    appid: '',
    secret: '',
    author: '',
    needOpenComment: false,
    onlyFansCanComment: false,
    digestMode: 'auto', // auto=微信自动截取 | empty=留空 | fixed=固定文本
    digestText: '',
    coverMode: 'auto', // auto=正文首图优先、原文封面兜底 | source=原文封面 | first=正文首图
    headerHtml: '', // 每篇开头追加的 HTML（可含图片与内联样式）
    footerHtml: '', // 每篇结尾追加的 HTML
  };
  const LINK_RE = /^https?:\/\/mp\.weixin\.qq\.com\/s(\/|\?|$)/i;
  const STATUS_TEXT = { idle: '待处理', fetching: '抓取中', inserting: '写入中', ok: '成功', fail: '失败' };
  const SAVE_LABELS = ['保存为草稿', '保存'];
  const FORBIDDEN = /群发|发布|发表|定时|预览|删除/;

  const state = { items: [], collapsed: false, pos: null, config: { ...DEFAULT_CONFIG } };
  let busy = false;
  let refs = {};
  let host = null;
  let root = null;

  // ---------------- 基础工具 ----------------
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shorten = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

  function htmlToText(html) {
    const box = document.createElement('div');
    box.innerHTML = html;
    return (box.textContent || '').replace(/\s+/g, ' ').trim();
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
        <textarea class="mpi-input" id="input" placeholder="粘贴公众号文章链接，每行一条；一条链接 = 一篇文章，顺序即文章顺序"></textarea>
        <div class="mpi-row">
          <button class="mpi-btn" id="addLinks">加入链接插槽</button>
          <button class="mpi-btn" id="addImage">+ 图片插槽</button>
        </div>
        <input type="file" id="imgFile" accept="image/*" multiple hidden />
        <div class="mpi-meta">
          <span id="count">0 个插槽</span>
          <button class="mpi-link" id="clear">清空队列</button>
        </div>
        <div class="mpi-list" id="list"></div>
        <div class="mpi-row">
          <button class="mpi-btn mpi-primary" id="apiRun">创建草稿（API）</button>
        </div>
        <div class="mpi-cfg" id="cfgInfo">API：未配置</div>
        <div class="mpi-row">
          <button class="mpi-btn" id="openOptions">打开设置</button>
        </div>
        <div class="mpi-row">
          <button class="mpi-btn" id="run">页面方式导入（备用）</button>
        </div>
        <div class="mpi-row">
          <button class="mpi-btn" id="syncOrder">同步文章顺序</button>
          <button class="mpi-btn" id="save">保存草稿</button>
        </div>
        <div class="mpi-row">
          <button class="mpi-btn" id="copy">复制全部正文</button>
          <button class="mpi-btn" id="cover">重设封面</button>
        </div>
        <div class="mpi-log" id="log"></div>
        <div class="mpi-tip">推荐 API 方式：在「打开设置」里填 AppID/AppSecret（在微信开发者平台的公众号基础信息里查看），并把当前公网 IP 加进该平台的 API IP 白名单，点「创建草稿（API）」由插件直接调微信接口建草稿，无需启动任何本地服务；个人主体账号只能到草稿箱。页面方式作为备用。两者都不会发布。</div>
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
      imgFile: $('imgFile'),
      cfgInfo: $('cfgInfo'),
      list: $('list'),
      count: $('count'),
      log: $('log'),
      btn: {
        newDraft: $('newDraft'),
        addLinks: $('addLinks'),
        addImage: $('addImage'),
        clear: $('clear'),
        run: $('run'),
        syncOrder: $('syncOrder'),
        copy: $('copy'),
        save: $('save'),
        cover: $('cover'),
        apiRun: $('apiRun'),
        openOptions: $('openOptions'),
      },
    };
  }

  function bindEvents() {
    refs.collapse.addEventListener('click', toggleCollapse);
    refs.btn.newDraft.addEventListener('click', createDraft);
    refs.btn.addLinks.addEventListener('click', addLinks);
    refs.btn.addImage.addEventListener('click', () => refs.imgFile.click());
    refs.imgFile.addEventListener('change', (e) => {
      addImages(Array.prototype.slice.call((e.target && e.target.files) || []));
      e.target.value = '';
    });
    refs.btn.clear.addEventListener('click', clearQueue);
    refs.btn.run.addEventListener('click', run);
    refs.btn.syncOrder.addEventListener('click', syncOrder);
    refs.btn.copy.addEventListener('click', copyAll);
    refs.btn.save.addEventListener('click', () => saveDraft(true));
    refs.btn.cover.addEventListener('click', resetCover);
    refs.btn.apiRun.addEventListener('click', apiExport);
    refs.btn.openOptions.addEventListener('click', openOptions);
    refs.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        addLinks();
      }
    });

    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'mpi:toggle') toggleCollapse();
    });

    // 设置页保存后立即生效，不必刷新公众号页面
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[CONFIG_KEY]) return;
      state.config = normalizeConfig(changes[CONFIG_KEY].newValue);
      renderConfig();
      log('设置已更新，下次创建草稿时生效');
    });

    enableDrag();
    window.addEventListener('resize', () => {
      if (state.pos) applyPos();
    });
  }

  // ---------------- 状态持久化 ----------------
  function persist() {
    const data = {
      items: state.items.map(({ html, image, ...rest }) => rest),
      collapsed: state.collapsed,
      pos: state.pos,
    };
    try {
      chrome.storage.local.set({ [STORE_KEY]: data });
    } catch (e) {
      log('本地保存失败：' + e.message);
    }
  }

  // 图片插槽单独存，避免每次改队列都重写大体积 dataURL
  function persistImages() {
    const imgs = {};
    let bytes = 0;
    state.items.forEach((it) => {
      if (!it.image) return;
      imgs[it.id] = it.image;
      bytes += it.image.length;
    });
    try {
      if (!Object.keys(imgs).length) {
        chrome.storage.local.remove(IMG_STORE_KEY);
        return;
      }
      if (bytes > IMG_BYTES_LIMIT) {
        log('图片插槽体积超过本地缓存上限，刷新页面后需重新添加图片');
        return;
      }
      chrome.storage.local.set({ [IMG_STORE_KEY]: imgs });
    } catch (e) {
      log('图片插槽保存失败：' + e.message);
    }
  }

  function restore() {
    try {
      chrome.storage.local.get([STORE_KEY, IMG_STORE_KEY, CONFIG_KEY], (res) => {
        const d = res && res[STORE_KEY];
        if (d) {
          state.items = Array.isArray(d.items) ? d.items : [];
          state.collapsed = !!d.collapsed;
          if (d.pos && typeof d.pos.x === 'number' && typeof d.pos.y === 'number') state.pos = d.pos;
        }
        state.config = normalizeConfig(res && res[CONFIG_KEY]);
        const imgs = (res && res[IMG_STORE_KEY]) || {};
        state.items.forEach((it) => {
          if (it.kind === 'image' && imgs[it.id]) it.image = imgs[it.id];
        });
        renderConfig();
        render();
        applyCollapse();
        applyPos();
        updateEnv();
      });
    } catch (e) {
      state.config = normalizeConfig(null);
      renderConfig();
      render();
      updateEnv();
    }
  }

  // ---------------- API 配置 ----------------
  function normalizeConfig(raw) {
    const c = { ...DEFAULT_CONFIG, ...(raw || {}) };
    ['appid', 'secret', 'author', 'digestText', 'headerHtml', 'footerHtml'].forEach((k) => {
      c[k] = String(c[k] || '').trim();
    });
    if (!['auto', 'empty', 'fixed'].includes(c.digestMode)) c.digestMode = 'auto';
    if (!['auto', 'source', 'first'].includes(c.coverMode)) c.coverMode = 'auto';
    c.needOpenComment = !!c.needOpenComment;
    c.onlyFansCanComment = !!c.onlyFansCanComment;
    return c;
  }

  function renderConfig() {
    if (!refs.cfgInfo) return;
    const c = state.config;
    const ready = !!(c.appid && c.secret);
    const parts = [ready ? '密钥已填写 · 直接调微信接口' : '未填 AppID / AppSecret · 点「打开设置」填写'];
    if (c.author) parts.push('作者 ' + c.author);
    refs.cfgInfo.textContent = 'API：' + parts.join(' · ');
    refs.cfgInfo.className = 'mpi-cfg' + (ready ? ' ok' : '');
  }

  function openOptions() {
    try {
      chrome.runtime.sendMessage({ type: 'mpi:openOptions' }, () => {
        if (chrome.runtime.lastError) log('打开设置失败：' + chrome.runtime.lastError.message);
      });
    } catch (e) {
      log('打开设置失败：' + e.message);
    }
  }

  // 把设置页里的统一开头 / 结尾拼到正文前后
  function composeArticle(html) {
    const head = String(state.config.headerHtml || '').trim();
    const foot = String(state.config.footerHtml || '').trim();
    if (!head && !foot) return html;
    return (head ? head + '\n' : '') + String(html || '') + (foot ? '\n' + foot : '');
  }

  // ---------------- 渲染 ----------------
  function render() {
    refs.count.textContent =
      state.items.length + ' 个插槽' + (state.items.length > MAX_SLOTS ? '（超出 ' + MAX_SLOTS + ' 篇上限）' : '');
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
      const isImg = it.kind === 'image';
      name.textContent = it.title || (isImg ? '图片插槽' : shorten(it.url, 46));
      name.title = isImg ? it.title || '图片插槽' : it.url;

      const head = document.createElement('div');
      head.className = 'mpi-name-row';
      const kind = document.createElement('span');
      kind.className = 'mpi-kind' + (isImg ? ' image' : '');
      kind.textContent = isImg ? '图片' : '链接';
      head.append(kind, name);
      label.appendChild(head);

      if (isImg) {
        const sub = document.createElement('div');
        sub.className = 'mpi-sub';
        sub.textContent = '仅图片文章';
        label.appendChild(sub);
      } else if (it.title) {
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

    const exist = new Set(state.items.filter((i) => i.kind !== 'image').map((i) => i.url.replace(/#.*$/, '')));
    let added = 0;
    let dup = 0;
    let bad = 0;

    urls.forEach((u) => {
      if (state.items.length >= MAX_SLOTS) {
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
      state.items.push({ id: uid(), kind: 'link', url: u, title: '', status: 'idle', error: '' });
      added += 1;
    });

    refs.input.value = '';
    persist();
    render();

    const parts = [];
    if (added) parts.push('已加入 ' + added + ' 个链接插槽');
    if (dup) parts.push('重复 ' + dup + ' 条');
    if (bad) parts.push('忽略 ' + bad + ' 条（非公众号链接或超过 ' + MAX_SLOTS + ' 个插槽上限）');
    log(parts.join('，') || '没有可用链接');
  }

  // 图片插槽：本地图片只作为「一篇只含图片的文章」，读取后压到合适尺寸再存
  function loadImageEl(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => resolve('');
      fr.readAsDataURL(file);
    });
  }

  async function prepImage(file) {
    const raw = await readFileAsDataUrl(file);
    if (!raw) return '';
    if (/^data:image\/gif/i.test(raw)) return raw; // 动图不转码，保留动画
    try {
      const img = await loadImageEl(raw);
      if (!img.naturalWidth || !img.naturalHeight) return raw;
      const scale = Math.min(1, 1400 / img.naturalWidth);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      const isPng = /^data:image\/png/i.test(raw);
      const out = isPng ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.86);
      return out && out.length < raw.length ? out : raw;
    } catch (e) {
      return raw;
    }
  }

  async function addImages(files) {
    if (busy) return;
    if (!files || !files.length) return;
    let added = 0;
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      if (state.items.length >= MAX_SLOTS) {
        log('已达到 ' + MAX_SLOTS + ' 个插槽上限，剩余图片未加入');
        break;
      }
      if (!/^image\//i.test(f.type || '')) continue;
      const data = await prepImage(f);
      if (!data) {
        log('读取图片失败：' + (f.name || ''));
        continue;
      }
      state.items.push({
        id: uid(),
        kind: 'image',
        url: '',
        title: f.name || '图片插槽',
        image: data,
        status: 'idle',
        error: '',
      });
      added += 1;
    }
    if (added) {
      persist();
      persistImages();
      render();
      log('已加入 ' + added + ' 个图片插槽');
    }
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
    persistImages();
    render();
  }

  function clearQueue() {
    if (busy) return;
    state.items = [];
    persist();
    persistImages();
    render();
    log('插槽已清空');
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

  // ---------------- 正文写入 ----------------
  // 编辑器通常位于 iframe 内：必须先让该文档获得焦点，否则选区/execCommand 会落到错误位置
  function focusEditor(doc, el) {
    const win = doc.defaultView || window;
    try {
      win.focus();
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
  }

  function plainLen(node) {
    return ((node && node.textContent) || '').length;
  }

  // 编辑器可能把内容写进 el，也可能写进 el 之外的兄弟节点；
  // 判断"是否已写入"时同时观察整个编辑器文档，避免误判成没写入而重复插入
  function regionOf(ed) {
    const doc = ed.doc;
    return (doc && doc.body) || ed.el;
  }

  function dispatchPaste(doc, el, html) {
    const win = doc.defaultView || window;
    const Ctor = win.ClipboardEvent || window.ClipboardEvent;
    const dt = new DataTransfer();
    dt.setData('text/html', html);
    dt.setData('text/plain', htmlToText(html));
    el.dispatchEvent(new Ctor('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
  }

  // 返回 'el'（写进正文编辑器）/ 'region'（写进了编辑器文档其他位置）/ ''（完全没写入）
  // 文本和图片数量都达到预期才算完成；图片仍在上传时继续等待
  // base 必须在发起粘贴前取：有些编辑器会在 paste 事件里同步写入，事后取基线会漏判
  async function waitInsert(ed, expect, expectImgs, timeout, onTick, base) {
    const step = 300;
    const el = ed.el;
    const baseText = base ? base.text : plainLen(el);
    const baseImgs = base ? base.imgs : el.querySelectorAll('img').length;
    const region = regionOf(ed);
    const regionBase =
      base && typeof base.region === 'number'
        ? base.region
        : plainLen(region) + region.querySelectorAll('img').length * 100;
    let waited = 0;
    let textOk = false;
    let hiddenWarned = false;
    while (waited <= timeout) {
      // 后台标签会被浏览器降频，编辑器和图片上传也会暂停，这里等待回前台再继续
      if (document.visibilityState === 'hidden') {
        if (!hiddenWarned) {
          hiddenWarned = true;
          log('页面已切到后台，导入暂停中，请回到公众号页面继续');
        }
        await sleep(500);
        continue;
      }
      if (hiddenWarned) {
        hiddenWarned = false;
        log('已回到前台，继续导入');
      }
      const cur = (findEditor() || ed).el;
      const gained = plainLen(cur) - baseText;
      const imgs = cur.querySelectorAll('img').length - baseImgs;
      textOk = expect >= 30 ? gained >= expect * 0.9 : gained > 0;
      const imgOk = expectImgs <= 0 || imgs >= expectImgs;
      if (textOk && imgOk) return 'el';
      const regionGain = plainLen(region) + region.querySelectorAll('img').length * 100 - regionBase;
      if (!textOk && regionGain >= Math.max(80, expect * 0.6)) return 'region';
      if (onTick) onTick(waited, Math.max(0, imgs));
      await sleep(step);
      waited += step;
    }
    if (textOk) {
      const cur = (findEditor() || ed).el;
      log(
        '等待结束：图片 ' +
          Math.max(0, cur.querySelectorAll('img').length - baseImgs) +
          '/' +
          expectImgs +
          ' 张，缺图可能是编辑器上传未完成'
      );
      return 'el';
    }
    return '';
  }

  // 正文只走一条写入路径：模拟粘贴（与人工从公众号复制粘贴一致，排版最接近原文）。
  // 不再插入任何探针文本，避免 token 残留在正文里；图片数量达标才算写完。
  async function insertArticle(ed, html) {
    const expect = htmlToText(html).replace(/\s+/g, '').length;
    const expectImgs = (html.match(/<img\b/gi) || []).length;

    const t = findEditor() || ed;
    const tRegion = regionOf(t);
    const base = {
      text: plainLen(t.el),
      imgs: t.el.querySelectorAll('img').length,
      region: plainLen(tRegion) + tRegion.querySelectorAll('img').length * 100,
    };
    focusEditor(t.doc, t.el);
    selectEnd(t.doc, t.el);
    try {
      dispatchPaste(t.doc, t.el, html);
    } catch (e) {
      log('模拟粘贴异常：' + e.message);
    }
    log('已发起粘贴：文本约 ' + expect + ' 字、图片 ' + expectImgs + ' 张，等待编辑器处理…');
    let lastTip = 0;
    const where = await waitInsert(t, expect, expectImgs, 60000, (waited, imgs) => {
      if (waited - lastTip < 5000) return;
      lastTip = waited;
      log('仍在写入（' + Math.round(waited / 1000) + 's）：图片 ' + imgs + '/' + expectImgs + ' 张');
    }, base);
    if (where === 'el') return { ok: true, method: 'paste' };
    if (where === 'region') {
      log('提示：内容已写入编辑器，但落点与预期不同，请核对排版后再保存');
      return { ok: true, method: 'paste' };
    }

    // 仅在粘贴完全没有写入时才用 insertHTML 兜底
    const t2 = findEditor() || ed;
    const t2Region = regionOf(t2);
    const base2 = {
      text: plainLen(t2.el),
      imgs: t2.el.querySelectorAll('img').length,
      region: plainLen(t2Region) + t2Region.querySelectorAll('img').length * 100,
    };
    focusEditor(t2.doc, t2.el);
    selectEnd(t2.doc, t2.el);
    try {
      t2.doc.execCommand('insertHTML', false, html);
    } catch (e) {
      log('insertHTML 异常：' + e.message);
    }
    const where2 = await waitInsert(t2, expect, expectImgs, 10000, null, base2);
    if (where2) return { ok: true, method: 'insertHTML' };
    return { ok: false, method: '' };
  }

  // ---------------- 多图文：新建内容 ----------------
  function findNewArticleBtn() {
    let hit = null;
    collectDocs().some((d) => {
      const list = textClickables(/^\+?\s*新建(内容|文章|一篇)$/, d);
      hit = innermost(list);
      return !!hit;
    });
    return hit;
  }

  function titleValue() {
    const t = findTitleField(collectDocs());
    if (!t) return '';
    const v = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' ? t.value : t.innerText || t.textContent || '';
    return String(v || '').trim();
  }

  // 新建后编辑器会切到一篇空白文章：标题为空 + 正文接近空 才算就绪
  async function waitNewArticleReady(timeout) {
    const start = Date.now();
    let blankSince = 0;
    while (Date.now() - start < timeout) {
      const ed = findEditor();
      const blank = !!ed && plainLen(ed.el) < 20 && !titleValue();
      if (blank) {
        if (!blankSince) blankSince = Date.now();
        if (Date.now() - blankSince > 600) return true;
      } else {
        blankSince = 0;
      }
      await sleep(300);
    }
    const ed = findEditor();
    return !!ed && plainLen(ed.el) < 80 && !titleValue();
  }

  async function clickNewArticle() {
    const btn = findNewArticleBtn();
    if (!btn) {
      log('未找到左侧「+ 新建内容」按钮：请在左侧手动新建一篇，或先保存草稿刷新后再试');
      return false;
    }
    realClick(btn);
    log('已点击「' + shorten((btn.textContent || '').trim(), 12) + '」，等待新文章就绪…');
    const ok = await waitNewArticleReady(15000);
    log(ok ? '新文章已就绪' : '未检测到空白新文章，将尝试继续写入，请留意左侧文章列表');
    return ok;
  }

  // ---------------- 图片插槽写入 ----------------
  async function waitImageCount(ed, target, timeout) {
    const step = 400;
    let waited = 0;
    while (waited <= timeout) {
      if (document.visibilityState === 'hidden') {
        await sleep(500);
        continue;
      }
      const cur = (findEditor() || ed).el;
      if (cur.querySelectorAll('img').length >= target) return true;
      await sleep(step);
      waited += step;
    }
    return false;
  }

  async function insertImageArticle(ed, dataUrl) {
    const before = ed.el.querySelectorAll('img').length;

    // 方式一：按图片文件粘贴，编辑器会走自己的上传流程，图片最可能被真正保存
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], 'slot_' + Date.now() + '.' + extOf(blob.type), {
        type: blob.type || 'image/png',
      });
      const dt = new DataTransfer();
      dt.items.add(file);
      const t = findEditor() || ed;
      focusEditor(t.doc, t.el);
      selectEnd(t.doc, t.el);
      const win = t.doc.defaultView || window;
      const Ctor = win.ClipboardEvent || window.ClipboardEvent;
      t.el.dispatchEvent(new Ctor('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      log('已粘贴图片（' + Math.round(blob.size / 1024) + 'KB），等待编辑器上传…');
      if (await waitImageCount(t, before + 1, 40000)) return { ok: true, method: 'paste-file' };
    } catch (e) {
      log('图片粘贴异常：' + e.message);
    }

    // 方式二：直接插入 HTML，至少保证排版里能看到这张图
    try {
      const t2 = findEditor() || ed;
      focusEditor(t2.doc, t2.el);
      selectEnd(t2.doc, t2.el);
      const html =
        '<p style="text-align:center;"><img src="' +
        dataUrl +
        '" style="max-width:100%;height:auto;" referrerpolicy="no-referrer" /></p>';
      t2.doc.execCommand('insertHTML', false, html);
      if (await waitImageCount(t2, before + 1, 15000)) return { ok: true, method: 'html' };
    } catch (e) {
      log('插入图片 HTML 异常：' + e.message);
    }
    return { ok: false, method: '' };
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

  function saveDraft(manual) {
    if (busy && manual) {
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
    realClick(target);
    log('已点击「' + (target.textContent || '').trim() + '」，请在页面上确认结果');
  }

  // 只重设封面，不重新导入正文（导入后封面没设上时用它重试）
  async function resetCover() {
    if (busy) {
      log('任务进行中，请稍候');
      return;
    }
    if (!findEditor()) {
      log('未检测到图文编辑器：请先打开要设置封面的草稿');
      return;
    }
    const firstLink = state.items.find((x) => x.kind !== 'image');
    const first = state.items.find((x) => x.cover);
    let coverUrl = first ? first.cover : '';

    setBusy(true);
    try {
      if (!coverUrl && firstLink) {
        log('本地没有封面记录，重新抓取原文封面…');
        try {
          const art = await fetchArticle(firstLink.url);
          firstLink.title = art.title || firstLink.title;
          firstLink.cover = art.cover || '';
          coverUrl = art.cover || '';
          persist();
          render();
        } catch (e) {
          log('抓取封面失败：' + e.message);
        }
      }
      log('开始重设封面（' + (coverUrl ? '原文封面：' + shorten(coverUrl, 48) : '无原文封面，改用正文图片') + '）');
      const ok = await applyCover(coverUrl);
      log(ok ? '封面已设置，请检查封面区域' : '封面仍未设置，请手动补充');
    } finally {
      setBusy(false);
    }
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
      realClick(cancel);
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
    realClick(btn);
    await sleep(typeof wait === 'number' ? wait : 600);
    return true;
  }

  async function clickTextIn(scope, re, wait) {
    if (!scope) return false;
    const btn = innermost(textClickables(re, scope));
    if (!btn) return false;
    realClick(btn);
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

  // 公众号后台是框架渲染的，很多入口只监听 mousedown/mouseup 组合事件，
  // 单纯 el.click() 可能没反应，这里补齐完整的指针事件序列
  function realClick(el) {
    if (!el) return false;
    try {
      const win = el.ownerDocument.defaultView || window;
      const P = win.PointerEvent || win.MouseEvent;
      const opts = { bubbles: true, cancelable: true, view: win };
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach((type) => {
        try {
          el.dispatchEvent(new P(type, opts));
        } catch (e) {
          /* 忽略 */
        }
      });
      el.click();
      return true;
    } catch (e) {
      return false;
    }
  }

  function isCoverScopeEl(el) {
    if (!el) return false;
    const t = el.textContent || '';
    if (!/封面/.test(t)) return false;
    return /从正文选择|从正文中|正文图片|上传封面|上传图片|选择封面|更换封面|设置封面|编辑封面|封面和摘要/.test(t);
  }

  // 设置侧栏（原创/赞赏/留言等）不是封面面板，避免误判
  function looksLikeSettings(el) {
    if (!el) return false;
    return /原创|赞赏|留言|合集|创作来源|平台推荐/.test(el.textContent || '');
  }

  // 封面选择面板可能是标准弹窗，也可能是抽屉/内嵌面板
  function findCoverScope(trigger) {
    const dialogs = dialogList().filter((el) => isCoverScopeEl(el) && !looksLikeSettings(el));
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
        if (!isShown(el) || !isCoverScopeEl(el) || looksLikeSettings(el)) return;
        if (trigger && el.contains(trigger)) return;
        const r = el.getBoundingClientRect();
        if (r.width < 240 || r.height < 160) return;
        cands.push({ el, area: r.width * r.height });
      });
    });
    cands.sort((a, b) => a.area - b.area);
    return cands.length ? cands[0].el : null;
  }

  // 封面区域（拖拽/选择封面的那个框）
  function findCoverZone() {
    const sels = ['[class*="select-cover" i]', '[class*="cover_btn" i]', '[class*="cover-btn" i]'];
    for (const sel of sels) {
      let list = [];
      try {
        list = Array.prototype.slice.call(document.querySelectorAll(sel));
      } catch (e) {
        list = [];
      }
      const hit = list.find((el) => isShown(el) && !el.closest('#mpi-host'));
      if (hit) return hit;
    }

    const nodes = [];
    collectDocs().forEach((d) => {
      let list = [];
      try {
        list = Array.prototype.slice.call(d.querySelectorAll('div, span, a, button'));
      } catch (e) {
        list = [];
      }
      list.forEach((el) => {
        if (!isShown(el)) return;
        try {
          if (el.closest('#mpi-host')) return;
        } catch (e) {
          /* 忽略 */
        }
        const t = (el.textContent || '').trim();
        if (t && t.length <= 20 && /拖拽或选择封面/.test(t)) nodes.push(el);
      });
    });
    return nodes[0] || null;
  }

  // 只在封面区域及其上级容器里找文件输入框，避免误用正文的图片上传框
  function findCoverFileInput(zone) {
    if (!zone) return null;
    let el = zone;
    for (let i = 0; i < 5 && el; i += 1) {
      try {
        const input = el.querySelector && el.querySelector('input[type="file"]');
        if (input) return input;
      } catch (e) {
        /* 忽略 */
      }
      if (el.tagName === 'LABEL' && el.htmlFor) {
        const byId = el.ownerDocument.getElementById(el.htmlFor);
        if (byId && byId.type === 'file') return byId;
      }
      el = el.parentElement;
    }

    // 兜底：只认 id/class/name 明确与封面相关的输入框
    let all = [];
    try {
      all = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
    } catch (e) {
      all = [];
    }
    return (
      all.find((input) => /cover|封面/i.test((input.id || '') + (input.className || '') + (input.name || ''))) ||
      null
    );
  }

  function coverApplied(zone) {
    if (!zone) return false;
    const box = zone.closest('[class*="setting-group" i]') || zone;
    const t = box.textContent || '';
    if (/拖拽或选择封面/.test(t)) return false;
    return !!box.querySelector('img') || collectImageTargets(box).length > 0 || /更换封面|重新选择封面/.test(t);
  }

  async function waitCoverApplied(zone, timeout) {
    const step = 300;
    let waited = 0;
    while (waited <= timeout) {
      if (coverApplied(zone)) return true;
      await sleep(step);
      waited += step;
    }
    return coverApplied(zone);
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

  // 后台下载失败时用页面上下文兜底，尽量拿到原封面图
  async function imageToDataUrl(url) {
    const viaBg = await bgDownload(url);
    if (viaBg) return viaBg;
    try {
      const res = await fetch(url, { credentials: 'omit' });
      if (!res.ok) return '';
      const blob = await res.blob();
      return await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => resolve('');
        fr.readAsDataURL(blob);
      });
    } catch (e) {
      return '';
    }
  }

  function extOf(type) {
    if (/jpe?g/i.test(type)) return 'jpg';
    if (/gif/i.test(type)) return 'gif';
    if (/webp/i.test(type)) return 'webp';
    if (/bmp/i.test(type)) return 'bmp';
    return 'png';
  }

  // 封面流程通常有 选择 -> 裁剪 -> 确定 多步，这里最多点三轮确认
  async function confirmCoverSelection(scope) {
    let clicked = false;
    for (let round = 0; round < 3; round += 1) {
      const s = findCoverScope() || scope;
      if (!s) break;
      if (!(await clickCoverTextDeep(s, /下一步|确定|完成|使用该图|使用图片|应用/, 1200))) break;
      clicked = true;
      await sleep(1000);
    }
    if (clicked && findCoverScope()) closeDialog();
    // 只要点到过确认按钮，就认为已提交，避免误判后重复上传
    return clicked;
  }

  async function coverByUpload(zone, url) {
    log('把原文封面图上传到封面区域');
    const input = findCoverFileInput(zone);
    if (!input) {
      log('封面区域未找到上传输入框，区域结构：' + shorten(zone.outerHTML || '', 180));
      return false;
    }
    const dataUrl = await imageToDataUrl(url);
    if (!dataUrl) {
      log('封面图下载失败');
      return false;
    }
    try {
      const blob = await (await fetch(dataUrl)).blob();
      if (!/^image\//i.test(blob.type || '')) {
        log('下载到的不是图片：' + (blob.type || 'unknown'));
        return false;
      }
      const type = blob.type;
      // 文件名后缀要和真实类型一致，否则微信素材校验会拒绝
      const file = new File([blob], 'cover_' + Date.now() + '.' + extOf(type), { type });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      log('已写入封面文件（' + Math.round(blob.size / 1024) + 'KB, ' + type + '）');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) {
      log('封面上传异常：' + e.message);
      return false;
    }
    await sleep(1500);
    // 上传后往往弹裁剪框，需要确认
    await confirmCoverSelection(zone);
    const ok = await waitCoverApplied(zone, 6000);
    log(ok ? '封面区域已出现预览' : '上传后仍未检测到封面预览');
    return ok;
  }

  async function dropCoverFile(zone, url) {
    log('把原文封面图拖拽到封面区域');
    const dataUrl = await imageToDataUrl(url);
    if (!dataUrl) return false;
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const type = blob.type || 'image/png';
      const file = new File([blob], 'cover_' + Date.now() + '.' + extOf(type), { type });
      const dt = new DataTransfer();
      dt.items.add(file);
      try {
        dt.setData('text/html', '<img src="' + url + '">');
        dt.setData('text/uri-list', url);
      } catch (e) {
        /* 忽略 */
      }
      const win = zone.ownerDocument.defaultView || window;
      const fire = (type2) => {
        zone.dispatchEvent(new win.DragEvent(type2, { bubbles: true, cancelable: true, dataTransfer: dt }));
      };
      fire('dragenter');
      await sleep(120);
      fire('dragover');
      await sleep(120);
      fire('drop');
    } catch (e) {
      log('拖拽上传失败：' + e.message);
      return false;
    }
    await sleep(2500);
    return waitCoverApplied(zone, 5000);
  }

  async function pasteCoverFile(zone, url) {
    log('把原文封面图粘贴到封面区域');
    const dataUrl = await imageToDataUrl(url);
    if (!dataUrl) return false;
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const type = blob.type || 'image/png';
      const file = new File([blob], 'cover_' + Date.now() + '.' + extOf(type), { type });
      const dt = new DataTransfer();
      dt.items.add(file);
      const win = zone.ownerDocument.defaultView || window;
      const Ctor = win.ClipboardEvent || window.ClipboardEvent;
      zone.dispatchEvent(new Ctor('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch (e) {
      log('粘贴封面失败：' + e.message);
      return false;
    }
    await sleep(2000);
    return waitCoverApplied(zone, 4000);
  }

  async function applyCover(coverUrl) {
    const hint = coverUrl ? '（原文封面：' + shorten(coverUrl, 56) + '）' : '';
    const zone = findCoverZone();
    if (!zone) {
      log('未定位到封面区域，请手动设置封面' + hint);
      return false;
    }
    log('封面区域：' + describeEl(zone) + '「' + shorten((zone.textContent || '').trim(), 16) + '」');
    if (!coverUrl) {
      log('未取到原文封面地址，请手动设置封面');
      return false;
    }

    // 用原文章封面图直接上传，不依赖正文图片
    if (await coverByUpload(zone, coverUrl)) {
      log('封面已使用原文封面图');
      return true;
    }
    if (await dropCoverFile(zone, coverUrl)) {
      log('封面已通过拖拽设置');
      return true;
    }
    if (await pasteCoverFile(zone, coverUrl)) {
      log('封面已通过粘贴设置');
      return true;
    }

    log('自动设置封面失败，请手动补充' + hint);
    return false;
  }

  // ---------------- 抓取解析 ----------------
  function absUrl(u) {
    let s = String(u || '').trim();
    if (!s) return '';
    if (/^\/\//.test(s)) s = 'https:' + s;
    if (/^http:\/\//i.test(s)) s = 'https://' + s.slice(7);
    return s;
  }

  const DROP_SELECTOR =
    'script, style, link, meta, iframe, object, embed, mpvoice, mpvideo, qqmusic,' +
    'mp-common-videosnap, mp-common-mpaudio, mp-common-miniprogram, mp-common-profile';

  // 仅清理正文顶部"叶子节点"里的随机标识，避免误删包裹正文的容器
  function dropNoiseTokens(content) {
    const isToken = (t) => /^[A-Za-z0-9_-]{6,24}$/.test(t) && /[A-Za-z]/.test(t) && /\d/.test(t);
    Array.prototype.slice.call(content.childNodes).slice(0, 2).forEach((n) => {
      if (n.nodeType === 3 && isToken((n.textContent || '').trim())) n.remove();
    });
    Array.prototype.slice.call(content.children).slice(0, 2).forEach((el) => {
      if (el.childElementCount !== 0) return;
      if (isToken((el.textContent || '').trim())) el.remove();
    });
  }

  // 公众号常把"逐段淡入"写成 inline 的 visibility:hidden / opacity:0，
  // 直接搬进编辑器会导致整段内容看不到，这里统一清掉
  function cleanInline(el) {
    const st = el && el.getAttribute ? el.getAttribute('style') : '';
    if (!st) return;
    const kept = [];
    st.split(';').forEach((rule) => {
      const idx = rule.indexOf(':');
      if (idx < 0) return;
      const key = rule.slice(0, idx).trim().toLowerCase();
      const val = rule.slice(idx + 1).trim();
      if (!key) return;
      if (key === 'visibility' && /^hidden$/i.test(val)) return;
      if (key === 'opacity' && parseFloat(val) === 0) return;
      if (/^animation/.test(key) || key === 'transition') return;
      kept.push(rule.trim());
    });
    if (kept.length) el.setAttribute('style', kept.join(';'));
    else el.removeAttribute('style');
  }

  function sanitizeArticle(content) {
    content.querySelectorAll(DROP_SELECTOR).forEach((n) => n.remove());
    Array.prototype.slice.call(content.querySelectorAll('*')).forEach((el) => {
      const tag = el.tagName || '';
      // 微信自定义标签（视频/音频/小程序卡片等）粘贴后只剩空块，先移除避免撑坏排版
      if (tag.indexOf('-') > -1 && /^MP/i.test(tag)) {
        el.remove();
        return;
      }
      cleanInline(el);
    });
    content.querySelectorAll('img').forEach((img) => {
      let src =
        img.getAttribute('data-src') ||
        img.getAttribute('data-backsrc') ||
        img.getAttribute('data-original') ||
        img.getAttribute('data-actualsrc') ||
        img.getAttribute('data-lazy-src') ||
        img.getAttribute('src') ||
        '';
      if ((!src || src.indexOf('data:') === 0) && img.getAttribute('srcset')) {
        const first = (img.getAttribute('srcset') || '').split(',')[0].trim().split(/\s+/)[0];
        if (first) src = first;
      }
      if (src && src.indexOf('data:') !== 0) {
        img.setAttribute('src', absUrl(src));
        // 微信图床按 referrer 防盗链，声明 no-referrer 更容易正常显示
        img.setAttribute('referrerpolicy', 'no-referrer');
      }
      ['data-src', 'data-backsrc', 'data-original', 'data-actualsrc', 'data-lazy-src'].forEach((k) =>
        img.removeAttribute(k)
      );
      if (!img.getAttribute('style')) img.setAttribute('style', 'max-width:100%;height:auto;');
    });
    cleanInline(content);
    dropNoiseTokens(content);
  }

  // 原文封面：优先页面里的 msg_cdn_url（图文消息的正式封面），其次 og:image，最后正文首图
  function pickCover(doc, content, text) {
    const metas = [];
    try {
      doc.querySelectorAll('meta').forEach((m) => {
        const k = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
        if (k === 'og:image' || k === 'twitter:image') metas.push(m.getAttribute('content') || '');
      });
    } catch (e) {
      /* 忽略 */
    }
    const fromJs = [];
    [/msg_cdn_url\s*=\s*["']([^"']+)["']/i, /"cdn_url"\s*:\s*"([^"]+)"/i, /"og:image"\s*:\s*"([^"]+)"/i].forEach((re) => {
      const m = String(text || '').match(re);
      if (m) fromJs.push(m[1]);
    });
    const first = content.querySelector('img');
    const body = first ? first.getAttribute('src') || '' : '';
    const raw = fromJs.concat(metas).find(Boolean) || body || '';
    // 页面脚本里的地址可能是 JSON 转义形式（http:\/\/...）
    return absUrl(String(raw).replace(/\\\//g, '/').replace(/&amp;/g, '&'));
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

    sanitizeArticle(content);
    const cover = pickCover(doc, content, text);
    const imgCount = content.querySelectorAll('img').length;
    const html = (content.innerHTML || '').trim();
    if (!html) throw new Error('正文为空');
    log('解析完成：' + html.length + ' 字符，图片 ' + imgCount + ' 张');
    return { title, html, cover };
  }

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

  // ---------------- 文章顺序同步 ----------------
  function normTitle(s) {
    return String(s || '').replace(/[\s\u200b\u200c\u200d]+/g, '');
  }

  function titleKey(s) {
    const t = normTitle(s);
    return t ? t.slice(0, 10) : '';
  }

  function commonAncestor(els) {
    if (!els.length) return null;
    let a = els[0];
    while (a && !els.every((e) => a.contains(e))) a = a.parentElement;
    return a;
  }

  // 识别左侧文章卡片：按标题匹配最小元素，再上溯到同一容器下的同级卡片
  // keys 为按目标顺序排列的标题匹配键（每篇约前 10 个字）
  function readArticleCards(keys) {
    if (!Array.isArray(keys) || keys.length < 2) return { cards: [], keys: keys || [] };

    const matched = [];
    collectDocs().forEach((d) => {
      let nodes = [];
      try {
        nodes = Array.prototype.slice.call(d.querySelectorAll('div, li, a, section, p, span'));
      } catch (e) {
        return;
      }
      nodes.forEach((el) => {
        if (!isShown(el)) return;
        try {
          if (el.closest('#mpi-host')) return;
        } catch (e) {
          /* 忽略 */
        }
        const text = normTitle(el.textContent);
        if (!text || text.length > 300) return;
        const idx = keys.findIndex((k) => text.indexOf(k) === 0);
        if (idx < 0) return;
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.width > 620 || r.height < 12 || r.height > 220) return;
        matched.push({ el, idx, area: r.width * r.height });
      });
    });
    if (matched.length < 2) return { cards: [], keys };

    const best = [];
    matched.forEach((m) => {
      if (!best[m.idx] || m.area < best[m.idx].area) best[m.idx] = m;
    });
    const els = best.filter(Boolean).map((m) => m.el);
    const root = commonAncestor(els);
    if (!root) return { cards: [], keys };

    const cardMap = [];
    best.forEach((m, idx) => {
      if (!m) return;
      let n = m.el;
      while (n && n.parentElement && n.parentElement !== root) n = n.parentElement;
      if (n && n.parentElement === root && !cardMap.some((x) => x.el === n)) cardMap.push({ el: n, idx });
    });
    if (cardMap.length < 2) return { cards: [], keys };

    const cards = Array.prototype.slice
      .call(root.children)
      .filter((c) => cardMap.some((x) => x.el === c))
      .map((el) => ({ el, idx: cardMap.find((x) => x.el === el).idx }));
    return { cards, keys };
  }

  function firePointer(el, type, x, y) {
    try {
      const doc = el.ownerDocument || el;
      const win = (doc && doc.defaultView) || window;
      const base = { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, button: 0 };
      let ev;
      if (type.indexOf('pointer') === 0 && win.PointerEvent) {
        ev = new win.PointerEvent(
          type,
          Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: type === 'pointerup' ? 0 : 1 }, base)
        );
      } else {
        ev = new win.MouseEvent(type, Object.assign({ buttons: type === 'mouseup' ? 0 : 1 }, base));
      }
      el.dispatchEvent(ev);
    } catch (e) {
      /* 忽略 */
    }
  }

  // 公众号后台的列表拖拽多半是鼠标事件驱动，优先走「按下 -> 移动 -> 抬起」
  async function pointerDrag(src, dst, where) {
    try {
      src.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch (e) {
      /* 忽略 */
    }
    await sleep(120);
    const a = src.getBoundingClientRect();
    const b = dst.getBoundingClientRect();
    const sx = a.left + Math.min(40, a.width / 2);
    const sy = a.top + a.height / 2;
    const tx = b.left + Math.min(40, b.width / 2);
    const ty = where === 'top' ? b.top + Math.min(6, b.height / 3) : b.top + b.height - Math.min(6, b.height / 3);
    const doc = src.ownerDocument;
    firePointer(src, 'pointerdown', sx, sy);
    firePointer(src, 'mousedown', sx, sy);
    await sleep(150);
    const steps = 10;
    for (let k = 1; k <= steps; k += 1) {
      const x = sx + ((tx - sx) * k) / steps;
      const y = sy + ((ty - sy) * k) / steps;
      firePointer(doc, 'pointermove', x, y);
      firePointer(doc, 'mousemove', x, y);
      await sleep(45);
    }
    firePointer(dst, 'pointermove', tx, ty);
    await sleep(80);
    firePointer(dst, 'pointerup', tx, ty);
    firePointer(dst, 'mouseup', tx, ty);
    await sleep(500);
  }

  // 部分新版页面用原生 HTML5 拖拽
  async function dndDrag(src, dst, where) {
    try {
      src.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch (e) {
      /* 忽略 */
    }
    await sleep(120);
    const win = src.ownerDocument.defaultView || window;
    const dt = new DataTransfer();
    const a = src.getBoundingClientRect();
    const b = dst.getBoundingClientRect();
    const y = where === 'top' ? b.top + 2 : b.top + b.height - 2;
    const fire = (el, type, yy) => {
      try {
        el.dispatchEvent(
          new win.DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: b.left + 10,
            clientY: yy,
          })
        );
      } catch (e) {
        /* 忽略 */
      }
    };
    fire(src, 'dragstart', a.top + a.height / 2);
    await sleep(150);
    fire(dst, 'dragenter', y);
    fire(dst, 'dragover', y);
    await sleep(150);
    fire(dst, 'drop', y);
    fire(src, 'dragend', y);
    await sleep(500);
  }

  function orderOk(seq) {
    const ours = seq.filter((x) => x >= 0);
    for (let i = 1; i < ours.length; i += 1) {
      if (ours[i] <= ours[i - 1]) return false;
    }
    return ours.length > 1;
  }

  async function syncOrder() {
    if (busy) return;
    const imported = state.items.filter((it) => it.articleTitle && it.status === 'ok');
    if (imported.length < 2) {
      log('至少 2 篇导入成功的文章才能排序：请先按插槽顺序导入');
      return;
    }
    const desired = imported.map((it) => titleKey(it.articleTitle)).filter(Boolean);
    if (desired.length < 2) return log('插槽标题缺失，无法匹配左侧文章');
    if (new Set(desired).size < desired.length) {
      log('存在标题相同的文章，自动匹配不可靠，请手动拖动左侧文章顺序');
      return;
    }

    setBusy(true);
    log('开始同步文章顺序：' + desired.map((k, i) => i + 1 + '.' + k).join('，'));
    try {
      for (let pass = 0; pass < 2; pass += 1) {
        let moved = 0;
        for (let target = 0; target < desired.length; target += 1) {
          const cur = readArticleCards(desired);
          if (cur.cards.length < desired.length) {
            log(
              '只识别到 ' +
                cur.cards.length +
                '/' +
                desired.length +
                ' 篇文章卡片：请手动拖动左侧文章顺序'
            );
            return;
          }
          const before = cur.cards.map((c) => c.idx).join(',');
          const at = cur.cards.findIndex((c) => c.idx === target);
          if (at < 0 || at === target) continue;
          const card = cur.cards[at];
          const dst = cur.cards[target];
          if (!card || !dst) continue;
          const where = at > target ? 'top' : 'bottom';
          await pointerDrag(card.el, dst.el, where);
          let after = readArticleCards(desired).cards.map((c) => c.idx).join(',');
          if (after === before) {
            await dndDrag(card.el, dst.el, where);
            after = readArticleCards(desired).cards.map((c) => c.idx).join(',');
          }
          if (after !== before) moved += 1;
          await sleep(300);
        }
        const check = readArticleCards(desired);
        const seq = check.cards.map((c) => c.idx);
        log('第 ' + (pass + 1) + ' 轮后顺序：' + (seq.length ? seq.map((i) => desired[i]).join(' → ') : '未识别'));
        if (orderOk(seq)) {
          log('文章顺序已与插槽一致');
          return;
        }
        if (!moved) break;
      }
      log('自动排序未完全生效：请按插槽顺序手动拖动左侧文章（' + desired.map((k, i) => i + 1 + '.' + k).join('，') + '）');
    } finally {
      setBusy(false);
    }
  }

  // ---------------- 主流程 ----------------
  async function run() {
    if (busy) return;
    if (!state.items.length) return log('插槽为空：请先添加链接或图片插槽');
    const first = findEditor();
    if (!first) return log('未检测到图文编辑器：请先点「新建图文草稿」，进入编辑页再执行');

    if (state.items.length > MAX_SLOTS) {
      const okCut = window.confirm(
        '公众号一个草稿最多 ' + MAX_SLOTS + ' 篇文章，当前有 ' + state.items.length + ' 个插槽。是否只导入前 ' + MAX_SLOTS + ' 个？'
      );
      if (!okCut) return;
      state.items.splice(MAX_SLOTS);
      persist();
      render();
    }

    if (state.items.some((it) => it.status === 'ok')) {
      if (!window.confirm('检测到上次已导入过的插槽：重复执行会在草稿里新建重复文章。是否继续？')) return;
    }
    if (plainLen(first.el) > 50) {
      if (!window.confirm('当前编辑器里已有内容：第 1 个插槽会追加到这篇文章，其余插槽会新建文章。是否继续？')) return;
    }

    setBusy(true);
    log('导入期间请保持本页面在前台：切到其他标签页、最小化或锁屏会让编辑器暂停，容易识别失败');

    try {
      state.items.forEach((it) => {
        it.status = 'idle';
        it.error = '';
      });
      render();

      const queue = state.items.slice(0, MAX_SLOTS);
      let okCount = 0;
      let failCount = 0;

      for (let i = 0; i < queue.length; i += 1) {
        const it = queue[i];
        const label = '[' + (i + 1) + '/' + queue.length + ']';

        // 1) 准备这一篇的内容
        it.status = 'fetching';
        render();
        let title = '';
        let html = '';

        if (it.kind === 'image') {
          if (!it.image) {
            it.status = 'fail';
            it.error = '图片数据已丢失，请重新添加';
            failCount += 1;
            render();
            persist();
            log(label + ' 图片数据丢失，已跳过');
            continue;
          }
          title = i + 1 + '、' + (it.title || '图片');
          it.status = 'idle';
        } else {
          if (!it.html) {
            try {
              const art = await fetchArticle(it.url);
              it.html = art.html;
              it.title = art.title || it.title;
              it.cover = art.cover || '';
              log(label + ' 抓取成功：' + shorten(art.title || it.url, 30));
            } catch (e) {
              it.status = 'fail';
              it.error = e.message;
              failCount += 1;
              render();
              persist();
              log(label + ' 抓取失败：' + e.message + '，已跳过');
              await sleep(500);
              continue;
            }
            render();
            persist();
            await sleep(300);
          }
          title = it.title || '';
          html = composeArticle(it.html || '');
        }

        // 2) 第 2 篇起先新建内容
        if (i > 0) {
          log('新建第 ' + (i + 1) + ' 篇文章…');
          const created = await clickNewArticle();
          if (!created) {
            it.status = 'fail';
            it.error = '新建文章失败';
            failCount += 1;
            render();
            persist();
            log(label + ' 未成功新建文章，后续插槽不再导入');
            break;
          }
        }

        const ed = findEditor();
        if (!ed) {
          log('编辑器消失，停止导入');
          break;
        }

        // 3) 填这一篇的标题，再写正文
        it.status = 'inserting';
        render();
        if (title) {
          it.articleTitle = title.slice(0, 64);
          if (fillTitle(title)) log(label + ' 已填充标题：' + shorten(title, 26));
          else log(label + ' 未找到标题输入框，请手动填写');
        }

        let r;
        if (it.kind === 'image') {
          r = await insertImageArticle(ed, it.image);
          if (r.ok) log(label + ' 图片已写入（' + r.method + '）');
        } else {
          r = await insertArticle(ed, html);
          if (r.ok) log(label + ' 正文已写入（' + (r.method === 'paste' ? '粘贴' : '原生插入') + '）');
        }

        if (!r.ok) {
          it.status = 'fail';
          it.error = '写入失败';
          failCount += 1;
          render();
          persist();
          log(label + ' 写入失败，已跳过');
          continue;
        }

        it.status = 'ok';
        it.error = '';
        okCount += 1;
        render();
        persist();

        // 4) 切到下一篇前先保存，避免新建文章把上一篇覆盖
        if (i < queue.length - 1) {
          saveDraft();
          await sleep(1500);
        }
      }

      log('导入结束：成功 ' + okCount + ' 篇，失败 ' + failCount + ' 个插槽');
      if (okCount > 1) log('顺序不对时：调整插槽顺序后点「同步文章顺序」，或手动拖动左侧文章');
      log('封面请点「重设封面」或手动设置，最后确认「保存草稿」');
    } finally {
      setBusy(false);
      updateEnv();
    }
  }

  // ---------------- API 模式：插件内直建草稿 ----------------
  // 抓取、图片上传、封面素材、draft/add 全部在扩展后台完成，无需本地服务
  function firstImgSrc(html) {
    const m = /<img\b[^>]*src\s*=\s*["']([^"']+)["']/i.exec(html || '');
    return m ? m[1].replace(/&amp;/g, '&') : '';
  }

  // 封面策略：原文封面 / 正文首图 / 首图优先 + 原文兜底
  function chooseCover(mode, sourceCover, firstImg) {
    if (mode === 'source') return sourceCover || firstImg;
    if (mode === 'first') return firstImg || sourceCover;
    return firstImg || sourceCover;
  }

  // 摘要只对单图文生效：auto 不传（微信自动截取），empty 显式留空，fixed 用固定文本
  function pickDigest(total) {
    if (total !== 1) return undefined;
    if (state.config.digestMode === 'empty') return '';
    if (state.config.digestMode === 'fixed') return (state.config.digestText || '').slice(0, 120);
    return undefined;
  }

  async function apiExport() {
    if (busy) return;
    if (!state.items.length) return log('插槽为空：请先添加链接或图片插槽');
    const cfg = state.config;
    if (!cfg.appid || !cfg.secret) {
      log('还没填 AppID / AppSecret：请点「打开设置」补全后再试');
      return;
    }

    const queue = state.items.slice(0, MAX_SLOTS);
    setBusy(true);
    log('API 模式：准备 ' + queue.length + ' 个插槽，由插件直接调用微信接口');
    try {
      const articles = [];
      const included = [];

      for (let i = 0; i < queue.length; i += 1) {
        const it = queue[i];
        const label = '[' + (i + 1) + '/' + queue.length + ']';

        if (it.kind === 'image' && !it.image) {
          it.status = 'fail';
          it.error = '图片数据已丢失，请重新添加';
          render();
          persist();
          log(label + ' 图片数据丢失，已跳过');
          continue;
        }

        it.status = 'fetching';
        render();
        let title = '';
        let content = '';

        if (it.kind === 'image') {
          title = (it.title || '图片' + (i + 1)).replace(/\.[^.]+$/, '').slice(0, 32);
          content = '<p><img src="' + it.image + '" /></p>';
        } else {
          if (!it.html) {
            try {
              const art = await fetchArticle(it.url);
              it.html = art.html;
              it.title = art.title || it.title;
              it.cover = art.cover || '';
            } catch (e) {
              it.status = 'fail';
              it.error = e.message;
              render();
              persist();
              log(label + ' 抓取失败：' + e.message + '，已跳过');
              continue;
            }
          }
          title = (it.title || '').slice(0, 32);
          content = it.html || '';
        }

        if (!title) title = '未命名文章' + (i + 1);
        if (!content) {
          it.status = 'fail';
          it.error = '正文为空';
          render();
          persist();
          log(label + ' 正文为空，已跳过');
          continue;
        }

        // 封面取正文（不含统一开头/结尾）的图，避免页眉图被误当封面
        const sourceCover = it.cover || (it.kind === 'image' ? it.image : '');
        const cover = chooseCover(cfg.coverMode, sourceCover, firstImgSrc(content));
        if (!cover) log(label + ' 没有找到可用封面：这一篇可能在服务端创建失败');
        const finalContent = composeArticle(content);
        articles.push({
          title,
          content: finalContent,
          coverUrl: cover,
          author: cfg.author || '',
          needOpenComment: !!cfg.needOpenComment,
          onlyFansCanComment: !!cfg.onlyFansCanComment,
        });
        included.push(it);
        it.status = 'idle';
        render();
        log(label + ' 已准备：' + shorten(title, 24) + '（' + finalContent.length + ' 字符）');
      }

      if (!articles.length) return log('没有可导出的内容');

      const digest = pickDigest(articles.length);
      if (digest !== undefined) articles[0].digest = digest;

      log('正在上传图片并创建草稿，图片多时需要等一会儿…（保持浏览器打开即可）');
      const data = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'mpi:draft', payload: { appid: cfg.appid, secret: cfg.secret, articles } }, (res) => {
            if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
            else resolve(res || { ok: false, error: '插件后台没有返回结果，请重新加载扩展后重试' });
          });
        } catch (e) {
          resolve({ ok: false, error: e.message });
        }
      });
      if (!data.ok) throw new Error(data.error || '创建草稿失败');

      let failed = 0;
      included.forEach((it, i) => {
        const d = (data.drafts || [])[i];
        if (d && d.ok === false) {
          it.status = 'fail';
          it.error = d.error || '未创建';
          failed += 1;
        } else {
          it.status = 'ok';
          it.error = '';
        }
      });
      render();
      persist();
      log('草稿已创建：media_id=' + data.media_id + '，共 ' + (data.count || articles.length - failed) + ' 篇');
      (data.drafts || []).forEach((d) => {
        if (d.ok === false) log('· 未创建：' + d.title + '（' + d.error + '）');
        else if (d.notes && d.notes.length) log('· ' + d.title + '：' + d.notes[d.notes.length - 1]);
      });
      if (failed) log('有 ' + failed + ' 个插槽未创建：修正原因后删掉已成功的插槽，再点一次即可单独补传');
      log('请到公众号后台「草稿箱」查看；正文图片与封面已上传到微信');
    } catch (e) {
      log('API 导出失败：' + e.message);
      if (/Failed to fetch|NetworkError|Load failed/i.test(e.message)) {
        log('请检查网络连接；若提示 IP 不在白名单，请到公众号后台把当前公网 IP 加入白名单');
      }
    } finally {
      setBusy(false);
      updateEnv();
    }
  }

  async function copyAll() {
    if (busy) return;
    if (!state.items.length) return log('插槽为空');
    setBusy(true);
    try {
      const parts = [];
      for (let i = 0; i < state.items.length; i += 1) {
        const it = state.items[i];
        if (it.kind === 'image') {
          log('[' + (i + 1) + '] 图片插槽不参与合并复制');
          continue;
        }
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
