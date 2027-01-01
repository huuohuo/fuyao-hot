/* 支持弹窗：关于与更新页点击「支持」后展示收款码卡片（× / Esc / 点遮罩关闭） */
(function () {
  if (window.__fuyaoSupportReady) return;
  window.__fuyaoSupportReady = true;
  var IMG_URL = (function () {
    var s = document.currentScript && document.currentScript.src;
    if (!s) {
      var all = document.getElementsByTagName('script');
      for (var i = 0; i < all.length; i++) {
        if (/shared-support\.js(\?|$)/.test(all[i].src || '')) { s = all[i].src; break; }
      }
    }
    if (s) return s.replace(/shared-support\.js(?:\?.*)?$/, 'support-qr.png');
    return 'support-qr.png';
  })();
  var maskEl = null;
  var lastFocus = null;

  function onKey(e) {
    if (e.key === 'Escape' || e.keyCode === 27) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }
  function open() {
    ensure();
    lastFocus = document.activeElement;
    maskEl.classList.add('open');
    document.addEventListener('keydown', onKey, true);
    var btn = document.getElementById('fnSupportClose');
    if (btn) { try { btn.focus(); } catch (_) {} }
  }
  function close() {
    if (!maskEl) return;
    maskEl.classList.remove('open');
    document.removeEventListener('keydown', onKey, true);
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (_) {} }
  }
  function ensure() {
    if (maskEl && document.body.contains(maskEl)) return;
    if (!document.getElementById('fnSupportStyle')) {
      var st = document.createElement('style');
      st.id = 'fnSupportStyle';
      st.textContent = [
        '#fnSupportMask{position:fixed;inset:0;z-index:100400;display:none;align-items:center;justify-content:center;padding:24px;background:rgba(15,23,42,.46);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);box-sizing:border-box}',
        '#fnSupportMask.open{display:flex}',
        '#fnSupportMask .fn-support-card{position:relative;width:min(330px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;background:#fff;border-radius:18px;box-shadow:0 18px 50px rgba(15,23,42,.28);padding:22px 18px 16px;box-sizing:border-box;text-align:center;font-family:inherit}',
        '#fnSupportMask .fn-support-close{position:absolute;top:8px;right:8px;width:32px;height:32px;border:none;border-radius:50%;background:rgba(15,23,42,.06);color:#4b5563;font-size:16px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}',
        '#fnSupportMask .fn-support-close:hover{background:rgba(15,23,42,.12);color:#111827}',
        '#fnSupportMask .fn-support-title{font-size:16px;font-weight:700;color:#1f2329;margin:2px 0 4px}',
        '#fnSupportMask .fn-support-desc{font-size:12.5px;color:#6b7280;line-height:1.6;margin:0 0 12px}',
        '#fnSupportMask .fn-support-qr{display:block;width:min(258px,100%);height:auto;margin:0 auto;border-radius:12px}',
        '#fnSupportMask .fn-support-tip{font-size:11.5px;color:#9ca3af;margin:8px 0 0}'
      ].join('\n');
      (document.head || document.documentElement).appendChild(st);
    }
    maskEl = document.createElement('div');
    maskEl.id = 'fnSupportMask';
    maskEl.setAttribute('role', 'dialog');
    maskEl.setAttribute('aria-modal', 'true');
    maskEl.setAttribute('aria-label', '支持聚焦');
    maskEl.innerHTML =
      '<div class="fn-support-card" role="document">' +
      '<button type="button" class="fn-support-close" id="fnSupportClose" aria-label="关闭" title="关闭">✕</button>' +
      '<div class="fn-support-title">支持「聚焦」</div>' +
      '<div class="fn-support-desc">如果这个工具有帮助，欢迎扫码支持，谢谢鼓励。</div>' +
      '<img class="fn-support-qr" id="fnSupportQr" alt="微信收款码" decoding="async">' +
      '<p class="fn-support-tip">微信扫码</p>' +
      '</div>';
    var qr = maskEl.querySelector('#fnSupportQr');
    if (qr) qr.src = IMG_URL;
    maskEl.addEventListener('click', function (e) {
      if (e.target === maskEl) close();
      if (e.target && e.target.closest && e.target.closest('#fnSupportClose')) close();
    });
    document.body.appendChild(maskEl);
  }

  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-fuyao-support]') : null;
    if (!t) return;
    e.preventDefault();
    open();
  });
  window.FuyaoSupport = { open: open, close: close };
})();