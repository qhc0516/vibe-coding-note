// 设置页：把 API 建草稿需要的信息保存到 chrome.storage.local
// 与 content/content.js 共用同一份配置（键 mpi_config_v1），保存后公众号页面立即生效
const CONFIG_KEY = 'mpi_config_v1';
const IMG_ORIGINS = ['*://*/*'];
const DEFAULTS = {
  appid: '',
  secret: '',
  author: '',
  needOpenComment: false,
  onlyFansCanComment: false,
  digestMode: 'auto', // auto=微信自动截取 | empty=留空 | fixed=固定文本
  digestText: '',
  coverMode: 'auto', // auto=正文首图优先、原文封面兜底 | source=原文封面 | first=正文首图
  headerHtml: '',
  footerHtml: '',
};

const el = (id) => document.getElementById(id);
const ui = {
  appid: el('appid'),
  secret: el('secret'),
  toggleSecret: el('toggleSecret'),
  author: el('author'),
  needOpenComment: el('needOpenComment'),
  onlyFansCanComment: el('onlyFansCanComment'),
  digestMode: el('digestMode'),
  digestText: el('digestText'),
  digestTextWrap: el('digestTextWrap'),
  coverMode: el('coverMode'),
  headerHtml: el('headerHtml'),
  footerHtml: el('footerHtml'),
  headerImgBtn: el('headerImgBtn'),
  headerImgFile: el('headerImgFile'),
  headerClear: el('headerClear'),
  footerImgBtn: el('footerImgBtn'),
  footerImgFile: el('footerImgFile'),
  footerClear: el('footerClear'),
  hfPreview: el('hfPreview'),
  grant: el('grant'),
  test: el('test'),
  save: el('save'),
  status: el('status'),
};

function normalize(raw) {
  const c = { ...DEFAULTS, ...(raw || {}) };
  ['appid', 'secret', 'author', 'digestText', 'headerHtml', 'footerHtml'].forEach((k) => {
    c[k] = String(c[k] || '').trim();
  });
  if (!['auto', 'empty', 'fixed'].includes(c.digestMode)) c.digestMode = 'auto';
  if (!['auto', 'source', 'first'].includes(c.coverMode)) c.coverMode = 'auto';
  c.needOpenComment = !!c.needOpenComment;
  c.onlyFansCanComment = !!c.onlyFansCanComment;
  return c;
}

function fill(cfg) {
  ui.appid.value = cfg.appid;
  ui.secret.value = cfg.secret;
  ui.author.value = cfg.author;
  ui.needOpenComment.checked = cfg.needOpenComment;
  ui.onlyFansCanComment.checked = cfg.onlyFansCanComment;
  ui.digestMode.value = cfg.digestMode;
  ui.digestText.value = cfg.digestText;
  ui.coverMode.value = cfg.coverMode;
  ui.headerHtml.value = cfg.headerHtml;
  ui.footerHtml.value = cfg.footerHtml;
  syncDigest();
}

function syncDigest() {
  ui.digestTextWrap.classList.toggle('hidden', ui.digestMode.value !== 'fixed');
}

function setStatus(text, kind) {
  ui.status.textContent = text;
  ui.status.className = 'status' + (kind ? ' ' + kind : '');
}

function collect() {
  return normalize({
    appid: ui.appid.value,
    secret: ui.secret.value,
    author: ui.author.value,
    needOpenComment: ui.needOpenComment.checked,
    onlyFansCanComment: ui.onlyFansCanComment.checked,
    digestMode: ui.digestMode.value,
    digestText: ui.digestText.value,
    coverMode: ui.coverMode.value,
    headerHtml: ui.headerHtml.value,
    footerHtml: ui.footerHtml.value,
  });
}

function sendMessage(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(res || { ok: false, error: '后台没有返回结果，请重新加载扩展后重试' });
      });
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

async function testConnection() {
  const cfg = collect();
  if (!cfg.appid || !cfg.secret) {
    setStatus('请先填写 AppID 和 AppSecret', 'err');
    return;
  }
  setStatus('正在校验 AppID / AppSecret…', 'busy');
  const data = await sendMessage({ type: 'mpi:verify', appid: cfg.appid, secret: cfg.secret });
  if (!data.ok) {
    setStatus('连接失败：' + (data.error || '未知错误'), 'err');
    return;
  }
  setStatus('连接正常：AppID / AppSecret 可用', 'ok');
}

function refreshGrant() {
  chrome.permissions.contains({ origins: IMG_ORIGINS }, (yes) => {
    ui.grant.disabled = !!yes;
    ui.grant.textContent = yes ? '已授权读取任意网站图片' : '授权读取任意网站图片';
  });
}

// 开头/结尾的图片：小图直接内嵌，大图压缩到 800px 宽再内嵌，避免撑爆本地存储
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

async function shrinkImage(file) {
  const raw = await readFileAsDataUrl(file);
  if (file.size <= 300 * 1024) return raw;
  if (/gif/i.test(file.type || '')) return raw;
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片解码失败'));
    el.src = raw;
  });
  const max = 800;
  const scale = Math.min(1, max / (img.width || max));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale) || max;
  canvas.height = Math.round(img.height * scale) || max;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.82);
}

async function insertImage(textarea, file) {
  if (!file) return;
  try {
    const url = await shrinkImage(file);
    const snippet = '<img src="' + url + '" style="max-width:100%;height:auto;" />';
    const start = textarea.selectionStart || textarea.value.length;
    const end = textarea.selectionEnd || textarea.value.length;
    textarea.value = textarea.value.slice(0, start) + snippet + textarea.value.slice(end);
    textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = start + snippet.length;
    if (textarea.value.length > 1.5 * 1024 * 1024) {
      setStatus('开头/结尾体积偏大，保存可能失败，建议换更小的图片', 'err');
    }
    refreshPreview();
  } catch (e) {
    setStatus('插入图片失败：' + e.message, 'err');
  }
}

let previewRoot = null;

function refreshPreview() {
  if (!ui.hfPreview) return;
  if (!previewRoot) previewRoot = ui.hfPreview.attachShadow({ mode: 'open' });
  const clean = (s) =>
    String(s || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  previewRoot.innerHTML =
    '<style>:host{display:block}body{margin:0;font:14px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329}img{max-width:100%;height:auto}</style>' +
    '<div style="max-width:100%;overflow:hidden;">' +
    clean(ui.headerHtml.value) +
    '<div style="margin:14px 0;padding:12px;border:1px dashed #dcdfe6;border-radius:6px;color:#a8abb2;font-size:12px;text-align:center;">正文内容区域</div>' +
    clean(ui.footerHtml.value) +
    '</div>';
}

function bind() {
  ui.save.addEventListener('click', () => {
    const cfg = collect();
    chrome.storage.local.set({ [CONFIG_KEY]: cfg }, () => {
      if (chrome.runtime.lastError) {
        setStatus('保存失败：' + chrome.runtime.lastError.message, 'err');
        return;
      }
      setStatus('已保存，公众号页面立即生效', 'ok');
    });
  });

  ui.test.addEventListener('click', testConnection);
  ui.digestMode.addEventListener('change', syncDigest);

  ui.grant.addEventListener('click', () => {
    chrome.permissions.request({ origins: IMG_ORIGINS }, (granted) => {
      if (chrome.runtime.lastError) {
        setStatus('授权失败：' + chrome.runtime.lastError.message, 'err');
        return;
      }
      setStatus(granted ? '已授权读取任意网站图片' : '未授权：非微信图床的图片会被跳过', granted ? 'ok' : '');
      refreshGrant();
    });
  });

  ui.headerImgBtn.addEventListener('click', () => ui.headerImgFile.click());
  ui.footerImgBtn.addEventListener('click', () => ui.footerImgFile.click());
  ui.headerImgFile.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    insertImage(ui.headerHtml, file);
  });
  ui.footerImgFile.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    insertImage(ui.footerHtml, file);
  });
  ui.headerClear.addEventListener('click', () => {
    ui.headerHtml.value = '';
    refreshPreview();
  });
  ui.footerClear.addEventListener('click', () => {
    ui.footerHtml.value = '';
    refreshPreview();
  });
  ui.headerHtml.addEventListener('input', refreshPreview);
  ui.footerHtml.addEventListener('input', refreshPreview);

  ui.toggleSecret.addEventListener('click', () => {
    const hidden = ui.secret.type === 'password';
    ui.secret.type = hidden ? 'text' : 'password';
    ui.toggleSecret.textContent = hidden ? '隐藏' : '显示';
  });

  // 仅粉丝可评论依赖评论已打开，避免保存出无效组合
  ui.onlyFansCanComment.addEventListener('change', () => {
    if (ui.onlyFansCanComment.checked) ui.needOpenComment.checked = true;
  });
  ui.needOpenComment.addEventListener('change', () => {
    if (!ui.needOpenComment.checked) ui.onlyFansCanComment.checked = false;
  });
}

function init() {
  bind();
  refreshGrant();
  chrome.storage.local.get(CONFIG_KEY, (res) => {
    const cfg = normalize(res && res[CONFIG_KEY]);
    fill(cfg);
    refreshPreview();
    setStatus(cfg.appid && cfg.secret ? '已读取已保存的配置' : '尚未配置 AppID / AppSecret');
  });
}

init();
