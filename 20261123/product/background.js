// 后台服务工作线程（自研版，无第三方依赖）
// 1. 点击工具栏图标时通知页面内面板开合
// 2. 页面内直接抓取被浏览器策略拦截时，作为备用通道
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

  // 封面图下载：由后台请求，避免页面跨域限制
  if (msg.type === 'mpi:download') {
    const cap = 10 * 1024 * 1024;
    fetch(msg.url)
      .then((res) => {
        const type = res.headers.get('content-type') || 'image/png';
        return res.arrayBuffer().then((buf) => ({ buf, type }));
      })
      .then(({ buf, type }) => {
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
