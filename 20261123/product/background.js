// 后台服务工作线程（自研版，零第三方依赖）
// 1. 点击工具栏图标时通知页面内面板开合
// 2. 在插件内部直接调用微信草稿箱接口：上传正文图片、上传封面、创建草稿
//    （原 product/server 的本地中转逻辑已内置到这里，不再需要 Node / PowerShell）
// 3. 页面内直接抓取被浏览器策略拦截时，作为备用通道

const WX_API = 'https://api.weixin.qq.com';
const MAX_ARTICLES = 8;
const IMG_LIMIT = 10 * 1024 * 1024;
const tokenCache = new Map(); // appid -> { value, expires }

const ERROR_HINTS = {
  40164: '调用 IP 不在白名单：请到微信开发者平台「我的业务 → 公众号 → 基础信息」里把当前公网 IP 加进 API IP 白名单',
  48001: '接口未授权：当前账号没有该接口权限（个人主体订阅号只能用草稿箱，不能发布）',
  40001: 'access_token 无效，请检查设置页的 AppID / AppSecret',
  40013: 'AppID 不合法，请核对设置页里的 AppID',
  40125: 'AppSecret 不正确，请在公众号后台重置后重新填写',
  42001: 'access_token 已过期，请重试',
  45009: '接口调用超过频率限制，请稍后再试',
  53404: '账号已被限制带货能力',
  53405: '插入商品信息有误',
};

function explain(j) {
  if (!j || !j.errcode) return '';
  const tip = ERROR_HINTS[j.errcode] ? '（' + ERROR_HINTS[j.errcode] + '）' : '';
  return 'errcode=' + j.errcode + ' errmsg=' + (j.errmsg || '') + tip;
}

function resolveCred(src) {
  const appid = String((src && src.appid) || '').trim();
  const secret = String((src && src.secret) || '').trim();
  if (!appid || !secret) throw new Error('未填写 AppID / AppSecret：请在插件设置页补全');
  return { appid, secret };
}

async function getToken(cred, force) {
  const cached = tokenCache.get(cred.appid);
  if (!force && cached && Date.now() < cached.expires) return cached.value;
  const url =
    WX_API +
    '/cgi-bin/token?grant_type=client_credential&appid=' +
    encodeURIComponent(cred.appid) +
    '&secret=' +
    encodeURIComponent(cred.secret);
  const res = await fetch(url);
  const j = await res.json().catch(() => ({ errcode: -1, errmsg: '返回不是 JSON' }));
  if (!j.access_token) throw new Error('获取 access_token 失败：' + explain(j));
  const item = { value: j.access_token, expires: Date.now() + Math.max(60, (j.expires_in || 7200) - 300) * 1000 };
  tokenCache.set(cred.appid, item);
  return item.value;
}

// 统一调微信接口：token 失效时自动刷新重试一次
async function wxCall(pathname, makeOpts, cred) {
  let last = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getToken(cred, attempt > 0);
    const opts = makeOpts ? makeOpts() : {};
    const url = WX_API + pathname + (pathname.indexOf('?') >= 0 ? '&' : '?') + 'access_token=' + encodeURIComponent(token);
    const res = await fetch(url, opts);
    const j = await res.json().catch(() => ({ errcode: -1, errmsg: '返回不是 JSON' }));
    last = j;
    if (j.errcode === 40001 || j.errcode === 42001) continue;
    return j;
  }
  throw new Error('access_token 刷新后仍失败：' + explain(last));
}

function extOf(type) {
  if (/jpe?g/i.test(type)) return 'jpg';
  if (/gif/i.test(type)) return 'gif';
  if (/webp/i.test(type)) return 'webp';
  if (/bmp/i.test(type)) return 'bmp';
  return 'png';
}

function decodeDataUrl(src) {
  const m = /^data:([^;]+);base64,([\s\S]+)$/i.exec(src);
  if (!m) return null;
  const bin = atob(m[2].replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const type = m[1] || 'image/png';
  return { blob: new Blob([bytes], { type }), type };
}

async function fetchImage(src) {
  let res;
  try {
    // 带公众号 referrer，避免图片站按防盗链返回占位图或 403
    res = await fetch(src, { referrer: 'https://mp.weixin.qq.com/' });
  } catch (e) {
    // referrer 不被允许时退回普通请求
    res = await fetch(src);
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const type = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
  if (!/^image\//i.test(type)) throw new Error('不是图片：' + type);
  const blob = await res.blob();
  if (!blob.size) throw new Error('图片为空');
  if (blob.size > IMG_LIMIT) throw new Error('图片超过 10MB');
  return { blob, type };
}

function readImage(src) {
  if (!src) return Promise.reject(new Error('图片地址为空'));
  if (src.startsWith('data:')) {
    const img = decodeDataUrl(src);
    return img ? Promise.resolve(img) : Promise.reject(new Error('dataURL 解析失败'));
  }
  return fetchImage(src);
}

async function uploadBodyImage(img, cred) {
  const j = await wxCall('/cgi-bin/media/uploadimg', () => {
    const fd = new FormData();
    fd.append('media', img.blob, 'img.' + extOf(img.type));
    return { method: 'POST', body: fd };
  }, cred);
  if (!j.url) throw new Error('正文图片上传失败：' + explain(j));
  return j.url;
}

async function uploadCover(img, cred) {
  const j = await wxCall('/cgi-bin/material/add_material?type=image', () => {
    const fd = new FormData();
    fd.append('media', img.blob, 'cover.' + extOf(img.type));
    return { method: 'POST', body: fd };
  }, cred);
  if (!j.media_id) throw new Error('封面上传失败：' + explain(j));
  return j.media_id;
}

function firstImgSrc(html) {
  const m = /<img\b[^>]*src\s*=\s*["']([^"']+)["']/i.exec(html || '');
  return m ? m[1].replace(/&amp;/g, '&') : '';
}

// 正文里的图片必须先落在微信图床，外链会被过滤；失败的图片整块删掉，避免留下破图
async function rewriteImages(html, report, cred) {
  const re = /<img\b[^>]*>/gi;
  const tags = html.match(re) || [];
  const cache = new Map();
  let index = 0;
  for (const tag of tags) {
    const m = /src\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!m) continue;
    const src = m[1].replace(/&amp;/g, '&').trim();
    if (!src || cache.has(src)) continue;
    index += 1;
    if (index > 60) {
      cache.set(src, '');
      report.push('图片数量超过 60 张，后续图片已移除');
      continue;
    }
    try {
      const img = await readImage(src);
      cache.set(src, await uploadBodyImage(img, cred));
    } catch (e) {
      cache.set(src, '');
      const msg = /Failed to fetch|NetworkError|Load failed/i.test(e.message)
        ? '图片域名未授权或无法访问（可在设置页授权任意网站图片）：' + src.slice(0, 80)
        : e.message;
      report.push('图片上传失败：' + msg);
    }
  }
  return html.replace(re, (tag) => {
    const m = /src\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!m) return tag;
    const src = m[1].replace(/&amp;/g, '&').trim();
    if (!cache.has(src)) return tag;
    const url = cache.get(src);
    if (!url) return '';
    return tag.replace(/src\s*=\s*["'][^"']+["']/i, 'src="' + url + '"');
  });
}

async function buildOne(input, cred) {
  const report = [];
  const title = String(input.title || '').trim().slice(0, 32);
  if (!title) throw new Error('标题为空');
  const content = String(input.content || '').replace(/<script[\s\S]*?<\/script>/gi, '');
  if (!content.trim()) throw new Error('正文为空');
  // 图片会先转存到微信图床，base64 大图会显著撑大字符数；先按去掉 img 标签的文本粗判，避免白传图片
  const textLen = content.replace(/<img\b[^>]*>/gi, '').length;
  if (textLen >= 20000) throw new Error('正文去掉图片后仍有 ' + textLen + ' 字符，超过微信 2 万字符上限');

  const coverSrc = input.coverUrl || firstImgSrc(content);
  const html = await rewriteImages(content, report, cred);
  // 图片换成微信图床短链后再按最终内容校验
  if (html.length >= 20000) throw new Error('正文 ' + html.length + ' 字符，超过微信 2 万字符上限');
  const bytes = new TextEncoder().encode(html).length;
  if (bytes >= 1024 * 1024) throw new Error('正文约 ' + Math.ceil(bytes / 1024) + 'KB，超过微信 1MB 上限');

  let thumb = '';
  try {
    const img = await readImage(coverSrc);
    thumb = await uploadCover(img, cred);
  } catch (e) {
    throw new Error('封面失败：' + e.message);
  }

  const author = String(input.author || '').trim().slice(0, 16);
  const article = {
    article_type: 'news',
    title,
    content: html,
    thumb_media_id: thumb,
    need_open_comment: input.needOpenComment ? 1 : 0,
    only_fans_can_comment: input.onlyFansCanComment ? 1 : 0,
  };
  if (author) article.author = author;
  const sourceUrl = String(input.contentSourceUrl || '').trim();
  if (sourceUrl && sourceUrl.length <= 1024) article.content_source_url = sourceUrl;
  // 摘要只对单图文生效：显式传空字符串表示「留空」，不传则由微信自动截取
  if (input.digest !== undefined && input.digest !== null && input.articleCount === 1) {
    article.digest = String(input.digest).slice(0, 120);
  }
  return { article, report };
}

async function createDraft(payload) {
  const cred = resolveCred(payload);
  const inputs = Array.isArray(payload.articles) ? payload.articles : [];
  if (!inputs.length) throw new Error('没有要创建的内容');
  if (inputs.length > MAX_ARTICLES) throw new Error('一个草稿最多 ' + MAX_ARTICLES + ' 篇');

  const drafts = [];
  const articles = [];
  for (const input of inputs) {
    const title = String(input.title || '').trim().slice(0, 32) || '未命名文章';
    try {
      const built = await buildOne({ ...input, articleCount: inputs.length }, cred);
      articles.push(built.article);
      drafts.push({ title, ok: true, notes: built.report.slice(0, 6) });
    } catch (e) {
      drafts.push({ title, ok: false, error: e.message });
    }
  }

  if (!articles.length) return { ok: false, error: '所有文章都没能准备好', drafts };

  const j = await wxCall('/cgi-bin/draft/add', () => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ articles }),
  }), cred);
  if (!j.media_id) return { ok: false, error: '新增草稿失败：' + explain(j), drafts };
  return { ok: true, media_id: j.media_id, count: articles.length, drafts };
}

async function handleVerify(msg, sendResponse) {
  try {
    const cred = resolveCred(msg);
    await getToken(cred, true);
    sendResponse({ ok: true, appid: cred.appid });
  } catch (e) {
    sendResponse({ ok: false, error: e.message });
  }
}

async function handleDraft(payload, sendResponse) {
  // 上传图片可能耗时，定时调用扩展接口避免服务工作线程被提前回收
  const keep = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  try {
    sendResponse(await createDraft(payload));
  } catch (e) {
    sendResponse({ ok: false, error: e.message });
  } finally {
    clearInterval(keep);
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'mpi:toggle' });
  } catch (e) {
    // 非公众号后台页面没有注入面板，忽略
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // 面板上的「打开设置」：内容脚本不能直接调用 openOptionsPage，转交后台
  if (msg.type === 'mpi:openOptions') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return;
  }

  // 设置页「测试连接」
  if (msg.type === 'mpi:verify') {
    handleVerify(msg, sendResponse);
    return true;
  }

  // 面板「创建草稿（API）」：图片上传、封面素材、draft/add 全部在插件内完成
  if (msg.type === 'mpi:draft') {
    handleDraft(msg.payload || {}, sendResponse);
    return true;
  }

  // 封面图下载：由后台请求，避免页面跨域限制
  if (msg.type === 'mpi:download') {
    const cap = 10 * 1024 * 1024;
    // 带公众号 referrer，避免图片站按防盗链返回占位图或 403
    fetch(msg.url, { referrer: 'https://mp.weixin.qq.com/', referrerPolicy: 'no-referrer-when-downgrade' })
      .then((res) => {
        const type = res.headers.get('content-type') || '';
        return res.arrayBuffer().then((buf) => ({ buf, type }));
      })
      .then(({ buf, type }) => {
        if (!/^image\//i.test(type)) {
          sendResponse({ ok: false, error: '不是图片：' + (type || 'unknown') });
          return null;
        }
        if (buf.byteLength < 1024) {
          sendResponse({ ok: false, error: '图片过小，可能是占位图' });
          return null;
        }
        if (buf.byteLength > cap) {
          sendResponse({ ok: false, error: '图片超过 10MB' });
          return null;
        }
        const bytes = new Uint8Array(buf);
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        sendResponse({ ok: true, dataUrl: 'data:' + type + ';base64,' + btoa(bin) });
        return null;
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type !== 'mpi:fetch') return;
  const timer = setTimeout(() => sendResponse({ ok: false, error: 'timeout' }), 15000);
  fetch(msg.url, { credentials: 'include' })
    .then((res) => res.text())
    .then((text) => {
      clearTimeout(timer);
      sendResponse({ ok: true, text });
    })
    .catch((err) => {
      clearTimeout(timer);
      sendResponse({ ok: false, error: String(err) });
    });
  return true;
});
