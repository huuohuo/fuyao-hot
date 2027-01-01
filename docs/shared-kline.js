/* ============================================================================
 * shared-kline.js — 全站唯一 K 线弹窗实现（PC / 安卓 / iOS 共用）
 *
 * 用法：  FuyaoKline.open(code, name)         code 形如 600839.SH
 *         FuyaoKline.close()
 *
 * 取数：  ① GET /api/kline?code=XXX&days=0   （本机服务 / APK 原生桥，Key 在服务端）
 *         ② 失败时回退官方接口 prices/historical（读 localStorage 的 fuyao_api_key 等）
 *
 * 配色：  读宿主页面的 CSS 变量（--accent / --up / --down / --text / --dim / --line / --panel），
 *         自动识别 body.on-light，保证和进入前的页面同色系。
 * 配置：  均线 / 量均 存 localStorage['fuyao_kline_ma']，各端一致。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.FuyaoKline) return;

  var MA_COLORS  = ['#ffd54f', '#4fc3f7', '#ba68c8', '#4db6ac', '#ff8a65', '#90a4ae'];
  var VMA_COLORS = ['#ffd54f', '#4fc3f7', '#ba68c8'];
  var LIMIT_COLOR = { up: '#FFD700', open: '#FF69B4', down: '#800080', rebound: '#808080' };
  var MA_DEFAULT = [5, 10, 20, 30, 0, 0];
  var VMA_DEFAULT = [5, 10, 0];
  /* 分时图只画「价格 + 均价」两条线。均线是 K 线的指标，
     塞进分时只会糊成一团，和同花顺/东财/通达信的分时口径也不一致。 */
  var RANGES = [['1y', '1 年', 245], ['6m', '半年', 122], ['3m', '3 月', 62], ['1m', '1 月', 22]];
  var CFG_KEY = 'fuyao_kline_ma';
  var API_BASE = 'https://fuyao.aicubes.cn';

  var st = {
    opened: false, code: '', name: '', items: [], reqId: 0,
    view: { start: 0, len: 0 }, ma: MA_DEFAULT.slice(), vma: VMA_DEFAULT.slice(),
    range: '3m', hover: -1, pinned: -1, pinDate: '',
    mode: 'day', minDate: '', min: null, minReq: 0, minHover: -1,
    /* 名次切换：nav 是当前榜单 [{code,name,price,changePct,heat}]，navIdx 是当前这只的序号(0 基) */
    nav: null, navIdx: -1,
    /* 左侧分时预览列表：sideDate 是分时/热度对应交易日，quoteMap 是那天的价格/涨幅/热度缓存 */
    sideDate: '', quoteMap: null, quoteDate: '', quoteAt: 0, sideQuoteKey: '', sideSig: '', quoteLoading: '', sideOld: false,
    sideReady: false,
    /* 分时副图开关：macd / amt（成交对比），存本地 */
    minInd: { macd: false, amt: false }, minPrev: null, minPrevKey: '',
    /* 技术指标：boll 叠在主图，其余各占一条副图。副图最多同时开两条，
       再多就把图表压成纸条了，超出的按顺序忽略。 */
    ind: {
      macd: { on: false, p1: 12, p2: 26, p3: 9 },
      kdj: { on: true, p1: 9, p2: 3, p3: 3 },
      rsi: { on: false, p1: 6, p2: 12, p3: 24 },
      boll: { on: false, p1: 20, p2: 2 }
    }
  };

  /* ---------------- 小工具 ---------------- */
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  /* MACD 量级从 1e-4 到 1 都有：固定两位小数会全写成 0.00。
     精度按整个副图的量级统一取（三根线同一个精度才好看），
     小于最小刻度的一半直接归零，避免出现 -0.0000。 */
  function fxMacd(v, mag) {
    if (!isFinite(v)) return '0.00';
    var a = Math.abs(mag == null ? v : mag);
    var d = a >= 1 ? 2 : (a >= 0.01 ? 3 : 4);
    var pow = Math.pow(10, d);
    var r = Math.round(v * pow) / pow;
    if (Math.abs(r) < 1 / pow) r = 0;
    return r.toFixed(d);
  }
  function fmtVol(v) {
    if (!v) return '0';
    if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
    if (v >= 1e4) return (v / 1e4).toFixed(0) + '万';
    return String(Math.round(v));
  }
  /* 成交额：元为单位，按亿/万自适应 */
  function fmtAmt(v) {
    if (!v) return '0';
    if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
    if (v >= 1e4) return (v / 1e4).toFixed(0) + '万';
    return String(Math.round(v));
  }
  function fmtDate(t) {
    var d = new Date(t);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function dateWithWeek(t) {
    var d = new Date(t);
    var wd = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    return fmtDate(t) + ' 周' + wd;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function movAvg(arr, n) {
    var out = new Array(arr.length).fill(null), sum = 0;
    for (var i = 0; i < arr.length; i++) {
      sum += arr[i];
      if (i >= n) sum -= arr[i - n];
      if (i >= n - 1) out[i] = sum / n;
    }
    return out;
  }

  /* ---------------- 技术指标计算 ----------------
     口径按通达信训练习惯：
     EMA 递推用 2/(n+1)；MACD 柱 = (DIF-DEA)*2；KDJ 的 K/D 从 50 起递推，
     RSI 用 Wilder 平滑（SMA），BOLL 用样本标准差。全部返回与输入等长的数组，
     预热段为 null，画图时跳过。 */
  function calcEMA(arr, n) {
    var out = new Array(arr.length).fill(null);
    if (!arr.length || n <= 0) return out;
    var k = 2 / (n + 1), prev = null;
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i];
      if (v == null) { out[i] = prev; continue; }
      prev = prev == null ? v : prev + k * (v - prev);
      out[i] = prev;
    }
    return out;
  }

  function calcMACD(closes, fast, slow, signal) {
    fast = fast > 0 ? fast : 12; slow = slow > 0 ? slow : 26; signal = signal > 0 ? signal : 9;
    if (slow <= fast) slow = fast + 1;
    var ef = calcEMA(closes, fast), es = calcEMA(closes, slow);
    var dif = closes.map(function (_, i) {
      return (ef[i] == null || es[i] == null) ? null : ef[i] - es[i];
    });
    var dea = calcEMA(dif.map(function (v) { return v == null ? 0 : v; }), signal);
    var hist = dif.map(function (v, i) {
      return (v == null || dea[i] == null) ? null : (v - dea[i]) * 2;
    });
    return { dif: dif, dea: dea, hist: hist };
  }

  function calcKDJ(items, n, k3, d3) {
    n = n > 0 ? n : 9; k3 = k3 > 0 ? k3 : 3; d3 = d3 > 0 ? d3 : 3;
    var len = items.length, K = new Array(len).fill(null), D = new Array(len).fill(null), J = new Array(len).fill(null);
    var pk = 50, pd = 50;
    for (var i = 0; i < len; i++) {
      var s = Math.max(0, i - n + 1), hh = -Infinity, ll = Infinity;
      for (var j = s; j <= i; j++) {
        var it = items[j];
        if (it.h > hh) hh = it.h;
        if (it.l < ll) ll = it.l;
      }
      var rsv = hh === ll ? 50 : ((items[i].c - ll) / (hh - ll)) * 100;
      /* 港股/ST 停牌会把区间压成一条线，rsv 给 50 兜住，避免 NaN 传到画布 */
      if (!isFinite(rsv)) rsv = 50;
      pk = (pk * (k3 - 1) + rsv) / k3;
      pd = (pd * (d3 - 1) + pk) / d3;
      K[i] = pk; D[i] = pd; J[i] = 3 * pk - 2 * pd;
    }
    return { k: K, d: D, j: J };
  }

  function calcRSI(closes, n) {
    n = n > 0 ? n : 6;
    var len = closes.length, out = new Array(len).fill(null);
    if (len < 2) return out;
    var up = 0, dn = 0, au = 0, ad = 0;
    for (var i = 1; i < len; i++) {
      var ch = closes[i] - closes[i - 1];
      var g = ch > 0 ? ch : 0, l = ch < 0 ? -ch : 0;
      if (i <= n) {
        up += g; dn += l;
        if (i === n) {
          au = up / n; ad = dn / n;
          out[i] = (au + ad) === 0 ? 50 : (au / (au + ad)) * 100;
        }
      } else {
        au = (au * (n - 1) + g) / n;
        ad = (ad * (n - 1) + l) / n;
        out[i] = (au + ad) === 0 ? 50 : (au / (au + ad)) * 100;
      }
    }
    return out;
  }

  function calcBOLL(closes, n, mult) {
    n = n > 0 ? n : 20; mult = mult > 0 ? mult : 2;
    var mid = movAvg(closes, n);
    var upper = new Array(closes.length).fill(null), lower = new Array(closes.length).fill(null);
    for (var i = 0; i < closes.length; i++) {
      if (mid[i] == null) continue;
      var s = 0;
      for (var j = i - n + 1; j <= i; j++) s += Math.pow(closes[j] - mid[i], 2);
      var sd = Math.sqrt(s / n);
      upper[i] = mid[i] + mult * sd;
      lower[i] = mid[i] - mult * sd;
    }
    return { mid: mid, upper: upper, lower: lower };
  }

  /* 板块涨跌停幅度。ST 必须按 5% 算，否则 4.53 这种 ST 一字跌停会被 10% 口径
     算成 +11% 反而标成「涨停」（603778 就踩过这个坑）。摘帽当天名字还带 ST 时，
     下面的判定会退化成「不标板」，不会把方向搞反。 */
  function limitPct(code, name) {
    var c = String(code || '').split('.')[0];
    var n = String(name || '').toUpperCase();
    if (n.indexOf('ST') >= 0) return 0.05;
    if (c.indexOf('30') === 0 || c.indexOf('68') === 0) return 0.2;
    if (c.indexOf('8') === 0 || c.indexOf('4') === 0 || c.indexOf('920') === 0) return 0.3;
    if (c.indexOf('000') === 0 && /\.(SH)$/.test(code)) return 0;   // 指数不判涨跌停
    return 0.1;
  }
  /* 有效板幅：名字带 ST 但当天实际走了 10% 的（摘帽首日、或名称读的是旧名），
     按 10% 判；连 10% 都装不下的说明昨收仍可疑，返回 0 = 这张图不标涨跌停，
     宁可只说「涨了 9.94%」，也不把跌停标成涨停。 */
  function effLimitPct(code, name, devPct) {
    var base = limitPct(code, name);
    if (!base) return 0;
    var n = String(name || '').toUpperCase();
    var cands = n.indexOf('ST') >= 0 ? [0.05, 0.1] : [base];
    for (var i = 0; i < cands.length; i++) {
      if (cands[i] * 100 >= devPct - 0.3) return cands[i];
    }
    return 0;
  }
  function limitColor(items, i, code, name) {
    var it = items[i];
    var prev = i > 0 ? items[i - 1].c : it.o;
    var lp = limitPct(code, name);
    if (!lp || !prev) return null;
    /* 涨跌停价按分四舍五入后再比；加 1e-6 抵消浮点误差，
       否则 22.65*0.9=20.384999999999998 会被舍成 20.38，导致真实跌停 20.39 判不出来 */
    var up = Math.round(prev * (1 + lp) * 100 + 1e-6) / 100;
    var dn = Math.round(prev * (1 - lp) * 100 + 1e-6) / 100;
    var eps = 0.005;
    if (it.c >= up - eps) return LIMIT_COLOR.up;
    if (it.h >= up - eps && it.c < up - eps) return LIMIT_COLOR.open;
    if (it.c <= dn + eps) return LIMIT_COLOR.down;
    if (it.l <= dn + eps && it.c > dn + eps) return LIMIT_COLOR.rebound;
    return null;
  }

  /* ---------------- 主题：跟宿主页面同色系 ---------------- */
  /* 判断一个 CSS 颜色是深底还是浅底。dashboard 是「浅色页面 + 深色 K 线卡片」，
     只看 body 的 on-light 会把深色卡片当浅色处理，价格线画成深墨色直接糊没。 */
  function isLightColor(c) {
    if (!c) return false;
    var m = /^#([0-9a-f]{6})$/i.exec(c);
    if (m) {
      var r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) > 140;
    }
    var m3 = /^#([0-9a-f]{3})$/i.exec(c);
    if (m3) {
      var h = m3[1];
      return isLightColor('#' + h[0] + h[0] + h[1] + h[1] + h[2] + h[2]);
    }
    var mm = /rgba?\(([^)]+)\)/i.exec(c);
    if (mm) {
      var p = mm[1].split(',').map(function (x) { return parseFloat(x); });
      return (0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]) > 140;
    }
    return false;
  }

  function palette() {
    var b = document.body, cs = getComputedStyle(b);
    var pick = function (n, d) { var v = (cs.getPropertyValue(n) || '').trim(); return v || d; };
    var panel = pick('--panel', '#141d2f');
    /* 主题判断以页面为准：dashboard 在浅色背景下 body 带 on-light，
       但 --panel 变量仍是深色默认值，只按变量判会把弹窗做成黑底，和整页白卡片脱节。
       两者任一为浅色就用浅色面板。 */
    var light = b.classList.contains('on-light') || isLightColor(panel);
    var accent = pick('--accent', '#ff9a5e');
    return {
      light: light,
      accent: accent,
      up: pick('--up', '#ff5252'),
      down: pick('--down', '#00e676'),
      text: light ? '#16202e' : '#e6edf7',
      dim: light ? '#5b7089' : '#8fa3c0',
      line: light ? 'rgba(0,0,0,.12)' : 'rgba(255,255,255,.08)',
      panel: light ? '#ffffff' : panel,
      track: light ? 'rgba(0,0,0,.05)' : 'rgba(255,255,255,.06)'
    };
  }
  function hexA(hex, a) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
    var r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }
  function withAlpha(c, a) {
    var s = String(c || '').trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (m) {
      var h = m[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return 'rgba(' + parseInt(h.slice(0, 2), 16) + ',' + parseInt(h.slice(2, 4), 16) + ',' +
        parseInt(h.slice(4, 6), 16) + ',' + a + ')';
    }
    var r = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(s);
    if (r) return 'rgba(' + r[1] + ',' + r[2] + ',' + r[3] + ',' + a + ')';
    return s;
  }

  /* ---------------- 样式（一次性注入） ---------------- */
  function injectCss() {
    if (document.getElementById('fkStyle')) return;
    var css = [
      '#fkModal{position:fixed;inset:0;z-index:100200;display:none;align-items:center;justify-content:center;',
      '  padding:12px;background:rgba(6,10,16,.72)}',
      '#fkModal.fk-show{display:flex}',
      'body.fk-open{overflow:hidden}',
      '#fkModal .fk-card{position:relative;width:min(1440px,86vw);max-height:calc(100vh - 96px);display:flex;',
      '  flex-direction:row;border-radius:18px;background:var(--fk-panel);border:1px solid var(--fk-line);',
      '  box-shadow:0 28px 80px rgba(0,0,0,.55);color:var(--fk-text);overflow:hidden;',
      '  font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
      '#fkModal.fk-light .fk-card{box-shadow:0 26px 70px rgba(15,28,48,.22),0 2px 10px rgba(15,28,48,.06);',
      '  border-color:rgba(15,28,48,.10)}',
      '#fkModal .fk-main{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;background:var(--fk-panel)}',
      /* 左侧：分时走势预览列表（参考同花顺展开 K 线左侧列表） */
      '#fkModal .fk-side{display:flex;flex-direction:column;flex:0 0 clamp(288px,23vw,352px);min-width:0;',
      '  border-right:1px solid var(--fk-line);background:var(--fk-side-bg);overflow:hidden}',
      '#fkModal .fk-card.fk-noside .fk-side{display:none!important}',
      '#fkModal .fk-side-head{display:flex;align-items:center;justify-content:space-between;gap:8px;height:46px;',
      '  flex:0 0 46px;padding:0 10px 0 16px;border-bottom:1px solid var(--fk-line);font-size:12px;font-weight:600;',
      '  color:var(--fk-dim);letter-spacing:.35px;white-space:nowrap}',
      '#fkModal .fk-side-ic{width:26px;height:26px;border-radius:7px;border:1px solid transparent;background:transparent;',
      '  color:var(--fk-dim);cursor:pointer;padding:0;display:inline-flex;align-items:center;justify-content:center;',
      '  transition:background .12s,color .12s}',
      '#fkModal .fk-side-ic:hover{color:var(--fk-text);border-color:var(--fk-line);background:var(--fk-hover)}',
      '#fkModal .fk-side-list{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;',
      '  scrollbar-width:thin;scrollbar-color:var(--fk-scroll) transparent}',
      '#fkModal .fk-side-list::-webkit-scrollbar{width:6px;height:6px}',
      '#fkModal .fk-side-list::-webkit-scrollbar-thumb{background:var(--fk-scroll);border-radius:99px}',
      '#fkModal .fk-side-list::-webkit-scrollbar-track{background:transparent}',
      '#fkModal .fk-srow{display:grid;grid-template-columns:minmax(0,1fr) 92px 74px;align-items:center;gap:10px;',
      '  width:100%;height:74px;padding:0 12px 0 14px;border:0;border-bottom:1px solid var(--fk-line);background:transparent;',
      '  color:var(--fk-text);font-family:inherit;text-align:left;cursor:pointer;position:relative;',
      '  transition:background .12s ease,box-shadow .12s ease}',
      '#fkModal .fk-srow:hover{background:var(--fk-hover)}',
      '#fkModal .fk-srow:focus-visible{outline:2px solid var(--fk-accent);outline-offset:-2px}',
      '#fkModal .fk-srow.on{background:var(--fk-sel);box-shadow:inset 0 0 0 1px var(--fk-sel-edge)}',
      '#fkModal .fk-srow.on:hover{background:var(--fk-sel)}',
      '#fkModal .fk-srow.on::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:3px;',
      '  border-radius:0 4px 4px 0;background:var(--fk-accent)}',
      '#fkModal .fk-sname{min-width:0;display:block}',
      '#fkModal .fk-sname b{display:block;font-size:14.5px;font-weight:700;line-height:1.25;letter-spacing:.1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#fkModal .fk-sname span{display:block;margin-top:4px;font-size:11px;line-height:1.2;color:var(--fk-dim);',
      '  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}',
      '#fkModal .fk-sname .fk-sh{display:inline-block;margin-top:5px;padding:1.5px 6px;border-radius:5px;',
      '  background:var(--fk-pill-bg);color:var(--fk-dim);font-size:10.5px;font-weight:500;line-height:1.35;',
      '  letter-spacing:.1px;max-width:100%;vertical-align:top}',
      '#fkModal .fk-spark{height:36px;padding:3px 5px;border-radius:7px;background:var(--fk-spark-bg);box-sizing:border-box;',
      '  display:flex;align-items:center;justify-content:center;color:var(--fk-dim);min-width:0;transition:background .12s ease}',
      '#fkModal .fk-spark svg{display:block;width:100%;height:30px;overflow:visible}',
      '#fkModal .fk-srow.on .fk-spark{background:var(--fk-spark-on-bg)}',
      '#fkModal .fk-spark.up{color:var(--fk-up)}',
      '#fkModal .fk-spark.down{color:var(--fk-down)}',
      '#fkModal .fk-squota,#fkModal .fk-sq{display:block;text-align:right;font-variant-numeric:tabular-nums;line-height:1.2;min-width:0}',
      '#fkModal .fk-squota b,#fkModal .fk-sq b{display:block;font-size:16.5px;font-weight:700;letter-spacing:.1px;white-space:nowrap}',
      '#fkModal .fk-squota span,#fkModal .fk-sq span{display:block;margin-top:3px;font-size:11.5px;font-weight:700;white-space:nowrap}',
      '#fkModal .fk-sq b.up,#fkModal .fk-sq span.up{color:var(--fk-up)}',
      '#fkModal .fk-sq b.down,#fkModal .fk-sq span.down{color:var(--fk-down)}',
      '#fkModal .fk-sq b:not(.up):not(.down),#fkModal .fk-sq span:not(.up):not(.down){color:var(--fk-dim)}',
      '#fkModal .fk-sq-dim{color:var(--fk-dim);opacity:.6;font-size:11px}',
      '#fkModal .fk-side-show{display:none;align-items:center;gap:5px;height:28px;padding:0 9px;flex:0 0 auto;',
      '  border-radius:8px;border:1px solid var(--fk-line);background:var(--fk-track);color:var(--fk-dim);',
      '  font-size:11.5px;cursor:pointer;font-family:inherit}',
      '#fkModal .fk-side-show:hover{color:var(--fk-text);border-color:var(--fk-accent)}',
      '#fkModal .fk-card.fk-side-min .fk-side{display:none}',
      '#fkModal .fk-card.fk-side-min .fk-side-show{display:inline-flex}',
      '#fkModal .fk-card.fk-noside .fk-side-show{display:none!important}',
      /* 头部 */
      '#fkModal .fk-head{display:flex;align-items:center;justify-content:space-between;gap:12px;',
      '  padding:13px 16px 0}',
      '#fkModal .fk-title{display:flex;align-items:baseline;gap:9px;min-width:0}',
      '#fkModal .fk-title b{font-size:16px;font-weight:700;letter-spacing:.2px;white-space:nowrap;',
      '  color:var(--fk-text);overflow:hidden;text-overflow:ellipsis}',
      '#fkModal .fk-code{font-size:11.5px;color:var(--fk-dim);font-variant-numeric:tabular-nums}',
      /* 名次切换：上一名 / 下一名。24px 高，比模式按钮小半档，
         放在标题右侧、模式按钮左侧，不抢主视觉但一眼能找到。 */
      '#fkModal .fk-nav{display:flex;align-items:center;gap:3px;margin-left:12px;flex:0 0 auto}',
      '#fkModal .fk-navbtn{width:24px;height:24px;border-radius:7px;border:1px solid var(--fk-line);',
      '  background:var(--fk-panel);color:var(--fk-text);font-size:14px;line-height:1;cursor:pointer;padding:0;',
      '  display:inline-flex;align-items:center;justify-content:center;transition:background .12s,border-color .12s}',
      '#fkModal .fk-navbtn:hover:not(:disabled){border-color:var(--fk-accent);background:var(--fk-track)}',
      '#fkModal .fk-navbtn:disabled{opacity:.3;cursor:default}',
      '#fkModal .fk-navpos{font-size:11px;color:var(--fk-dim);min-width:42px;text-align:center;',
      '  font-variant-numeric:tabular-nums;letter-spacing:.2px}',
      '#fkModal .fk-x{width:30px;height:30px;flex:0 0 auto;border-radius:9px;border:1px solid var(--fk-line);',
      '  background:var(--fk-track);color:var(--fk-dim);font-size:14px;line-height:1;cursor:pointer;',
      '  padding:0;display:inline-flex;align-items:center;justify-content:center}',
      '#fkModal .fk-x:hover{color:var(--fk-text);border-color:var(--fk-accent)}',
      /* 行情信息条 */
      '#fkModal .fk-meta{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:9px 16px 10px;',
      '  font-size:12px;color:var(--fk-dim);font-variant-numeric:tabular-nums}',
      '#fkModal .fk-meta b{font-size:18px;font-weight:700;color:var(--fk-text);letter-spacing:.2px}',
      /* 价格与涨跌幅贴在一起，中间不留 12px，一眼能连起来读 */
      '#fkModal .fk-quote{display:inline-flex;align-items:baseline;gap:7px}',
      '#fkModal .fk-quote em{font-style:normal;font-size:16px;font-weight:700;letter-spacing:.3px}',
      '#fkModal .fk-meta .fk-chg{font-weight:600}',
      '#fkModal .fk-meta .fk-key{color:var(--fk-text);font-weight:600}',
      '#fkModal .fk-meta .fk-sub{color:var(--fk-dim);opacity:.78}',
      '#fkModal .fk-meta .up{color:var(--fk-up)}',
      '#fkModal .fk-meta .down{color:var(--fk-down)}',
      '#fkModal .fk-meta .fk-sep{width:1px;height:11px;background:var(--fk-line)}',
      /* 状态行：涨停 / 炸板 / 跌停 / 翘板 + 首封时间、炸板次数
         高度固定不随有无数据变化，否则切换蜡烛时图表会被挤压、来回抖 */
      '#fkModal .fk-stat{display:flex;align-items:center;gap:9px;flex-wrap:nowrap;overflow:hidden;',
      '  height:30px;min-height:30px;padding:0 16px;margin:0 0 2px;',
      '  font-size:12px;color:var(--fk-dim);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '#fkModal .fk-stat .fk-none{color:var(--fk-dim);opacity:.62}',
      '#fkModal .fk-chip{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:5px;',
      '  font-size:11.5px;font-weight:700;color:#fff;letter-spacing:.2px;flex:0 0 auto}',
      '#fkModal .fk-stat .fk-k{color:var(--fk-text);font-weight:600}',
      '#fkModal .fk-stat .fk-src{color:var(--fk-dim);opacity:.62;font-size:11px}',
      /* 工具条 */
      '#fkModal .fk-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;',
      '  padding:8px 16px;border-top:1px solid var(--fk-line);border-bottom:1px solid var(--fk-line);',
      '  background:var(--fk-track)}',
      '#fkModal .fk-bar-l,#fkModal .fk-bar-r{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
      /* 均线输入统一收进「指标」面板（#fkModal .fk-ind-ma），顶部只留时间范围和缩放；
         桌面和手机同一套，主图/副图多出一整行高度 */
      '#fkModal .fk-bar-l{display:none!important}',
      '#fkModal .fk-bar-r{width:100%;justify-content:flex-start;gap:8px}',
      /* 时间范围推到右边，和「指标」按钮分开两头，中间留白，一眼能分开两组 */
      '#fkModal .fk-bar-r .fk-seg{margin-left:auto}',
      '#fkModal .fk-lab{font-size:11px;color:var(--fk-dim)}',
      '#fkModal .fk-inputs{display:flex;gap:4px}',
      '#fkModal .fk-inputs input{width:38px;height:24px;text-align:center;border-radius:6px;',
      '  border:1px solid var(--fk-line);background:var(--fk-panel);color:var(--fk-text);font-size:11.5px;',
      '  font-variant-numeric:tabular-nums;outline:none;padding:0;color-scheme:light}',
      '#fkModal .fk-inputs input:focus{border-color:var(--fk-accent)}',
      '#fkModal .fk-btn{height:26px;padding:0 10px;border-radius:7px;border:1px solid var(--fk-line);',
      '  background:var(--fk-panel);color:var(--fk-dim);font-size:11.5px;cursor:pointer;font-family:inherit}',
      '#fkModal .fk-btn:hover{color:var(--fk-text);border-color:var(--fk-accent)}',
      '#fkModal .fk-seg{display:flex;border-radius:8px;border:1px solid var(--fk-line);overflow:hidden}',
      '#fkModal .fk-seg button{height:26px;padding:0 10px;border:0;background:transparent;color:var(--fk-dim);',
      '  font-size:11.5px;cursor:pointer;font-family:inherit;border-right:1px solid var(--fk-line)}',
      '#fkModal .fk-seg button:last-child{border-right:0}',
      '#fkModal .fk-seg button.on{background:var(--fk-accent);color:#2a1608;font-weight:600}',
      /* 图表 */
      '#fkModal .fk-chart{position:relative;flex:1 1 auto;min-height:340px;height:clamp(380px,62vh,640px);',
      '  touch-action:none;cursor:crosshair;overflow:hidden;user-select:none;-webkit-user-select:none}',
      '#fkModal .fk-chart svg{display:block}',
      '#fkModal .fk-chart .fk-pan{position:absolute;top:0;z-index:1;overflow:hidden;pointer-events:none}',
      '#fkModal .fk-chart .fk-pan-in{position:absolute;left:0;top:0;will-change:transform;transform:translate3d(0,0,0)}',
      '#fkModal .fk-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;',
      '  color:var(--fk-dim);font-size:12.5px;text-align:center;padding:20px}',
      '#fkModal .fk-err{display:flex;flex-direction:column;align-items:center;gap:10px}',
      '#fkModal .fk-retry{font:inherit;font-size:12.5px;font-weight:600;padding:5px 16px;border-radius:8px;',
      '  border:1px solid var(--fk-accent);background:var(--fk-accent);color:#2a1608;cursor:pointer}',
      '#fkModal .fk-cursor{position:absolute;inset:0;z-index:2;pointer-events:none;display:none}',
      '#fkModal .fk-cursor i{position:absolute;top:0;bottom:0;width:1px;background:var(--fk-dim);opacity:.5}',
      '#fkModal .fk-cursor u{position:absolute;right:0;height:1px;background:var(--fk-dim);opacity:.45}',
      '#fkModal .fk-cursor s{position:absolute;right:4px;transform:translateY(-50%);text-decoration:none;',
      '  background:var(--fk-accent);color:#2a1608;font-size:10px;font-weight:700;padding:1px 5px;border-radius:3px}',
      '#fkModal .fk-cursor em{position:absolute;bottom:2px;transform:translateX(-50%);font-style:normal;',
      '  font-size:10.5px;color:var(--fk-dim);background:var(--fk-panel);padding:1px 6px;border-radius:4px;',
      '  border:1px solid var(--fk-line)}',
      /* 底部图例 */
      /* 榜单里的 K 线入口原本是个空 span，只能靠背景色认，看起来就是个白方块。
         统一补上文字，各页都不用单独改。 */
      '.kline-btn:empty{width:auto;min-width:34px;height:24px;padding:0 6px;font-size:11px;font-weight:600;letter-spacing:.3px}',
      '.kline-btn:empty::before{content:"K线"}',
      '#fkModal .fk-ind{display:flex;flex-direction:column;gap:5px;padding:8px 16px 10px;border-top:1px solid var(--fk-line)}',
      '#fkModal .fk-ind[hidden]{display:none}',
      '#fkModal .fk-ind-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;color:var(--fk-dim)}',
      '#fkModal .fk-ind-row>b{color:var(--fk-text);font-weight:600;min-width:46px}',
      '#fkModal .fk-ind-row label{display:inline-flex;align-items:center;gap:4px}',
      '#fkModal .fk-ind-row input[type=checkbox]{accent-color:var(--accent,#ff9a5e);width:14px;height:14px;margin:0}',
      '#fkModal .fk-ind-row input[type=number]{width:46px}',
      '#fkModal .fk-ind-row .fk-ind-hint{margin-left:auto;opacity:.7}',
          '#fkModal .fk-ind-row .fk-swatch{display:inline-block;width:9px;height:9px;border-radius:2px}',
      /* 均线输入行只在窄屏的指标浮层里出现，桌面沿用顶部那条输入区 */
      '#fkModal .fk-ind-ma{display:flex;flex-wrap:wrap}',
      '#fkModal .fk-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;',      '  padding:8px 16px 10px;border-top:1px solid var(--fk-line)}',
      '#fkModal .fk-legend{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--fk-dim)}',
      '#fkModal .fk-legend span{display:inline-flex;align-items:center;gap:5px}',
      '#fkModal .fk-legend i{width:11px;height:3px;border-radius:2px;display:inline-block}',
      '#fkModal .fk-legend i.sq{width:9px;height:9px;border-radius:2px}',
      /* 光标读数：均线后面跟的数字，等宽数字避免跳字导致整行抖动 */
      '#fkModal .fk-legend b.fk-lv{font-weight:600;color:inherit;opacity:.95;font-variant-numeric:tabular-nums}',
      /* 均线图例贴在主图左上角空白处，量均贴在成交量副图左上角：都在图里，不再占底部高度 */
      '#fkModal .fk-ma-ov,#fkModal .fk-vma-ov{position:absolute;left:9px;z-index:3;display:flex;flex-wrap:wrap;',
      '  align-items:center;gap:2px 9px;font-size:10px;line-height:1.25;color:var(--fk-dim);',
      '  pointer-events:none;text-shadow:0 1px 2px rgba(0,0,0,.5)}',
      '#fkModal .fk-ma-ov{top:5px;max-width:calc(100% - 56px)}',
      '#fkModal .fk-vma-ov{max-width:calc(100% - 56px)}',
      '#fkModal .fk-ma-ov span,#fkModal .fk-vma-ov span{display:inline-flex;align-items:center;gap:3px}',
      '#fkModal .fk-ma-ov i,#fkModal .fk-vma-ov i{width:9px;height:3px;border-radius:2px;display:inline-block}',
      '#fkModal .fk-ma-ov b,#fkModal .fk-vma-ov b{font-weight:600;color:var(--fk-text);opacity:.95;font-variant-numeric:tabular-nums}',
      '#fkModal.fk-min .fk-ma-ov,#fkModal.fk-min .fk-vma-ov{display:none}',
      /* 日K / 分时 切换 */
      '#fkModal .fk-head-r{display:flex;align-items:center;gap:8px;flex:0 0 auto}',
      '#fkModal .fk-mode button{height:25px;padding:0 11px;font-size:11.5px}',
      '#fkModal.fk-min .fk-bar{display:none}',
      /* 分时副图开关条：只在分时模式出现 */
      '#fkModal .fk-minbar{display:none;align-items:center;gap:6px;padding:7px 16px 0;font-size:11.5px;',
      '  color:var(--fk-dim);flex-wrap:wrap}',
      '#fkModal.fk-min .fk-minbar{display:flex}',
      '#fkModal .fk-mbtn{height:22px;padding:0 9px;border-radius:6px;border:1px solid var(--fk-line);',
      '  background:transparent;color:var(--fk-dim);font-size:11px;cursor:pointer;font-family:inherit;',
      '  transition:background .12s,color .12s,border-color .12s}',
      '#fkModal .fk-mbtn:hover{color:var(--fk-text);border-color:var(--fk-accent)}',
      '#fkModal .fk-mbtn.on{background:var(--fk-accent);border-color:var(--fk-accent);color:#2a1608;font-weight:600}',
      /* 分时图不打涨停标记，右侧那组图例只会挤占高度，直接收起 */
      '#fkModal.fk-min .fk-foot > .fk-legend:last-child{display:none}',
      /* 图面只把「竖向滚动」让给浏览器，横向拖动和双指缩放都交给脚本；
         否则手机上双指会被浏览器当成页面缩放，图表纹丝不动 */
      '#fkModal .fk-chart{touch-action:pan-y}',
      /* 桌面端：卡片按视口留边居中，不占满全屏；右侧主栏里的图表吃剩余高度，左侧列表与卡片等高 */
      '@media (min-width:961px){',
      '  #fkModal .fk-card{height:min(800px,78vh)}',
      '  #fkModal .fk-chart{height:auto;flex:1 1 auto;min-height:300px}',
      '}',
      /* 平板窄屏：保留左列表，但收窄三列，别把 K 线挤没 */
      '@media (min-width:721px) and (max-width:960px){',
      '  #fkModal .fk-side{flex:0 0 clamp(228px,27vw,286px)}',
      '  #fkModal .fk-srow{grid-template-columns:minmax(0,1fr) 58px 64px;gap:6px;padding:0 10px;height:68px}',
      '  #fkModal .fk-sname b{font-size:13px}',
      '  #fkModal .fk-sname .fk-sh{font-size:10px;padding:1px 5px;margin-top:4px}',
      '  #fkModal .fk-spark{height:28px;padding:2px 4px}',
      '  #fkModal .fk-spark svg{height:24px}',
      '  #fkModal .fk-sq b{font-size:14px}',
      '  #fkModal .fk-sq span{font-size:11px}',
      '}',
      /* 手机 */
      '@media (max-width:720px){',
      '  #fkModal{padding:0}',
      '  #fkModal .fk-card{width:100%;height:100%;max-height:none;border-radius:0;border:0}',
      '  #fkModal .fk-chart{height:auto;flex:1 1 0;min-height:0}',
      /* 手机左列表收成抽屉：卡片左滑出，标题栏「列表」按钮开合，不压主图高度 */
      '  #fkModal .fk-side{position:absolute;left:0;top:0;bottom:0;z-index:9;width:min(320px,86%);flex:none;',
      '    background:var(--fk-side-bg);border-right:1px solid var(--fk-line);box-shadow:12px 0 34px rgba(0,0,0,.45);',
      '    transform:translateX(-104%);visibility:hidden;pointer-events:none}',
      '  #fkModal .fk-card.fk-side-open .fk-side{transform:none;visibility:visible;pointer-events:auto}',
      '  #fkModal .fk-card.fk-side-min .fk-side{display:flex}',
      '  #fkModal .fk-side-head{display:flex}',
      '  #fkModal .fk-side-list{display:block;overflow-y:auto;overflow-x:hidden}',
      '  #fkModal .fk-srow{height:70px;grid-template-columns:minmax(0,1fr) 88px 72px;gap:9px;padding:0 13px;',
      '    border-right:0;border-bottom:1px solid var(--fk-line)}',
      '  #fkModal .fk-sname b{font-size:14px}',
      '  #fkModal .fk-sname span{font-size:10.5px;margin-top:3px}',
      '  #fkModal .fk-spark{height:30px;padding:2px 4px}',
      '  #fkModal .fk-spark svg{height:26px}',
      '  #fkModal .fk-sq b{font-size:15px}',
      '  #fkModal .fk-sq span{font-size:11.5px;margin-top:3px}',
      '  #fkModal .fk-side-show{display:inline-flex}',
      '  #fkModal .fk-card.fk-side-min .fk-side-show{display:inline-flex}',
      '  #fkModal .fk-meta{gap:8px;font-size:11.5px;padding:7px 12px 8px}',
      '  #fkModal .fk-meta b{font-size:16px}',
      '  #fkModal .fk-quote em{font-size:14px}',
      '  #fkModal .fk-stat{height:26px;min-height:26px;padding:0 12px;font-size:11.5px}',
      '  #fkModal .fk-chip{height:18px;font-size:11px}',
      '  #fkModal .fk-head{padding:10px 12px 0;flex-wrap:wrap;row-gap:5px}',
      /* 手机上一行塞不下「名称 + 代码 + 上一名/下一名 + 日K/分时」，
         名称会被压成省略号。这里让标题独占一行，名称不截断。 */
      '  #fkModal .fk-title{flex:1 1 100%;min-width:0;overflow:visible}',
      '  #fkModal .fk-title b{font-size:17px;white-space:normal;overflow:visible;text-overflow:clip}',
      '  #fkModal .fk-title .fk-code{font-size:11px}',
      '  #fkModal .fk-nav{margin-left:0}',
      /* 手机：均线输入收进「指标」浮层，底部只留时间范围和缩放，手指不再误碰输入框 */
      '  #fkModal .fk-bar{padding:6px 10px;gap:6px}',
      '  #fkModal .fk-bar-l{display:none}',
      '  #fkModal .fk-bar-r{width:100%;justify-content:space-between;gap:6px}',
      '  #fkModal .fk-bar-r .fk-btn{height:30px;min-width:34px;padding:0 10px;font-size:12px}',
      '  #fkModal .fk-seg button{height:28px;padding:0 9px;font-size:11.5px}',
      /* 指标面板做成底部浮层：展开时压在图上，不再把主图/副图压扁 */
      '  #fkModal .fk-ind{position:absolute;left:0;right:0;bottom:0;z-index:6;max-height:54%;overflow:auto;',
      '    background:var(--fk-panel);border-top:1px solid var(--fk-line);border-radius:14px 14px 0 0;',
      '    box-shadow:0 -10px 28px rgba(0,0,0,.42);padding:12px 14px calc(16px + env(safe-area-inset-bottom))}',
      '  #fkModal .fk-ind-ma{display:flex}',
      '  #fkModal .fk-ind-ma label{font-size:9.5px;gap:2px;margin-right:2px}',
      '  #fkModal .fk-ind-ma input{width:36px!important;height:22px;padding:0 3px;font-size:11px;',
      '    background:rgba(255,255,255,.06);border:1px solid var(--fk-line);border-radius:4px;color:var(--fk-text)}',
      '  #fkModal .fk-ind-row{padding:6px 0}',
      '  #fkModal .fk-inputs input{width:34px}',
      /* 手机上均线值也要显示，但字号和间距收一档，9 条均线不要占四行 */
      '  #fkModal .fk-legend{gap:7px 9px;font-size:10px;line-height:1.3}',
      '  #fkModal .fk-legend span{gap:4px}',
      '  #fkModal .fk-legend i{width:8px}',
      /* 手机上均线/量均图例再收一档，别把 K 线盖住太多 */
      '  #fkModal .fk-ma-ov,#fkModal .fk-vma-ov{font-size:9px;gap:1px 7px;left:6px}',
      '  #fkModal .fk-ma-ov i,#fkModal .fk-vma-ov i{width:7px}',
      '  #fkModal .fk-ma-ov{max-width:calc(100% - 44px)}',
      '  #fkModal .fk-vma-ov{max-width:calc(100% - 44px)}',
      '  #fkModal .fk-foot{padding:6px 12px 8px}',
      '}'
    ].join('');
    var el = document.createElement('style');
    el.id = 'fkStyle';
    el.textContent = css;
    document.head.appendChild(el);
  }

  /* ---------------- 主题变量落到弹窗上 ---------------- */
  function applyTheme() {
    var p = palette();
    var m = dom.mask;
    var light = !!p.light;
    if (m) m.classList.toggle('fk-light', light);
    m.style.setProperty('--fk-panel', light ? '#ffffff' : p.panel);
    m.style.setProperty('--fk-text', p.text);
    m.style.setProperty('--fk-dim', p.dim);
    m.style.setProperty('--fk-line', light ? 'rgba(15,28,48,.09)' : 'rgba(255,255,255,.09)');
    m.style.setProperty('--fk-accent', p.accent);
    /* 浅色底下用和全站 lightContrastFix 一致的深涨跌色，避免亮红亮绿发飘 */
    m.style.setProperty('--fk-up', light ? '#c62828' : p.up);
    m.style.setProperty('--fk-down', light ? '#137333' : p.down);
    m.style.setProperty('--fk-track', light ? 'rgba(15,28,48,.045)' : p.track);
    /* 左侧列表：同色系浅底 + 品牌色柔光选中，不再是一块灰底+浅蓝条 */
    m.style.setProperty('--fk-side-bg', light ? 'linear-gradient(180deg,#fbfcfe 0%,#f5f8fc 100%)' : 'rgba(255,255,255,.025)');
    m.style.setProperty('--fk-hover', light ? 'rgba(22,32,46,.045)' : 'rgba(255,255,255,.06)');
    m.style.setProperty('--fk-sel', withAlpha(p.accent, light ? 0.075 : 0.16));
    m.style.setProperty('--fk-sel-edge', withAlpha(p.accent, light ? 0.26 : 0.38));
    m.style.setProperty('--fk-pill-bg', light ? 'rgba(22,32,46,.055)' : 'rgba(255,255,255,.07)');
    m.style.setProperty('--fk-spark-bg', light ? 'rgba(22,32,46,.035)' : 'rgba(255,255,255,.045)');
    m.style.setProperty('--fk-spark-on-bg', light ? 'rgba(255,255,255,.72)' : 'rgba(255,255,255,.07)');
    m.style.setProperty('--fk-scroll', light ? 'rgba(22,32,46,.18)' : 'rgba(255,255,255,.18)');
    m.style.background = light ? 'rgba(20,30,44,.42)' : 'rgba(6,10,16,.68)';
  }

  /* ---------------- DOM ---------------- */
  var dom = {};
  function buildDom() {
    /* SPA 换页会把 body 清空重建，缓存的 dom 引用就指向了已经脱离文档的旧节点，
       继续沿用会报 classList/querySelector 的 null 错，所以这里要验一下还在不在。 */
    if (dom.mask && !document.body.contains(dom.mask)) {
      if (dom.chartRO) { try { dom.chartRO.disconnect(); } catch (e) {} }
      dom = {};
    }
    if (dom.mask) return;
    injectCss();
    var rangeHtml = RANGES.map(function (r) {
      return '<button type="button" data-range="' + r[0] + '">' + r[1] + '</button>';
    }).join('');
    var mask = document.createElement('div');
    mask.id = 'fkModal';
    mask.innerHTML =
      '<div class="fk-card" role="dialog" aria-modal="true" aria-label="K 线">' +
        '<aside class="fk-side" id="fkSide" aria-label="分时走势预览">' +
          '<div class="fk-side-head"><span>分时走势预览</span>' +
            '<button type="button" class="fk-side-ic" id="fkSideCollapse" title="收起列表" aria-label="收起列表">' +
              '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>' +
            '</button></div>' +
          '<div class="fk-side-list" id="fkSideList"></div>' +
        '</aside>' +
        '<div class="fk-main">' +
        '<div class="fk-head">' +
          '<div class="fk-title"><b id="fkName">—</b><span class="fk-code" id="fkCode"></span></div>' +
          '<div class="fk-nav" id="fkNav" style="display:none">' +
            '<button type="button" class="fk-navbtn" id="fkPrev" title="上一名" aria-label="上一名">‹</button>' +
            '<span class="fk-navpos" id="fkPos">—</span>' +
            '<button type="button" class="fk-navbtn" id="fkNext" title="下一名" aria-label="下一名">›</button>' +
          '</div>' +
          '<div class="fk-head-r">' +
            '<button type="button" class="fk-side-show" id="fkSideShow" title="分时走势预览" aria-label="展开分时走势预览">' +
              '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>列表</button>' +
            '<div class="fk-seg fk-mode" id="fkMode">' +
              '<button type="button" data-mode="day">日K</button>' +
              '<button type="button" data-mode="min">分时</button>' +
            '</div>' +
            '<button type="button" class="fk-x" id="fkClose" aria-label="关闭">✕</button>' +
          '</div>' +
        '</div>' +
        '<div class="fk-meta" id="fkMeta"></div>' +
        '<div class="fk-stat" id="fkStat"></div>' +
        '<div class="fk-minbar" id="fkMinBar">' +
          '<span class="fk-lab">分时副图</span>' +
          '<button type="button" class="fk-mbtn" data-mind="macd">MACD</button>' +
          '<button type="button" class="fk-mbtn" data-mind="amt">成交对比</button>' +
        '</div>' +
        '<div class="fk-bar">' +
          '<div class="fk-bar-l">' +
            '<span class="fk-lab">均线</span><span class="fk-inputs" id="fkMa"></span>' +
            '<span class="fk-lab">量均</span><span class="fk-inputs" id="fkVma"></span>' +
            '<button type="button" class="fk-btn" id="fkMaReset">重置</button>' +
          '</div>' +
          '<div class="fk-bar-r">' +
            '<button type="button" class="fk-btn fk-ind-toggle" id="fkIndToggle" aria-expanded="false">指标 ▾</button>' +
            '<div class="fk-seg" id="fkRange">' + rangeHtml + '</div>' +
            '<button type="button" class="fk-btn" id="fkZoomOut" title="缩小">－</button>' +
            '<button type="button" class="fk-btn" id="fkZoomIn" title="放大">＋</button>' +
            '<button type="button" class="fk-btn" id="fkFit">全部</button>' +
          '</div>' +
        '</div>' +
        '<div class="fk-ind" id="fkIndPanel" hidden></div>' +
        '<div class="fk-chart" id="fkChart">' +
          '<div class="fk-empty">加载中…</div>' +
          '<div class="fk-cursor"><i></i><u></u><s></s><em></em></div>' +
          '<div class="fk-ma-ov" id="fkMaOv"></div>' +
          '<div class="fk-vma-ov" id="fkVmaOv"></div>' +
        '</div>' +
        '<div class="fk-foot">' +
          '<div class="fk-legend" id="fkLegend"></div>' +
          '<div class="fk-legend">' +
            '<span><i class="sq" style="background:' + LIMIT_COLOR.up + '"></i>涨停</span>' +
            '<span><i class="sq" style="background:' + LIMIT_COLOR.open + '"></i>炸板</span>' +
            '<span><i class="sq" style="background:' + LIMIT_COLOR.down + '"></i>跌停</span>' +
            '<span><i class="sq" style="background:' + LIMIT_COLOR.rebound + '"></i>跌停翘板</span>' +
          '</div>' +
        '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);

    dom.mask = mask;
    dom.card = mask.querySelector('.fk-card');
    dom.name = mask.querySelector('#fkName');
    dom.code = mask.querySelector('#fkCode');
    dom.nav = mask.querySelector('#fkNav');
    dom.prev = mask.querySelector('#fkPrev');
    dom.next = mask.querySelector('#fkNext');
    dom.pos = mask.querySelector('#fkPos');
    dom.side = mask.querySelector('#fkSide');
    dom.sideList = mask.querySelector('#fkSideList');
    dom.sideCollapse = mask.querySelector('#fkSideCollapse');
    dom.sideShow = mask.querySelector('#fkSideShow');
    /* 只在建 DOM 时绑一次：SPA 换页重建后 dom 会重置，绑定也跟着重建 */
    if (dom.prev) dom.prev.addEventListener('click', function () { navTo(-1); });
    if (dom.next) dom.next.addEventListener('click', function () { navTo(1); });
    if (dom.sideCollapse) dom.sideCollapse.addEventListener('click', function () { setSideVisible(false); });
    if (dom.sideShow) dom.sideShow.addEventListener('click', function () { setSideVisible(true); });
    if (dom.sideList) {
      dom.sideList.addEventListener('click', function (ev) {
        var row = ev.target && ev.target.closest ? ev.target.closest('.fk-srow') : null;
        if (!row) return;
        var i = parseInt(row.getAttribute('data-i'), 10);
        var it = st.nav && st.nav[i];
        if (!it) return;
        if (window.matchMedia && window.matchMedia('(max-width:720px)').matches && dom.card) {
          dom.card.classList.remove('fk-side-open');
        }
        if (String(normCode(it.code) || '').toUpperCase() === String(st.code || '').toUpperCase()) return;
        open(normCode(it.code) || it.code, it.name, { keepNav: true, date: st.pinDate || '', mode: st.mode });
      });
      dom.sideList.addEventListener('scroll', function () { scheduleVisibleSparks(); }, { passive: true });
    }
    dom.meta = mask.querySelector('#fkMeta');
    dom.stat = mask.querySelector('#fkStat');
    dom.minbar = mask.querySelector('#fkMinBar');
    /* 副图开关：绑在容器上做委托。必须在 dom.minbar 赋值之后绑，
       否则拿到的是 undefined，点击永远没反应。 */
    if (dom.minbar) dom.minbar.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-mind]') : null;
      if (!b) return;
      var k = b.getAttribute('data-mind');
      st.minInd[k] = !st.minInd[k];
      saveMinInd();
      syncMinIndBtns();
      if (st.mode === 'min') drawMinute();
    });
    dom.chart = mask.querySelector('#fkChart');
    if (typeof ResizeObserver !== 'undefined' && dom.chart) {
      dom.chartRO = new ResizeObserver(function () { relayoutChart(); });
      dom.chartRO.observe(dom.chart);
    }
    /* 加载失败时的「重试」：按当前股票 + 当前锚点日期重新拉一次 */
    dom.chart.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('.fk-retry') : null;
      if (!b) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (st.code) open(st.code, st.name, { keepNav: true, date: st.pinDate || '', mode: st.mode });
    });
    dom.cursor = mask.querySelector('.fk-cursor');
    dom.maOv = mask.querySelector('#fkMaOv');
    dom.vmaOv = mask.querySelector('#fkVmaOv');
    dom.legend = mask.querySelector('#fkLegend');
    dom.maBox = mask.querySelector('#fkMa');
    dom.vmaBox = mask.querySelector('#fkVma');
    dom.range = mask.querySelector('#fkRange');
    dom.mode = mask.querySelector('#fkMode');
    dom.indPanel = mask.querySelector('#fkIndPanel');
    dom.indToggle = mask.querySelector('#fkIndToggle');

    bindEvents();
    buildMaInputs();
    buildIndPanel();
    syncRangeBtns();
    syncModeBtns();
  }

  function buildMaInputs() {
    var mk = function (arr, box, maxLen) {
      box.innerHTML = '';
      for (var i = 0; i < maxLen; i++) {
        (function (idx) {
          var inp = document.createElement('input');
          inp.type = 'number';
          inp.min = '0';
          inp.max = '250';
          inp.value = arr[idx] > 0 ? arr[idx] : '';
          inp.placeholder = '—';
          inp.title = '第 ' + (idx + 1) + ' 条均线，留空不显示';
          inp.addEventListener('change', function () {
            var v = parseInt(inp.value, 10);
            if (!isFinite(v) || v < 0) v = 0;
            if (v > 250) v = 250;
            arr[idx] = v;
            inp.value = v > 0 ? v : '';
            saveCfg();
            draw();
          });
          box.appendChild(inp);
        })(i);
      }
    };
    mk(st.ma, dom.maBox, 6);
    mk(st.vma, dom.vmaBox, 3);
  }

  /* 指标面板：勾选控制显示，输入框改参数，改完立刻重绘并存本地 */
  var IND_META = [
    { k: 'macd', name: 'MACD', color: '#4fc3f7', desc: '副图', fields: [['p1', '快', 1, 200], ['p2', '慢', 1, 200], ['p3', '信号', 1, 100]] },
    { k: 'kdj', name: 'KDJ', color: '#ffd54f', desc: '副图', fields: [['p1', 'N', 1, 200], ['p2', 'K', 1, 20], ['p3', 'D', 1, 20]] },
    { k: 'rsi', name: 'RSI', color: '#ba68c8', desc: '副图', fields: [['p1', '6', 2, 100], ['p2', '12', 2, 200], ['p3', '24', 2, 200]] },
    { k: 'boll', name: 'BOLL', color: '#4db6ac', desc: '主图', fields: [['p1', '周期', 2, 200], ['p2', '倍数', 1, 5]] }
  ];

  function buildIndPanel() {
    if (!dom.indPanel) return;
    /* 窄屏把均线/量均输入搬进这个浮层，顶部那条输入区在手机上整条隐藏，
       手指不再误碰数字框把键盘顶出来 */
    var maCells = '';
    st.ma.forEach(function (v, i) {
      maCells += '<label>' + (i + 1) + '<input type="number" min="0" max="120" data-ma="' + i + '" value="' + (v || '') + '"></label>';
    });
    st.vma.forEach(function (v, i) {
      maCells += '<label>量' + (i + 1) + '<input type="number" min="0" max="120" data-vma="' + i + '" value="' + (v || '') + '"></label>';
    });
    var maRow = '<div class="fk-ind-row fk-ind-ma"><b>均线</b>' + maCells + '</div>';
    var html = IND_META.map(function (m) {
      var cur = st.ind[m.k] || {};
      var inputs = m.fields.map(function (fd) {
        return '<label>' + fd[1] + '<input type="number" min="' + fd[2] + '" max="' + fd[3] +
          '" data-ind="' + m.k + '" data-field="' + fd[0] + '" value="' + (cur[fd[0]] || '') + '"></label>';
      }).join('');
      return '<div class="fk-ind-row" data-row="' + m.k + '">' +
        '<label><input type="checkbox" data-ind-on="' + m.k + '"' + (cur.on ? ' checked' : '') + '>' +
        '<i class="fk-swatch" style="background:' + m.color + '"></i><b>' + m.name + '</b></label>' +
        inputs +
        '<span class="fk-ind-hint">' + m.desc + '</span>' +
      '</div>';
    }).join('');
    dom.indPanel.innerHTML = maRow + html;

    dom.indPanel.addEventListener('change', function (e) {
      var t = e.target;
      if (t.dataset.indOn) {
        var k = t.dataset.indOn;
        st.ind[k].on = !!t.checked;
        /* 副图最多两条，超了就把最早开的那条关掉，别让三张图挤成一条缝 */
        clampSubIndicators(k);
      } else if (t.dataset.ind) {
        var k2 = t.dataset.ind, f = t.dataset.field;
        var v = parseFloat(t.value);
        if (!isFinite(v) || v <= 0) { t.value = st.ind[k2][f]; return; }
        st.ind[k2][f] = v;
      } else if (t.dataset.ma !== undefined) {
        var mi = parseInt(t.value, 10);
        var mIdx = +t.dataset.ma;
        st.ma[mIdx] = isFinite(mi) && mi > 0 ? Math.min(mi, 120) : 0;
        t.value = st.ma[mIdx] || '';
        buildMaInputs();
      } else if (t.dataset.vma !== undefined) {
        var vi = parseInt(t.value, 10);
        var vIdx = +t.dataset.vma;
        st.vma[vIdx] = isFinite(vi) && vi > 0 ? Math.min(vi, 120) : 0;
        t.value = st.vma[vIdx] || '';
        buildMaInputs();
      } else {
        return;
      }
      saveCfg();
      draw();
    });
  }

  var SUB_KEYS = ['macd', 'kdj', 'rsi'];
  function activeSubInds() {
    return SUB_KEYS.filter(function (k) { return st.ind[k].on; });
  }
  function clampSubIndicators(justOn) {
    var on = activeSubInds();
    if (on.length <= 2) return;
    /* 刚打开的那条留下，其余从最早开的开始关 */
    var drop = on.filter(function (k) { return k !== justOn; }).slice(0, on.length - 2);
    drop.forEach(function (k) {
      st.ind[k].on = false;
      var box = dom.indPanel && dom.indPanel.querySelector('[data-ind-on="' + k + '"]');
      if (box) box.checked = false;
    });
  }

  function loadCfg() {
    try {
      var s = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
      if (s && s.ma && s.vma) {
        st.ma = MA_DEFAULT.map(function (d, i) { return Number(s.ma[i]) || 0; });
        st.vma = VMA_DEFAULT.map(function (d, i) { return Number(s.vma[i]) || 0; });
      }
      if (s && s.ind) {
        Object.keys(st.ind).forEach(function (k) {
          var src = s.ind[k];
          if (!src) return;
          var dst = st.ind[k];
          if (typeof src.on === 'boolean') dst.on = src.on;
          Object.keys(dst).forEach(function (f) {
            if (f === 'on') return;
            var v = Number(src[f]);
            if (isFinite(v) && v > 0) dst[f] = v;
          });
        });
      }
    } catch (e) { /* 忽略 */ }
  }
  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify({ ma: st.ma, vma: st.vma, ind: st.ind })); } catch (e) {}
  }
  /* 区间记忆：上次选的 1 年 / 半年 / 3 月 / 1 月 / 全部，下次打开沿用 */
  var RANGE_KEY = 'fuyao_kline_range';
  function saveRange(r) {
    try { localStorage.setItem(RANGE_KEY, String(r)); } catch (e) {}
  }
  function applySavedRange() {
    var r = '';
    try { r = localStorage.getItem(RANGE_KEY) || ''; } catch (e) {}
    if (!r) return false;
    var n = st.items.length;
    if (r === 'all') { resetView(true); syncRangeBtns(); return true; }
    var hit = null;
    RANGES.forEach(function (x) { if (x[0] === r) hit = x; });
    if (!hit) return false;
    var len = Math.min(hit[2], n);
    st.range = r;
    st.view = { start: Math.max(0, n - len), len: Math.max(1, len) };
    syncRangeBtns();
    return true;
  }

  /* ---------------- 取数 ---------------- */
  function defaultKey() {
    try {
      var k = localStorage.getItem('fuyao_api_key');
      if (k && k.trim()) return k.trim();
    } catch (e) {}
    try {
      if (window.Native && typeof window.Native.key === 'function') {
        var k2 = window.Native.key();
        if (k2 && String(k2).trim()) return String(k2).trim();
      }
    } catch (e) {}
    try { if (window.fuyao && window.fuyao.key) return String(window.fuyao.key).trim(); } catch (e) {}
    return '';
  }

  /* 带超时的 fetch：上游/本机服务卡住时不能让弹窗永远停在「加载中…」 */
  function fetchT(url, opt, ms) {
    opt = opt || {};
    if (typeof AbortController === 'undefined') return fetch(url, opt);
    var ctl = new AbortController();
    var timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, ms || 12000);
    var o2 = {};
    for (var k in opt) o2[k] = opt[k];
    o2.signal = ctl.signal;
    return fetch(url, o2).then(function (r) { clearTimeout(timer); return r; }, function (e) {
      clearTimeout(timer);
      if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
        var te = new Error('timeout'); te.name = 'TimeoutError'; throw te;
      }
      throw e;
    });
  }

  async function fetchCandles(code) {
    /* ① 本机服务 / APK 原生桥 */
    var why = '';
    try {
      var r = await fetchT('/api/kline?code=' + encodeURIComponent(fullCodeOf(code)) + '&days=0', { cache: 'no-store' }, 12000);
      if (r && r.ok) {
        var j = await r.json();
        if (j && j.ok && j.items && j.items.length) return j.items;
        if (j && j.error) why = String(j.error);
      } else if (r) {
        why = '服务返回 HTTP ' + r.status;
      }
    } catch (e) {
      if (e && e.name === 'TimeoutError') why = 'K线加载超时';
      /* file:// 或断网，走官方 */
    }

    /* ② 官方接口（需要 Key） */
    var key = defaultKey();
    if (!key) {
      if (why) throw new Error(/超时/.test(why) ? 'K线加载超时，请点重试' : why);
      throw new Error('取不到 K 线数据：本机服务不可用，且没有配置 API Key');
    }
    var end = Date.now(), start = end - 9 * 365 * 86400000;
    var url = API_BASE + '/api/a-share/prices/historical?thscode=' + encodeURIComponent(fullCodeOf(code)) +
      '&interval=1d&start=' + start + '&end=' + end + '&adjust=forward';
    var resp;
    try {
      resp = await fetchT(url, { headers: { 'X-api-key': key, 'Accept': 'application/json' } }, 12000);
    } catch (e) {
      if (e && e.name === 'TimeoutError') throw new Error('K线加载超时，请点重试');
      throw e;
    }
    if (!resp.ok) throw new Error('接口返回 HTTP ' + resp.status);
    var data = await resp.json();
    var arr = (data && data.item) || (data && data.data && data.data.item) || [];
    var items = arr.map(function (it) {
      return {
        t: Number(it.date_ms), o: Number(it.open_price), h: Number(it.high_price),
        l: Number(it.low_price), c: Number(it.close_price),
        v: it.volume != null ? Number(it.volume) : (it.turnover != null ? Number(it.turnover) : 0)
      };
    }).filter(function (x) { return x.t && isFinite(x.c) && x.c > 0; })
      .sort(function (a, b) { return a.t - b.t; });
    if (!items.length) throw new Error('该股票没有可用的 K 线数据');
    return items;
  }

  /* ---------------- 分时（当日 / 历史日） ---------------- */
  var MODE_KEY = 'fuyao_kline_mode';

  function todayKey() {
    var d = new Date();
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
  }
  /* 最新一根 K 线的交易日。周末/节假日打开时「今天」没有分时数据，
     用这个回落到最近一个有交易的日期，否则分时永远停在「加载分时…」 */
  function latestDayKey() {
    var a = st.items;
    return a && a.length ? dayKeyOf(a[a.length - 1].t) : '';
  }
  /* 东财 5 分钟 K 只认 beg+end，带 end+lmt 会直接断连；beg 取目标日往前 30 天 */
  function begKeyOf(dateKey) {
    var s = String(dateKey || todayKey()).replace(/\D/g, '').slice(0, 8);
    var d = new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
    d.setDate(d.getDate() - 30);
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
  }
  function loadMode() {
    try { var m = localStorage.getItem(MODE_KEY); if (m === 'min' || m === 'day') st.mode = m; } catch (e) {}
  }
  function saveMode(m) { try { localStorage.setItem(MODE_KEY, m); } catch (e) {} }
  function syncMinIndBtns() {
    if (!dom.minbar) return;
    var bs = dom.minbar.querySelectorAll('[data-mind]');
    for (var i = 0; i < bs.length; i++) {
      bs[i].classList.toggle('on', !!(st.minInd && st.minInd[bs[i].getAttribute('data-mind')]));
    }
  }

  /* 昨日分时：成交对比要拿它算累计成交额。只在需要时拉一次，
     切股票/切日期会重置，拉回来再重画一次。 */
  async function ensurePrevMinute() {
    var d = st.min;
    if (!d || !d.ok || !d.date) return;
    var dk = d.date;
    if (st.minPrevKey === dk) return;
    st.minPrevKey = dk;
    st.minPrev = null;
    var pk = prevDayKeyOf(dk);
    if (!pk) return;
    var j = await fetchMinute(st.code, pk);
    if (st.minPrevKey !== dk) return;
    st.minPrev = (j && j.ok) ? withOpenAnchor(j) : null;
    if (st.mode === 'min' && st.opened) drawMinute();
  }

  function syncModeBtns() {
    if (!dom.mode) return;
    var bs = dom.mode.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      bs[i].classList.toggle('on', bs[i].getAttribute('data-mode') === st.mode);
    }
    if (dom.mask) dom.mask.classList.toggle('fk-min', st.mode === 'min');
    syncMinIndBtns();
  }
  function minLabel(m) {
    var t = m <= 120 ? 570 + m : 780 + (m - 120);
    return pad2(Math.floor(t / 60)) + ':' + pad2(t % 60);
  }
  function keyLabel(k) { return k.slice(0, 4) + '-' + k.slice(4, 6) + '-' + k.slice(6, 8); }

  function secIdOf(code) {
    var c = String(code || '').toUpperCase();
    var bare = c.split('.')[0].replace(/\D/g, '');
    var mk = c.slice(-2);
    if (mk === 'SH') return '1.' + bare;
    if (mk === 'SZ' || mk === 'BJ') return '0.' + bare;
    /* 只有 6 位时靠首位判市场：6 开头沪市，8/4/9 开头北交所，其余深市 */
    return (bare[0] === '6' ? '1.' : '0.') + bare;
  }
  /* 本机接口要 002579.SZ 这种形态，6 位纯代码补齐后缀 */
  function fullCodeOf(code) {
    var c = String(code || '').trim().toUpperCase();
    if (/^\d{6}\.(SH|SZ|BJ)$/.test(c)) return c;
    var b = c.replace(/\D/g, '').slice(0, 6);
    if (b.length !== 6) return c;
    return b + '.' + (b[0] === '6' ? 'SH' : (/^[489]/.test(b) ? 'BJ' : 'SZ'));
  }
  function minIdxOf(hh, mm) {
    var t = Number(hh) * 60 + Number(mm);
    if (t >= 570 && t <= 690) return t - 570;
    if (t >= 780 && t <= 900) return 120 + (t - 780);
    return -1;
  }

  /* 直连东财：本机服务是旧版本（没有 /api/minute）或 App 内 file:// 时兜底。
     近 5 个交易日 1 分钟原生带均价；更早用 5 分钟 K 聚合，均价按累计额/累计量算。 */
  async function fetchMinuteDirect(code, dateKey) {
    var secid = secIdOf(code);
    var want = dateKey || todayKey();
    var EM = 'https://push2his.eastmoney.com/api/qt/stock/';
    try {
      var j = await fetch(EM + 'trends2/get?secid=' + secid +
        '&fields1=f1,f2,f3,f4,f5,f6,f7,f8&fields2=f51,f52,f53,f54,f55,f56,f57,f58&iscr=0&ndays=5',
        { signal: AbortSignal.timeout(9000) }).then(function (r) { return r.json(); });
      var tr = (j && j.data && j.data.trends) || [];
      var pts = [];
      tr.forEach(function (line) {
        var a = line.split(',');
        if (!a[0] || a[0].slice(0, 10).replace(/-/g, '') !== want) return;
        var m = minIdxOf(a[0].slice(11, 13), a[0].slice(14, 16));
        if (m < 0) return;
        pts.push({ m: m, p: +a[2], o: +a[1], h: +a[3], l: +a[4], v: +a[5] || 0, avg: +a[7] || null });
      });
      if (pts.length > 1) {
        pts.sort(function (x, y) { return x.m - y.m; });
        /* preClose 永远是「最新交易日」的昨收，看历史日会串日期；
           历史日一律用日 K 的前一根收盘。这里取不到就留 null，
           交给 drawMinute 的 preOfMinute 用 st.items 再补一次。 */
        var preD = want === todayKey() ? (+(j.data.preClose) || null) : null;
        if (!preD) {
          try {
            var dk2 = await fetch(EM + 'kline/get?secid=' + secid +
              '&fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56,f57&fqt=0&klt=101&beg=' + begKeyOf(want) + '&end=' + want,
              { signal: AbortSignal.timeout(7000) }).then(function (r) { return r.json(); });
            var arr2 = (dk2 && dk2.data && dk2.data.klines) || [];
            var hit2 = -1;
            for (var i3 = 0; i3 < arr2.length; i3++) {
              if (arr2[i3].slice(0, 10).replace(/-/g, '') === want) { hit2 = i3; break; }
            }
            var prev2 = hit2 > 0 ? arr2[hit2 - 1] : null;
            if (prev2) preD = +prev2.split(',')[2] || null;
          } catch (e3) { /* 拿不到就让上层补 */ }
        }
        return { ok: true, code: code, date: want, pre: preD, gran: 1, points: pts };
      }
    } catch (e) { /* 落到下面 */ }

    try {
      var k = await fetch(EM + 'kline/get?secid=' + secid +
        '&fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56,f57&fqt=0&klt=5&beg=' + begKeyOf(want) + '&end=' + want,
        { signal: AbortSignal.timeout(9000) }).then(function (r) { return r.json(); });
      var kl = (k && k.data && k.data.klines) || [];
      var p2 = [], cv = 0, ca = 0;
      kl.forEach(function (s) {
        var a = s.split(',');
        if (a[0].slice(0, 10).replace(/-/g, '') !== want) return;
        var m = minIdxOf(a[0].slice(11, 13), a[0].slice(14, 16));
        if (m < 0) return;
        var vol = +a[5] || 0, amt = +a[6] || 0;
        cv += vol; ca += amt;
        p2.push({
          m: m, p: +a[2], o: +a[1], h: +a[3], l: +a[4], v: vol,
          avg: cv > 0 ? Math.round(ca / (cv * 100) * 1000) / 1000 : null
        });
      });
      if (!p2.length) return { ok: false, error: '该日没有分时数据（免费源仅可回溯约 1.5 个月）' };
      var pre = null;
      try {
        var dk = await fetch(EM + 'kline/get?secid=' + secid +
          '&fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56,f57&fqt=0&klt=101&beg=' + begKeyOf(want) + '&end=' + want,
          { signal: AbortSignal.timeout(7000) }).then(function (r) { return r.json(); });
        var arr = (dk && dk.data && dk.data.klines) || [];
        var hit = -1;
        for (var i2 = 0; i2 < arr.length; i2++) {
          if (arr[i2].slice(0, 10).replace(/-/g, '') === want) { hit = i2; break; }
        }
        var prev = hit > 0 ? arr[hit - 1] : (hit === 0 ? null : arr[arr.length - 1]);
        if (prev) pre = +prev.split(',')[2] || null;
      } catch (e2) { /* 昨收拿不到就让纵轴按首点近似 */ }
      return { ok: true, code: code, date: want, pre: pre, gran: 5, points: p2 };
    } catch (e) { /* 网络不通 */ }

    return { ok: false, error: '取不到分时：本机服务不可用，直连行情源也失败' };
  }

  async function fetchMinute(code, dateKey) {
    var q = '/api/minute?code=' + encodeURIComponent(fullCodeOf(code)) + (dateKey ? '&date=' + dateKey : '');
    try {
      var r = await fetch(q, { cache: 'no-store' });
      if (r && r.ok) {
        var j = await r.json();
        if (j && j.ok) return j;
        /* 明确是「这一天没有」就不用再试直连，省一次往返 */
        if (j && j.error && /可回溯/.test(j.error)) return j;
      }
    } catch (e) { /* 旧版服务 404 / file:// / 断网，走直连 */ }
    return fetchMinuteDirect(code, dateKey);
  }

  /* 09:30 开盘锚点：通达信/新浪的 1、5 分钟线首根是 09:31/09:35 的收盘分钟，
     缺 09:30 那一点。直接画会让价格线从第一分钟收盘价起跳，开盘瞬间看起来落在均价线下方。
     首点带开盘价 o 且 m>0 时补一个 09:30 点：价格=开盘价、均价=开盘价（集合竞价成交价），
     量额记 0（开盘量仍在首根分钟里，不重复统计）。 */
  function withOpenAnchor(d) {
    if (!d || !d.ok || !Array.isArray(d.points) || !d.points.length) return d;
    var p0 = d.points[0];
    if (!p0 || Number(p0.m) <= 0) return d;
    var open = Number(p0.o);
    if (!(open > 0)) return d;
    d.points = [{ m: 0, p: open, o: open, h: open, l: open, v: 0, avg: open, amt: 0 }].concat(d.points);
    return d;
  }

  async function loadMinute(dateKey) {
    var dk = String(dateKey || '');
    /* 同一档已经拉过就直接画：点「分时」不再等一次往返 */
    if (st.min && st.min.ok && st.minDate === dk &&
        String(st.min.date || '') === (dk || todayKey())) {
      drawMinute();
      return;
    }
    st.minDate = dk;
    st.min = null;
    st.minHover = -1;
    var my = ++st.minReq;
    clearChartGraphics();
    var e = dom.chart.querySelector('.fk-empty');
    if (e) e.textContent = '加载分时…';
    else dom.chart.insertAdjacentHTML('beforeend', '<div class="fk-empty">加载分时…</div>');
    dom.meta.innerHTML = '<span>加载分时…</span>';
    dom.stat.innerHTML = '';
    dom.legend.innerHTML = '';
    dom.cursor.style.display = 'none';
    var j = await fetchMinute(st.code, st.minDate);
    if (my !== st.minReq || !st.opened) return;
    st.min = withOpenAnchor(j);
    drawMinute();
  }

  /* 分时的 0 轴 = 昨收。接口没给（历史日 / 旧缓存 / App 直连）时，
     用内存里的日 K 取该日的前一根收盘来补；绝不能拿当天第一个点顶替——
     跳空高开时首点比昨收高好几个点，整张图的 0 轴、涨跌幅、右侧百分比全歪。
     返回 0 表示确实取不到，调用方再退回首点并在信息条上标注。 */
  function preOfMinute(d) {
    var p = Number(d && d.pre);
    if (isFinite(p) && p > 0) return p;
    var dk = d && d.date;
    var all = st.items || [];
    if (dk) {
      for (var i = 0; i < all.length; i++) {
        if (dayKeyOf(all[i].t) === dk) {
          var prev = all[i - 1];
          if (prev && Number(prev.c) > 0) return Number(prev.c);
          break;
        }
      }
    }
    return 0;
  }

  /* ---------------- 分时副图：MACD / 成交对比 ----------------
     两个副图各自独立开关，存在本地，下次打开还是上次的选择。
     同时开两个时高度对半分，再多就压成纸条了，所以这里只做两个。 */
  var MIN_IND_KEY = 'fuyao_kline_minind';
  function loadMinInd() {
    try {
      var raw = localStorage.getItem(MIN_IND_KEY);
      if (raw) {
        var o = JSON.parse(raw);
        return { macd: !!o.macd, amt: !!o.amt };
      }
    } catch (e) { /* 隐私模式读不到就当默认 */ }
    return { macd: false, amt: false };
  }
  function saveMinInd() {
    try { localStorage.setItem(MIN_IND_KEY, JSON.stringify(st.minInd)); } catch (e) {}
  }
  /* 标准 EMA 递推，MACD 用 */
  function emaArray(arr, n) {
    var k = 2 / (n + 1), out = [], e = null;
    for (var i = 0; i < arr.length; i++) {
      e = e == null ? arr[i] : arr[i] * k + e * (1 - k);
      out.push(e);
    }
    return out;
  }
  /* 分时 MACD(12,26,9)：拿 1 分钟收盘价按标准算法递推 */
  function minMacd(pts) {
    var c = pts.map(function (q) { return q.p; });
    var e12 = emaArray(c, 12), e26 = emaArray(c, 26);
    var dif = c.map(function (_, i) { return e12[i] - e26[i]; });
    var dea = emaArray(dif, 9);
    var bar = dif.map(function (v, i) { return (v - dea[i]) * 2; });
    return { dif: dif, dea: dea, bar: bar };
  }
  /* 目标交易日的前一个交易日（用来拉昨日分时做成交对比） */
  function prevDayKeyOf(dk) {
    var all = st.items || [];
    for (var i = 0; i < all.length; i++) {
      if (dayKeyOf(all[i].t) === dk) return i > 0 ? dayKeyOf(all[i - 1].t) : '';
    }
    return '';
  }

  function drawMinute() {
    var d = st.min, box = chartBox();
    var W = box.w || 720, H = box.h || 380;
    LAST_CHART_BOX = { w: W, h: H };
    var pal = palette();
    st.minPal = pal;   /* syncMinTags 跟着光标每帧要用，别每次都去读一遍 CSS */
    if (!d || !d.ok || !d.points || d.points.length < 2) {
      clearChartGraphics();
      var msg = (d && d.error) || '该日没有可用的分时数据';
      var e2 = dom.chart.querySelector('.fk-empty');
      if (e2) e2.textContent = msg;
      else dom.chart.insertAdjacentHTML('beforeend', '<div class="fk-empty">' + esc(msg) + '</div>');
      dom.meta.innerHTML = '';
      dom.stat.innerHTML = '<span class="fk-src">' + esc(msg) + '</span>';
      dom.legend.innerHTML = '';
      return;
    }

    var pts = d.points, pre = preOfMinute(d);
    var preOk = pre > 0;
    if (!preOk) pre = pts[0].p;
    /* 同花顺口径：左侧价格列、右侧百分比列，中间才是画布。
       窄屏两列都收窄，优先保画布宽度。 */
    var narrow = W < 420;
    var padL = narrow ? 40 : 47, padR = narrow ? 45 : 55, padT = 12, padB = 24;
    /* 副图：开了几个就各分一块，量能区跟着收窄，主图还留得住 */
    var subList = [];
    if (st.minInd && st.minInd.macd) subList.push('macd');
    if (st.minInd && st.minInd.amt) subList.push('amt');
    var subN = subList.length;
    var gapY = 14;
    var volH = Math.round(H * (subN ? 0.11 : 0.18));
    var subH = subN ? Math.round(H * (subN > 1 ? 0.11 : 0.15)) : 0;
    var priceH = Math.max(44, H - padT - padB - volH - gapY - subN * (subH + gapY));
    var innerW = Math.max(60, W - padL - padR);
    var axisX = W - padR;
    var xOf = function (m) { return padL + (m / 240) * innerW; };

    /* 纵轴：同花顺口径——以昨收为中轴对称，半幅 = 全天最大单边偏离。
       涨停票自然撑到 ±10%（好当家 ±10.09%），小振幅票就收到自身幅度
       （伊利股份 ±2.96%），既不留死白，也不会把价格线顶出框。
       不额外加余量：同花顺就是贴边的，加 8% 反而显得缩。 */
    var upDev = 0, dnDev = 0;
    pts.forEach(function (q) {
      var p1 = Number(q.p);
      if (isFinite(p1) && p1 > 0) {
        if (p1 - pre > upDev) upDev = p1 - pre;
        if (pre - p1 > dnDev) dnDev = pre - p1;
      }
      var a1 = Number(q.avg);
      if (isFinite(a1) && a1 > 0) {
        if (a1 - pre > upDev) upDev = a1 - pre;
        if (pre - a1 > dnDev) dnDev = pre - a1;
      }
    });
    var half = Math.max(upDev, dnDev);
    /* 一字板/几乎无波动：给一个最小半幅，否则所有点压在一条线上、刻度全是同一个数 */
    if (!(half > 0) || half < pre * 0.003) half = pre * 0.003;
    var hi = pre + half, lo = pre - half;
    /* 光标横线要用同一套坐标，存下来给 showMinCursor 读，避免两处各算一套 */
    st.minAxis = { hi: hi, lo: lo, padT: padT, priceH: priceH };
    var yP = function (v) { return padT + ((hi - v) / (hi - lo)) * priceH; };
    var volTop = padT + priceH + gapY;
    var subTop = volTop + volH + gapY;
    var chartBot = subN ? (subTop + subN * subH + (subN - 1) * gapY) : (volTop + volH);
    var maxV = 0;
    pts.forEach(function (q) { if ((q.v || 0) > maxV) maxV = q.v || 0; });
    if (!maxV) maxV = 1;
    /* 柱顶留 13px：左上角那行「量 xxx手」就在这一带，柱子顶上去就压字了 */
    var yV = function (v) { return volTop + volH - (v / maxV) * (volH - 13); };

    var grid = pal.light ? 'rgba(0,0,0,.055)' : 'rgba(255,255,255,.05)';
    var strong = pal.light ? 'rgba(0,0,0,.10)' : 'rgba(255,255,255,.09)';
    var s = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">';

    /* 11 档水平网格（10 等分），和同花顺完全一致：涨停票就是
       +10.09/+8.07/+6.05/+4.03/+2.02/0/-2.02… 这样一串。
       价格标在左列、百分比标在右列，互不挤；最新价那一档跳过，避免压字。 */
    var yPre = yP(pre);
    var lastP0 = pts[pts.length - 1].p;
    var yLast0 = yP(lastP0);
    for (var k = 0; k <= 10; k++) {
      var gy = padT + (priceH * k) / 10;
      var gv = hi - ((hi - lo) * k) / 10;
      var gp = ((gv - pre) / pre) * 100;
      var isPre = Math.abs(gv - pre) < 0.0001;
      s += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) +
        '" stroke="' + ((k === 0 || k === 10 || isPre) ? strong : grid) + '" stroke-width="1"/>';
      if (Math.abs(gy - yLast0) > 9) {
        /* 昨收那一档用正文色（其余用 dim），一眼能认出 0% 在哪 */
        s += '<text x="' + (padL - 6) + '" y="' + (gy + 3.4).toFixed(1) + '" text-anchor="end" fill="' +
          (isPre ? pal.text : pal.dim) + '" font-size="9.5" font-family="inherit" opacity="' +
          (isPre ? '.85' : '.9') + '">' + gv.toFixed(2) + '</text>';
        s += '<text x="' + (W - 4) + '" y="' + (gy + 3.4).toFixed(1) + '" text-anchor="end" fill="' +
          (isPre ? pal.dim : (gp > 0.0001 ? pal.up : (gp < -0.0001 ? pal.down : pal.dim))) +
          '" font-size="9.5" font-weight="600" font-family="inherit">' + (Math.abs(gp) < 0.005 ? '' : (gp > 0 ? '+' : '')) + gp.toFixed(2) + '%</text>';
      }
    }
    /* 昨收：单独一条虚线压在 0% 那条网格上。文字已经在上面那轮画过，
       这里不再画第二遍——同一坐标叠两层同样的字只会发虚。 */
    if (yPre >= padT - 0.5 && yPre <= padT + priceH + 0.5) {
      s += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + yPre.toFixed(1) + '" y2="' + yPre.toFixed(1) +
        '" stroke="' + pal.dim + '" stroke-width="1" stroke-dasharray="4 3" opacity=".45"/>';
    }
    /* 午休分隔：11:30 和 13:00 是同一根 X，画淡竖线，否则中间那段看着像断线 */
    var xNoon = xOf(120);
    s += '<line x1="' + xNoon.toFixed(1) + '" x2="' + xNoon.toFixed(1) + '" y1="' + padT + '" y2="' + chartBot.toFixed(1) +
      '" stroke="' + strong + '" stroke-width="1" stroke-dasharray="2 3" opacity=".7"/>';
    s += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + (volTop - gapY / 2).toFixed(1) +
      '" y2="' + (volTop - gapY / 2).toFixed(1) + '" stroke="' + strong + '" stroke-width="1"/>';
    /* 峰值贴右，左侧只留当前分钟量，免得两个「万」并排看不出谁是谁 */
    s += '<text x="' + (W - 4) + '" y="' + (volTop + 8).toFixed(1) + '" text-anchor="end" fill="' + pal.dim +
      '" font-size="9" font-family="inherit">' + fmtVol(maxV) + '</text>';
    /* 当前分钟的成交量，随光标走（右边那个数是全天峰值，不是当前量） */
    s += '<text id="fkMinVol" x="' + (padL + 4) + '" y="' + (volTop + 9).toFixed(1) + '" fill="' + pal.dim +
      '" font-size="9" font-family="inherit"></text>';

    /* 价格线：黑/白 1.2px 实线（同花顺就是一根实线，不做渐变不做发光） */
    var lineD = '', lastX = padL;
    for (var i = 0; i < pts.length; i++) {
      var q = pts[i];
      var xx = xOf(q.m);
      lineD += (i ? 'L' : 'M') + xx.toFixed(1) + ' ' + yP(q.p).toFixed(1) + ' ';
      lastX = xx;
    }
    var lastP = pts[pts.length - 1].p;
    var ud = lastP >= pre ? pal.up : pal.down;
    /* 填充：价格线到昨收线之间，很淡。之前 0.1 的绿糊成一块色布，
       把整张图压成"跌停块"，降到 0.07 只留一点方向感 */
    var areaD = lineD + 'L' + lastX.toFixed(1) + ' ' + yPre.toFixed(1) +
      ' L' + xOf(pts[0].m).toFixed(1) + ' ' + yPre.toFixed(1) + ' Z';
    s += '<path d="' + areaD + '" fill="' + hexA(ud, 0.055) + '" stroke="none"/>';
    /* 价格线：同花顺在深色底上是浅白一根实线。这里不能用 pal.text——
       dashboard 的 --text 是浅色主题的深墨色，套到深色面板上就变成一根黑线，
       整条走势糊在背景里看不见。 */
    s += '<path d="' + lineD + '" fill="none" stroke="' + (pal.light ? '#1a2433' : '#e9f0fa') +
      '" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>';

    /* 均价线：同花顺那根黄线，1px 实色，不带透明度衰减 */
    var avgD = '';
    for (var j = 0; j < pts.length; j++) {
      var aq = pts[j];
      if (aq.avg == null) continue;
      avgD += (avgD ? 'L' : 'M') + xOf(aq.m).toFixed(1) + ' ' + yP(aq.avg).toFixed(1) + ' ';
    }
    if (avgD) s += '<path d="' + avgD + '" fill="none" stroke="#f5b301" stroke-width="1" stroke-linejoin="round"/>';

    /* 当日最高/最低：同花顺在这两个点上打小圆点+价格，短线一眼知道极值在哪。
       一字板时高低是同一点，只标一次，否则红绿两个价叠在一起糊成一团。 */
    var iHi = 0, iLo = 0;
    for (var t2 = 1; t2 < pts.length; t2++) {
      if (pts[t2].p > pts[iHi].p) iHi = t2;
      if (pts[t2].p < pts[iLo].p) iLo = t2;
    }
    var extList = (iHi === iLo) ? [[iHi, pal.up, -1]] : [[iHi, pal.up, -1], [iLo, pal.down, 1]];
    extList.forEach(function (mk) {
      var mp2 = pts[mk[0]];
      if (!mp2) return;
      var mx = xOf(mp2.m), my = yP(mp2.p);
      s += '<circle cx="' + mx.toFixed(1) + '" cy="' + my.toFixed(1) + '" r="2" fill="' + mk[1] + '"/>';
      var ty = my + (mk[2] < 0 ? -5 : 11);
      if (ty < padT + 5) ty = my + 11;
      if (ty > padT + priceH - 1) ty = my - 5;
      s += '<text x="' + mx.toFixed(1) + '" y="' + ty.toFixed(1) + '" text-anchor="middle" fill="' + mk[1] +
        '" font-size="8.5" font-family="inherit">' + mp2.p.toFixed(2) + '</text>';
    });

    /* 量柱（按该分钟涨跌着色；平盘时退回相对昨收的方向，
       否则一字跌停每分钟都是 o==p，会被判成上涨画成红柱） */
    var bw = Math.max(1, Math.min((innerW / 241) * 0.72, 6));
    pts.forEach(function (q2) {
      /* 封死板/停牌期间每分钟成交量是 0。以前照画 0.8px 高的小柱，
         241 根连起来就是底部一条荧光细线，看着像多画了一条轴。
         极小的量（不足当日峰值 0.15%）同样不画，道理一样。 */
      if (!(q2.v > 0) || q2.v < maxV * 0.0015) return;
      var vy = yV(q2.v || 0);
      var hgt = volTop + volH - vy;
      /* 不足 1.6px 的量柱不画：跌停封死后每分钟剩几手，241 根连起来就是一条假轴 */
      if (hgt < 1.6) return;
      /* 东财对一字板会把分钟开盘价给成 0，直接拿来比会把全天判成上涨；
         开盘价无效时退回昨收 */
      var base = (q2.o != null && q2.o > 0) ? q2.o : pre;
      var col;
      if (q2.p > base) col = pal.up;
      else if (q2.p < base) col = pal.down;
      else col = q2.p >= pre ? pal.up : pal.down;
      s += '<rect x="' + (xOf(q2.m) - bw / 2).toFixed(1) + '" y="' + vy.toFixed(1) + '" width="' + bw.toFixed(1) +
        '" height="' + hgt.toFixed(1) + '" fill="' + hexA(col, 0.65) + '"/>';
    });

    /* ---- 分时副图：MACD / 成交对比（今日 vs 昨日累计成交额） ---- */
    if (subN) {
      subList.forEach(function (name, si) {
        var top = subTop + si * (subH + gapY);
        var bot = top + subH;
        var mid = (top + bot) / 2;
        s += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + bot.toFixed(1) + '" y2="' + bot.toFixed(1) +
          '" stroke="' + grid + '" stroke-width="1"/>';
        if (name === 'macd') {
          var mc = minMacd(pts);
          var mMax = 1e-9;
          for (var mi = 0; mi < pts.length; mi++) {
            var abs1 = Math.abs(mc.dif[mi]), abs2 = Math.abs(mc.dea[mi]), abs3 = Math.abs(mc.bar[mi]);
            if (abs1 > mMax) mMax = abs1;
            if (abs2 > mMax) mMax = abs2;
            if (abs3 > mMax) mMax = abs3;
          }
          /* 上下各留 13px 给「MACD(12,26,9) DIF/DEA/MACD」那行字 */
          var halfM = Math.max(8, subH / 2 - 13);
          var yM = function (v) { return mid - (v / mMax) * halfM; };
          s += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + mid.toFixed(1) + '" y2="' + mid.toFixed(1) +
            '" stroke="' + strong + '" stroke-width="1" stroke-dasharray="3 3"/>';
          var bwM = Math.max(1, Math.min((innerW / 241) * 0.72, 6));
          var y0M = yM(0);
          for (var mi2 = 0; mi2 < pts.length; mi2++) {
            var y1M = yM(mc.bar[mi2]);
            var bhM = Math.abs(y1M - y0M);
            if (bhM < 0.6) continue;
            s += '<rect x="' + (xOf(pts[mi2].m) - bwM / 2).toFixed(1) + '" y="' + Math.min(y0M, y1M).toFixed(1) +
              '" width="' + bwM.toFixed(1) + '" height="' + bhM.toFixed(1) +
              '" fill="' + hexA(mc.bar[mi2] >= 0 ? pal.up : pal.down, 0.8) + '"/>';
          }
          var dD = '', aD = '';
          for (var mi3 = 0; mi3 < pts.length; mi3++) {
            var xx3 = xOf(pts[mi3].m).toFixed(1);
            dD += (mi3 ? 'L' : 'M') + xx3 + ' ' + yM(mc.dif[mi3]).toFixed(1) + ' ';
            aD += (mi3 ? 'L' : 'M') + xx3 + ' ' + yM(mc.dea[mi3]).toFixed(1) + ' ';
          }
          s += '<path d="' + dD + '" fill="none" stroke="#4fc3f7" stroke-width="1"/>';
          s += '<path d="' + aD + '" fill="none" stroke="#ffd54f" stroke-width="1"/>';
          /* 指标名 + 当前值：DIF/DEA/MACD 三色，值随鼠标所在分钟跳，
             默认停在最后一根。见 syncMinTags()。 */
          st.minMacdCache = mc;
          st.minMacdMax = mMax;
          st.minNarrow = innerW < 380;
          s += '<text id="fkMacdVals" x="' + (padL + 4) + '" y="' + (top + 10) + '" fill="' + pal.dim +
            '" font-size="9" font-family="inherit"></text>';
          /* 右侧标量级，否则一条平线看不出幅度多大 */
          s += '<text x="' + (W - 4) + '" y="' + (top + 10) + '" text-anchor="end" fill="' + pal.dim +
            '" font-size="9" font-family="inherit">' + fxMacd(mMax) + '</text>';
        } else if (name === 'amt') {
          /* 5 分钟粒度的历史日东财不给成交额（amt 全空），用手数×价×100 估一个，
             量级够做昨天的对比就行，别因为字段缺失整条黄线贴地 */
          var amtOf = function (q) {
            var a = Number(q.amt);
            if (isFinite(a) && a > 0) return a;
            var vv = Number(q.v) || 0, pp = Number(q.p) || 0;
            return vv * pp * 100;
          };
          var cum = [], acc = 0;
          for (var ci = 0; ci < pts.length; ci++) { acc += amtOf(pts[ci]); cum.push(acc); }
          var todayAmt = cum[cum.length - 1] || 0;
          var prevCum = null;
          if (st.minPrev && st.minPrev.ok && st.minPrev.points && st.minPrev.points.length) {
            var pm = {};
            st.minPrev.points.forEach(function (pq) { pm[pq.m] = amtOf(pq); });
            prevCum = []; var acc2 = 0;
            for (var pk = 0; pk <= 240; pk++) {
              if (pm[pk] != null) acc2 += pm[pk];
              prevCum.push(acc2);
            }
            if (!prevCum[240]) prevCum = null;
          }
          var aMax = todayAmt || 1;
          if (prevCum && prevCum[240] > aMax) aMax = prevCum[240];
          /* 顶部留 17px 给「今日总额/昨日总额/变化率」那行字 */
          var yA = function (v) { return bot - 3 - (v / aMax) * (subH - 20); };
          var aLine = '';
          for (var ai = 0; ai < pts.length; ai++) {
            aLine += (ai ? 'L' : 'M') + xOf(pts[ai].m).toFixed(1) + ' ' + yA(cum[ai]).toFixed(1) + ' ';
          }
          s += '<path d="' + aLine + '" fill="none" stroke="#4fc3f7" stroke-width="1.2" stroke-linejoin="round"/>';
          if (prevCum) {
            var pLine = '';
            for (var pk2 = 0; pk2 <= 240; pk2++) {
              pLine += (pk2 ? 'L' : 'M') + xOf(pk2).toFixed(1) + ' ' + yA(prevCum[pk2]).toFixed(1) + ' ';
            }
            s += '<path d="' + pLine + '" fill="none" stroke="#ffd54f" stroke-width="1" stroke-linejoin="round"/>';
          }
          /* 顶部一行：今日总额 / 昨日总额 / 变化率，配色和东财一致 */
          var head = '今日总额 <tspan fill="#4fc3f7">' + fmtAmt(todayAmt) + '</tspan>';
          if (prevCum) {
            var pTot = prevCum[240] || 0;
            head += ' 昨日总额 <tspan fill="#ffd54f">' + fmtAmt(pTot) + '</tspan>';
            if (pTot > 0) {
              var rate = ((todayAmt - pTot) / pTot) * 100;
              head += ' 变化率 <tspan fill="' + (rate >= 0 ? pal.up : pal.down) + '">' +
                (rate >= 0 ? '+' : '') + rate.toFixed(2) + '%</tspan>';
            }
          } else {
            head += ' <tspan fill="' + pal.dim + '">昨日数据加载中…</tspan>';
          }
          s += '<text x="' + (padL + 4) + '" y="' + (top + 10) + '" fill="' + pal.dim +
            '" font-size="9" font-family="inherit">' + head + '</text>';
          /* 纵轴上限贴右 */
          s += '<text x="' + (W - 4) + '" y="' + (top + 10) + '" text-anchor="end" fill="' + pal.dim +
            '" font-size="9" font-family="inherit">' + fmtAmt(aMax) + '</text>';
        }
      });
    }

    /* 时间轴：午休不占宽度，11:30 与 13:00 同格 */
    var ticks = innerW < 320
      ? [[0, '09:30'], [120, '11:30/13:00'], [240, '15:00']]
      : [[0, '09:30'], [60, '10:30'], [120, '11:30/13:00'], [180, '14:00'], [240, '15:00']];
    ticks.forEach(function (t) {
      var tx = padL + (t[0] / 240) * innerW;
      var anchor = t[0] === 0 ? 'start' : (t[0] === 240 ? 'end' : 'middle');
      s += '<text x="' + tx.toFixed(1) + '" y="' + (H - 7) + '" text-anchor="' + anchor + '" fill="' + pal.dim +
        '" font-size="9.5" font-family="inherit">' + t[1] + '</text>';
    });

    /* 最新价：左侧价格列画实心块盖住当前档刻度（同花顺就这么高亮），
       百分比单独放右列，不会和价格挤成一团 */
    var yLast = yP(lastP);
    var lastChg = pre ? ((lastP - pre) / pre) * 100 : 0;
    s += '<rect x="2" y="' + (yLast - 7.5).toFixed(1) + '" width="' + (padL - 12) + '" height="15" rx="2.5" fill="' + ud + '"/>';
    s += '<text x="' + ((padL - 10) / 2).toFixed(1) + '" y="' + (yLast + 3.4).toFixed(1) +
      '" text-anchor="middle" fill="#fff" font-size="9.5" font-weight="700" font-family="inherit">' +
      lastP.toFixed(2) + '</text>';
    s += '<text x="' + (W - 4) + '" y="' + (yLast + 3.4).toFixed(1) + '" text-anchor="end" fill="' + ud +
      '" font-size="9.5" font-weight="700" font-family="inherit">' +
      (lastChg >= 0 ? '+' : '') + lastChg.toFixed(2) + '%</text>';
    s += '</svg>';

    var e3 = dom.chart.querySelector('.fk-empty');
    if (e3) e3.parentNode.removeChild(e3);
    clearChartGraphics();
    dom.chart.insertAdjacentHTML('afterbegin', s);

    renderMinMeta(pts.length - 1);
    dom.legend.innerHTML = '<span><i style="background:' + (pal.light ? '#1a2433' : '#e9f0fa') + '"></i>价格</span>' +
      '<span><i style="background:#f5b301"></i>均价</span>';
    var granTxt = d.gran === 1 ? '1 分钟' : d.gran + ' 分钟';
    dom.stat.innerHTML = '<span class="fk-chip" style="background:' + (pal.light ? '#243449' : '#33455f') +
      ';color:#fff">分时</span><span class="fk-k">' + keyLabel(d.date) + '</span>' +
      '<span class="fk-src">' + granTxt + (d.date === todayKey() ? ' · 当日' : ' · 历史') +
      ' · 昨收 ' + (preOk ? pre.toFixed(2) : '<b style="color:#ff5252">未取到</b>') + '</span>';

    /* 同上：信息条/图例换行后容器变矮，按新尺寸补画一次 */
    var bb2 = chartBox();
    if (!st._fit && (Math.abs(bb2.h - H) > 2 || Math.abs(bb2.w - W) > 2)) {
      st._fit = 1;
      drawMinute();
      st._fit = 0;
      return;
    }
    /* 成交对比要有昨日分时才画得出黄线，第一次画完就顺手拉一次 */
    if (subN && subList.indexOf('amt') >= 0 && !st.minPrev) ensurePrevMinute();
  }

  function renderMinMeta(idx) {
    var d = st.min;
    if (!d || !d.ok || !d.points || !d.points.length) { dom.meta.innerHTML = ''; return; }
    var pts = d.points, pre = preOfMinute(d);
    if (!(pre > 0)) pre = pts[0].p;
    var i = Math.max(0, Math.min(pts.length - 1, idx == null ? pts.length - 1 : idx));
    var q = pts[i];
    var chg = pre ? ((q.p - pre) / pre) * 100 : 0;
    var cls = chg > 0 ? 'up' : chg < 0 ? 'down' : '';
    /* 最高/最低/总量走全天口径，不随鼠标位置跳变 */
    var hiAll = 0, loAll = 0, volAll = 0, amtAll = 0;
    for (var t = 0; t < pts.length; t++) {
      var pp = pts[t];
      var hh = pp.h != null ? pp.h : pp.p, ll = pp.l != null ? pp.l : pp.p;
      if (!t || hh > hiAll) hiAll = hh;
      if (!t || ll < loAll) loAll = ll;
      volAll += pp.v || 0;
      /* 老缓存没有 amt 字段，用手数×价×100 估一个，量级对得上就够看 */
      amtAll += pp.amt || (pp.v ? pp.v * pp.p * 100 : 0);
    }
    /* 涨跌停价、振幅、还有多少空间到板——短线看这张图最先要的就是这几个数 */
    var amp = pre ? ((hiAll - loAll) / pre) * 100 : 0;
    var devAll = pre ? (Math.max(Math.abs(hiAll - pre), Math.abs(loAll - pre)) / pre) * 100 : 0;
    var lp = effLimitPct(st.code, st.name, devAll);
    var upP = lp ? Math.round(pre * (1 + lp) * 100) / 100 : 0;
    var dnP = lp ? Math.round(pre * (1 - lp) * 100) / 100 : 0;
    var distUp = upP && q.p ? ((upP - q.p) / q.p) * 100 : 0;
    var distDn = dnP && q.p ? ((q.p - dnP) / q.p) * 100 : 0;
    var limitTxt = '';
    if (lp) {
      /* 除了「离涨停价不到 0.02%」，还得要求价格没越过涨停价。
         否则昨收一旦偏小，4.53 站在 4.49 上方也会被判成涨停（603778 就这么反的）。
         这里比的是分时点自己的价 q.p —— 早期误写成日 K 的 it.c，分时路径下 it 根本没定义。 */
      if (distUp <= 0.02 && q.p <= upP + 0.005) limitTxt = '<span class="fk-key up">涨停</span>';
      else if (distDn <= 0.02 && q.p >= dnP - 0.005) limitTxt = '<span class="fk-key down">跌停</span>';
      else limitTxt = '<span>距涨停 <span class="fk-key up">' + distUp.toFixed(2) + '%</span>' +
        '<span class="fk-sub"> / 距跌停 </span><span class="fk-key down">' + distDn.toFixed(2) + '%</span></span>';
    }
    dom.meta.innerHTML =
      '<span class="fk-quote"><b class="' + cls + '">' + q.p.toFixed(2) + '</b>' +
        '<em class="' + cls + '">' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</em></span>' +
      (limitTxt ? '<span class="fk-sep"></span>' + limitTxt : '') +
      '<span class="fk-sep"></span>' +
      '<span>均价 ' + (q.avg != null ? q.avg.toFixed(2) : '—') + '</span>' +
      '<span>高 ' + hiAll.toFixed(2) + '</span>' +
      '<span>低 ' + loAll.toFixed(2) + '</span>' +
      '<span>振幅 ' + amp.toFixed(2) + '%</span>' +
      '<span>量 ' + fmtVol(volAll) + '</span>' +
      '<span>额 ' + (amtAll ? fmtAmt(amtAll) : '—') + '</span>' +
      '<span class="fk-sep"></span>' +
      '<span>' + minLabel(q.m) + '</span>';
    syncMinTags(i);
  }

  /* 副图里的指标数值：MACD 三线值 + 当前分钟成交量。
     只改这两个 <text> 的 innerHTML，不重画整张 SVG，鼠标滑过才不闪。 */
  function syncMinTags(i) {
    var d = st.min;
    if (!d || !d.ok || !d.points || !d.points.length) return;
    var svg = dom.chart.querySelector('svg');
    if (!svg) return;
    var k = Math.max(0, Math.min(d.points.length - 1, i == null ? d.points.length - 1 : i));
    var q = d.points[k];

    var mv = svg.querySelector('#fkMacdVals');
    if (mv) {
      var mc = st.minMacdCache;
      if (mc && mc.dif && k < mc.dif.length) {
        var dif = mc.dif[k] || 0, dea = mc.dea[k] || 0, bar = mc.bar[k] || 0;
        var pal2 = st.minPal || palette();
        var mg = st.minMacdMax || 0;
        var name = st.minNarrow ? 'MACD' : 'MACD(12,26,9)';
        mv.innerHTML =
          '<tspan fill="' + pal2.dim + '">' + name + '</tspan>' +
          '<tspan fill="#4fc3f7" dx="8">DIF ' + fxMacd(dif, mg) + '</tspan>' +
          '<tspan fill="#ffd54f" dx="8">DEA ' + fxMacd(dea, mg) + '</tspan>' +
          (st.minNarrow ? '' :
            '<tspan fill="' + (bar >= 0 ? pal2.up : pal2.down) + '" dx="8">MACD ' + fxMacd(bar, mg) + '</tspan>');
      }
    }

    var vv = svg.querySelector('#fkMinVol');
    if (vv) {
      var pal3 = st.minPal || palette();
      vv.innerHTML = '量 <tspan fill="' + ((q.v || 0) > 0 ? pal3.text : pal3.dim) + '">' +
        fmtVol(q.v || 0) + '</tspan>手';
    }
  }

  function showMinCursor(clientX) {
    var d = st.min;
    if (!d || !d.ok || !d.points || d.points.length < 2) return;
    var rect = dom.chart.getBoundingClientRect();
    var box = chartBox();
    var W = box.w;
    /* 与 drawMinute 同一套左右列宽，否则光标吸附会错位 */
    var _nar = W < 420;
    var padL = _nar ? 40 : 47, padR = _nar ? 45 : 55;
    var innerW = Math.max(60, W - padL - padR);
    var x = clientX - rect.left;
    /* 和 K 线保持一致：右侧 padR 是价格刻度区，也算图内，吸附到最后一根 */
    if (x < padL - 2 || x > W) { hideMinCursor(); return; }
    var m = ((x - padL) / innerW) * 240;
    if (m < 0) m = 0; else if (m > 240) m = 240;
    var best = 0, bd = 1e9;
    for (var i = 0; i < d.points.length; i++) {
      var dd = Math.abs(d.points[i].m - m);
      if (dd < bd) { bd = dd; best = i; }
    }
    st.minHover = best;
    renderMinMeta(best);
    var cx = padL + (d.points[best].m / 240) * innerW;
    var cur = dom.cursor;
    cur.style.display = 'block';
    cur.querySelector('i').style.left = Math.round(cx) + 'px';
    /* 横线 + 价格块：同花顺鼠标移到哪一分钟，就在那条价格上拉一条横线，
       左侧价格列给出这一分钟的价格。之前分时把这两个都藏了，只剩一根光秃秃的竖线。 */
    var qc = d.points[best];
    var preM = preOfMinute(d) || d.points[0].p;
    var pal = palette();
    /* 直接读 drawMinute 存下的纵轴参数，不再自己另算一套——
       以前这里用「板幅和 8% 余量取大」重算，和图上口径不一致，横线会飘。 */
    var yc = (function () {
      var ax = st.minAxis;
      if (ax && ax.hi > ax.lo && ax.priceH > 0) {
        return ax.padT + ((ax.hi - qc.p) / (ax.hi - ax.lo)) * ax.priceH;
      }
      /* 还没画过图（极小概率）：按同一口径现场算一遍 */
      var up = 0, dn = 0;
      d.points.forEach(function (qq) {
        if (qq.p - preM > up) up = qq.p - preM;
        if (preM - qq.p > dn) dn = preM - qq.p;
        if (qq.avg != null) {
          if (qq.avg - preM > up) up = qq.avg - preM;
          if (preM - qq.avg > dn) dn = preM - qq.avg;
        }
      });
      var half2 = Math.max(up, dn);
      if (!(half2 > 0) || half2 < preM * 0.003) half2 = preM * 0.003;
      var hh = preM + half2, ll = preM - half2;
      var pH = Math.max(50, box.h - 12 - 24 - Math.round(box.h * 0.18) - 14);
      return 12 + ((hh - qc.p) / (hh - ll)) * pH;
    })();
    var hline = cur.querySelector('u');
    hline.style.display = 'block';
    hline.style.top = Math.round(yc) + 'px';
    hline.style.right = padR + 'px';
    var plab = cur.querySelector('s');
    plab.style.display = 'block';
    plab.style.left = '2px';
    plab.style.right = 'auto';
    plab.style.width = Math.max(28, padL - 12) + 'px';
    plab.style.textAlign = 'center';
    plab.style.top = Math.round(yc) + 'px';
    plab.style.background = qc.p >= preM ? pal.up : pal.down;
    plab.style.color = '#fff';
    plab.textContent = qc.p.toFixed(2);
    var dlab = cur.querySelector('em');
    dlab.textContent = keyLabel(d.date) + ' ' + minLabel(d.points[best].m);
    var half = Math.min((dlab.offsetWidth || 90) / 2, W / 2);
    dlab.style.left = Math.max(half + 2, Math.min(W - half - 2, cx)) + 'px';
  }
  function hideMinCursor() {
    if (dom.cursor) dom.cursor.style.display = 'none';
    st.minHover = -1;
    /* 分时还在加载/没取到时，别把顶部「加载分时…」或错误提示清掉 */
    if (!st.min || !st.min.ok || !st.min.points || !st.min.points.length) return;
    renderMinMeta(st.min.points.length - 1);
  }

  /* 点日 K 的某根 -> 看那天的分时 */
  function openMinuteAt(x, y) {
    var all = st.items;
    if (!all.length || !st.view.len) return;
    var box = chartBox();
    var padL = GEO.padL, padR = GEO.padR;
    var innerW = Math.max(60, box.w - padL - padR);
    if (x < padL || x > padL + innerW) return;
    if (y != null && y < GEO.padT - 6) return;
    var bw = innerW / st.view.len;
    var i = Math.round((x - padL) / bw - 0.5);
    i = Math.max(0, Math.min(st.view.len - 1, i));
    var it = all[st.view.start + i];
    if (!it) return;
    st.mode = 'min';
    saveMode('min');
    syncModeBtns();
    loadMinute(dayKeyOf(it.t));
  }

  function setMode(m) {
    if (m !== 'min' && m !== 'day') return;
    if (st.mode === m) return;
    st.mode = m;
    saveMode(m);
    syncModeBtns();
    st.hover = -1;
    if (m === 'min') loadMinute(st.minDate || st.pinDate || latestDayKey());
    else { st.minReq++; st.min = null; draw(); }
  }

  /* ---------------- 视图 ---------------- */
  function defaultBars() {
    return window.innerWidth < 720 ? 45 : 62;
  }
  function resetView(fitAll) {
    var n = st.items.length || 0;
    var len = fitAll ? n : Math.min(defaultBars(), n);
    st.view = { start: Math.max(0, n - len), len: Math.max(1, len) };
  }
  function syncRangeBtns() {
    var len = st.view.len, hit = null;
    RANGES.forEach(function (r) {
      if (Math.abs(r[2] - len) <= Math.max(3, r[2] * 0.12)) hit = r[0];
    });
    var btns = dom.range.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].getAttribute('data-range') === hit);
    }
  }
  function chartBox() {
    var w = dom.chart.clientWidth || 720;
    var h = dom.chart.clientHeight || 380;
    return { w: w, h: h };
  }

  /* 侧栏收起/展开、异步出现等会改图表容器宽度；SVG 写了固定像素宽，
     不重画就会出现收起后右侧留白、展开后图比容器宽被右侧裁掉。
     LAST_CHART_BOX 记录上一次绘制尺寸，避免 ResizeObserver 和显式调用重复重画。 */
  var LAST_CHART_BOX = { w: 0, h: 0 };
  function relayoutChart() {
    if (!st.opened || !dom.chart) return;
    var box = chartBox();
    if (box.w === LAST_CHART_BOX.w && box.h === LAST_CHART_BOX.h) return;
    if (st.mode === 'min') drawMinute();
    else if (st.items && st.items.length) draw();
  }

  /* ---------------- 绘制 ---------------- */
  var GEO = { padL: 10, padR: 56, padT: 16, padB: 30, gap: 16, volRatio: 0.2, subRatio: 0.17 };
  /* 左右拖动：两侧各预渲染 PAN_BUF 根，拖动只改 .fk-pan-in translate3d；
     用满缓冲或新露出 K 线超出当前纵轴才重排一次。 */
  var PAN_BUF = 40;
  var PAN_YLOOK = 12;   /* 因新 K 线超出纵轴而重排时，前后各多看 12 根，避免强势单边时每进一根就重排 */
  var PAN_META = null;

  /* 日 K 的固定层 SVG 与可平移层 .fk-pan 要一起清，否则切分时/换股会残留平移层 */
  function clearChartGraphics() {
    if (!dom.chart) return;
    var nodes = dom.chart.querySelectorAll('svg, .fk-pan');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n && n.parentNode) n.parentNode.removeChild(n);
    }
    dom.panIn = null;
  }

  /* 副图指标算完的结果留一份，光标移动时直接按索引取值，不再重算整条序列 */
  var IND_CACHE = {};
  /* 均线/量均的整条序列与当前可视区间，野生给光标读数用 */
  var READOUT = { ma: null, vma: null };
  /* draw() 算好的可视区几何（值域/主图高度/barW），光标移动直接复用，不再每帧重算 6 条全量均线 */
  var VIEW_GEOM = null;

  function indTitle(key) {
    var cfg = st.ind[key] || {};
    if (key === 'macd') return 'MACD(' + cfg.p1 + ',' + cfg.p2 + ',' + cfg.p3 + ')';
    return key.toUpperCase() + '(' + cfg.p1 + ',' + cfg.p2 + ',' + cfg.p3 + ')';
  }

  function indDateStr(i) {
    var it = st.items[i];
    if (!it) return '';
    var d = new Date(it.t);
    if (!isFinite(d.getTime())) return '';
    if (st.mode === 'min') {
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function indLineInner(key, i) {
    var f = function (v, d) { return v == null || !isFinite(v) ? '—' : v.toFixed(d); };
    var pal = palette();
    var C = IND_CACHE[key];
    var out = indTitle(key) +
      '<tspan fill="' + pal.dim + '" dx="8" opacity=".85">' + indDateStr(i) + '</tspan>';
    if (!C) return out;
    if (key === 'macd') {
      var hv = C.hist[i];
      out += '<tspan fill="#4fc3f7" dx="9">DIF ' + f(C.dif[i], 2) + '</tspan>' +
        '<tspan fill="#ffd54f" dx="6">DEA ' + f(C.dea[i], 2) + '</tspan>' +
        '<tspan fill="' + ((hv || 0) >= 0 ? pal.up : pal.down) + '" dx="6">MACD ' + f(hv, 2) + '</tspan>';
    } else if (key === 'kdj') {
      out += '<tspan fill="#4a90e2" dx="9">K ' + f(C.k[i], 1) + '</tspan>' +
        '<tspan fill="#ffd54f" dx="6">D ' + f(C.d[i], 1) + '</tspan>' +
        '<tspan fill="#ba68c8" dx="6">J ' + f(C.j[i], 1) + '</tspan>';
    } else if (key === 'rsi') {
      out += '<tspan fill="#4fc3f7" dx="9">RSI1 ' + f(C.r1[i], 2) + '</tspan>' +
        '<tspan fill="#ffd54f" dx="6">RSI2 ' + f(C.r2[i], 2) + '</tspan>' +
        '<tspan fill="#ba68c8" dx="6">RSI3 ' + f(C.r3[i], 2) + '</tspan>';
    }
    return out;
  }

  /* 光标读数：均线值与副图指标值跟着指针走；指针离开就回到最后一根 */
  function updateHoverReadouts(idx) {
    var all = st.items;
    if (!all.length) return;
    var i = Math.max(0, Math.min(all.length - 1, idx == null ? all.length - 1 : idx));
    if (dom.card) {
      var fmtPx = function (v) { return v.toFixed(2); };
      var fmtVol = function (v) {
        if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
        if (v >= 1e4) return (v / 1e4).toFixed(0) + '万';
        return String(Math.round(v));
      };
      var setv = function (attr, arr, fmt) {
        var els = dom.card.querySelectorAll('[' + attr + ']');
        for (var n = 0; n < els.length; n++) {
          var el = els[n];
          var key = +(el.getAttribute(attr) || 0);
          var b = el.querySelector('.fk-lv');
          if (!b || !arr || !arr[key]) continue;
          var v = arr[key][i];
          b.textContent = (v == null || !isFinite(v)) ? '' : ' ' + fmt(v);
        }
      };
      setv('data-ma', READOUT.ma, fmtPx);
      setv('data-vma', READOUT.vma, fmtVol);
    }
    if (st.mode !== 'min' && dom.chart) {
      activeSubInds().forEach(function (k) {
        var el = dom.chart.querySelector('[data-indlbl="' + k + '"]');
        if (el) el.innerHTML = indLineInner(k, i);
      });
    }
  }

/* 副图指标：固定层（边框/水平参考线/读数/纵轴刻度）和可平移层（柱与线）分开返回，
     平移时只移动可平移层，不再整张 SVG 重建。 */
  function buildIndLayers(key, c) {
    var cfg = st.ind[key];
    var fullLines = [], histFull = null;
    if (key === 'macd') {
      var m = calcMACD(c.closesAll, cfg.p1, cfg.p2, cfg.p3);
      histFull = m.hist;
      fullLines = [
        { data: m.dif, color: '#4fc3f7', w: 1.2 },
        { data: m.dea, color: '#ffd54f', w: 1.2 }
      ];
      IND_CACHE[key] = m;
    } else if (key === 'kdj') {
      var kd = calcKDJ(st.items, cfg.p1, cfg.p2, cfg.p3);
      fullLines = [
        { data: kd.k, color: '#4a90e2', w: 1.2 },
        { data: kd.d, color: '#ffd54f', w: 1.2 },
        { data: kd.j, color: '#ba68c8', w: 1.2 }
      ];
      IND_CACHE[key] = kd;
    } else if (key === 'rsi') {
      var r1 = calcRSI(c.closesAll, cfg.p1), r2 = calcRSI(c.closesAll, cfg.p2), r3 = calcRSI(c.closesAll, cfg.p3);
      fullLines = [
        { data: r1, color: '#4fc3f7', w: 1.2 },
        { data: r2, color: '#ffd54f', w: 1.2 },
        { data: r3, color: '#ba68c8', w: 1.2 }
      ];
      IND_CACHE[key] = { r1: r1, r2: r2, r3: r3 };
    }

    var hi = -Infinity, lo = Infinity, i;
    fullLines.forEach(function (L) {
      for (i = c.start; i < c.start + c.len; i++) {
        var v = L.data[i];
        if (v != null) { if (v > hi) hi = v; if (v < lo) lo = v; }
      }
    });
    if (histFull) {
      for (i = c.start; i < c.start + c.len; i++) {
        var hv = histFull[i];
        if (hv != null) { if (hv > hi) hi = hv; if (hv < lo) lo = hv; }
      }
    }
    var intAxis = (key === 'kdj' || key === 'rsi');
    if (intAxis) {
      hi = Math.min(Math.max(hi, 100), 120);
      lo = Math.max(Math.min(lo, 0), -20);
    }
    if (!isFinite(hi) || !isFinite(lo)) { hi = 1; lo = -1; }
    if (hi === lo) { hi += 1; lo -= 1; }
    if (!intAxis) { var padv = (hi - lo) * 0.1; hi += padv; lo -= padv; }

    var top = c.top, h = c.h, pal = c.pal, clipW = c.panW;
    var y = function (v) { return top + ((hi - v) / (hi - lo)) * h; };
    var base = '';
    base += '<rect x="' + c.padL + '" y="' + top + '" width="' + (c.innerW - c.padL) + '" height="' + h +
      '" fill="none" stroke="' + c.strong + '" rx="2" stroke-width="1"/>';
    if (key === 'macd' && lo < 0 && hi > 0) {
      base += '<line x1="' + c.padL + '" x2="' + c.innerW + '" y1="' + y(0).toFixed(1) + '" y2="' + y(0).toFixed(1) +
        '" stroke="' + c.grid + '" stroke-dasharray="3 3"/>';
    }
    if (key === 'rsi') {
      [30, 70].forEach(function (lv) {
        base += '<line x1="' + c.padL + '" x2="' + c.innerW + '" y1="' + y(lv).toFixed(1) + '" y2="' + y(lv).toFixed(1) +
          '" stroke="' + c.grid + '" stroke-dasharray="2 3"/>';
      });
    }
    var vi = (st.hover >= 0 && st.hover < st.items.length) ? st.hover : st.items.length - 1;
    base += '<text x="' + (c.padL + 5) + '" y="' + (top + 11) + '" fill="' + pal.dim +
      '" font-size="10" font-family="inherit" data-indlbl="' + key + '">' + indLineInner(key, vi) + '</text>';
    var fmtV = function (v) { return intAxis ? v.toFixed(0) : v.toFixed(2); };
    base += '<text x="' + (c.innerW + 7) + '" y="' + (top + 9) + '" fill="' + pal.dim +
      '" font-size="9" font-family="inherit">' + fmtV(hi) + '</text>';
    base += '<text x="' + (c.innerW + 7) + '" y="' + (top + h - 1) + '" fill="' + pal.dim +
      '" font-size="9" font-family="inherit">' + fmtV(lo) + '</text>';

    var pan = '<g clip-path="url(#fkPClipSub-' + key + ')">';
    if (histFull) {
      var bw = Math.max(1, c.barW * 0.56);
      for (var j = 0; j < c.renderLen; j++) {
        var hv2 = histFull[c.renderStart + j];
        if (hv2 == null) continue;
        var yy = y(hv2), y0 = y(0), cx = j * c.barW + c.barW / 2;
        pan += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + Math.min(yy, y0).toFixed(1) +
          '" width="' + bw.toFixed(1) + '" height="' + Math.max(0.8, Math.abs(yy - y0)).toFixed(1) +
          '" fill="' + hexA(hv2 >= 0 ? pal.up : pal.down, 0.62) + '"/>';
      }
    }
    fullLines.forEach(function (L) {
      var d = '', on = false;
      for (var k = 0; k < c.renderLen; k++) {
        var vv = L.data[c.renderStart + k];
        if (vv == null) { on = false; continue; }
        d += (on ? 'L' : 'M') + (k * c.barW + c.barW / 2).toFixed(1) + ' ' + y(vv).toFixed(1);
        on = true;
      }
      if (d) pan += '<path d="' + d + '" fill="none" stroke="' + L.color + '" stroke-width="' + L.w +
        '" stroke-linecap="round" stroke-linejoin="round"/>';
    });
    pan += '</g>';
    var clip = '<clipPath id="fkPClipSub-' + key + '"><rect x="0" y="' + top + '" width="' + clipW.toFixed(2) + '" height="' + h + '"/></clipPath>';
    return { base: base, pan: pan, clip: clip };
  }

  function draw(opt) {
    if (st.mode === 'min') { drawMinute(); return; }
    var all = st.items, box = chartBox();
    if (!all.length) {
      clearChartGraphics();
      PAN_META = null;
      if (!dom.chart.querySelector('.fk-empty')) {
        dom.chart.insertAdjacentHTML('beforeend', '<div class="fk-empty">K 线数据未加载</div>');
      }
      dom.meta.innerHTML = '';
      dom.stat.innerHTML = '';
      dom.legend.innerHTML = '';
      if (dom.maOv) dom.maOv.innerHTML = '';
      if (dom.vmaOv) dom.vmaOv.innerHTML = '';
      return;
    }
    var n = all.length;
    if (!st.view.len) resetView(false);
    var len = Math.min(Math.max(st.view.len, 15), n);
    var start = Math.min(Math.max(st.view.start, 0), n - len);
    st.view = { start: start, len: len };

    var W = box.w, H = box.h;
    LAST_CHART_BOX = { w: W, h: H };
    var padL = GEO.padL, padR = GEO.padR, padT = GEO.padT, padB = GEO.padB;
    var innerW = W - padL - padR;
    var barW = innerW / len;
    var volH = Math.round(H * GEO.volRatio);
    var gapY = GEO.gap;
    var subs = activeSubInds();
    var subH = subs.length ? Math.max(64, Math.round(H * GEO.subRatio)) : 0;
    var subGapTot = subs.length ? (subs.length * gapY) : 0;
    var priceH = H - padT - padB - volH - gapY - (subs.length ? subH * subs.length + subGapTot : 0);
    if (priceH < 110) {
      var over = 110 - priceH;
      subH = Math.max(56, subH - Math.ceil(over / Math.max(1, subs.length)));
      priceH = H - padT - padB - volH - gapY - (subs.length ? subH * subs.length + subGapTot : 0);
    }
    var pal = palette();

    /* 预渲染窗口：当前视窗左右各多画 PAN_BUF 根。拖动只移动 .fk-pan-in 的
       translate3d，不重建 SVG；超出缓冲或新露出 K 线超出当前纵轴时才重排一次。 */
    var leftExtra = Math.min(PAN_BUF, start);
    var rightExtra = Math.min(PAN_BUF, n - (start + len));
    var renderStart = start - leftExtra;
    var renderLen = len + leftExtra + rightExtra;

    var items = all.slice(start, start + len);
    var renderItems = all.slice(renderStart, renderStart + renderLen);
    var closesAll = all.map(function (x) { return x.c; });
    var volsAll = all.map(function (x) { return x.v || 0; });

    var maSeries = [];
    var maFull = {};
    st.ma.forEach(function (p, i) {
      if (p > 0) {
        var arrM = movAvg(closesAll, p);
        maFull[p] = arrM;
        maSeries.push({ n: p, color: MA_COLORS[i % MA_COLORS.length], data: arrM.slice(renderStart, renderStart + renderLen) });
      }
    });
    var vSeries = [];
    var vmaFull = {};
    st.vma.forEach(function (p, i) {
      if (p > 0) {
        var arrV = movAvg(volsAll, p);
        vmaFull[p] = arrV;
        vSeries.push({ n: p, color: VMA_COLORS[i % VMA_COLORS.length], data: arrV.slice(renderStart, renderStart + renderLen) });
      }
    });
    READOUT.ma = maFull;
    READOUT.vma = vmaFull;

    /* 纵轴按当前可见窗口适配；拖动中刚露出的边缘根若超出范围，会触发重排并把 fitRange 扩到整根，避免裁切 */
    var fitS = start, fitE = start + len;
    if (opt && opt.fitRange) {
      fitS = Math.max(0, Math.min(n - 1, opt.fitRange[0]));
      fitE = Math.max(fitS + 1, Math.min(n, opt.fitRange[1]));
    }
    var hi = -Infinity, lo = Infinity, fi;
    for (fi = fitS; fi < fitE; fi++) {
      var fx = all[fi];
      if (fx.h > hi) hi = fx.h;
      if (fx.l < lo) lo = fx.l;
    }
    maSeries.forEach(function (ms) {
      var full = maFull[ms.n];
      for (var q = fitS; q < fitE; q++) {
        var v = full[q];
        if (v != null) { if (v > hi) hi = v; if (v < lo) lo = v; }
      }
    });
    var bollFull = null;
    if (st.ind.boll.on) {
      bollFull = calcBOLL(closesAll, st.ind.boll.p1, st.ind.boll.p2);
      [bollFull.upper, bollFull.lower].forEach(function (arr) {
        for (var q = fitS; q < fitE; q++) {
          var v = arr[q];
          if (v != null) { if (v > hi) hi = v; if (v < lo) lo = v; }
        }
      });
    }
    if (!isFinite(hi) || !isFinite(lo) || hi <= lo) { hi = (hi || 1) * 1.05; lo = (lo || 1) * 0.95; }
    var padV = (hi - lo) * 0.06;
    hi += padV; lo -= padV;

    var volTop = padT + priceH + gapY;
    var maxV = 0;
    renderItems.forEach(function (x) { if ((x.v || 0) > maxV) maxV = x.v || 0; });
    if (!maxV) maxV = 1;

    var yP = function (v) { return padT + ((hi - v) / (hi - lo)) * priceH; };
    var yV = function (v) { return volTop + volH - (v / maxV) * volH; };
    var xAt = function (i) { return padL + i * barW + barW / 2; };

    VIEW_GEOM = {
      start: start, len: len, total: n, W: W, H: H,
      padL: padL, padR: padR, padT: padT, padB: padB,
      barW: barW, priceH: priceH, volH: volH, hi: hi, lo: lo,
      maKey: st.ma.join(',')
    };
    PAN_META = {
      start: start, len: len, left: leftExtra, right: rightExtra,
      barW: barW, hi: hi, lo: lo, fitS: fitS, fitE: fitE,
      renderStart: renderStart, renderEnd: renderStart + renderLen, W: W, H: H
    };

    var axisX = W - padR;
    var grid = pal.light ? 'rgba(0,0,0,.055)' : 'rgba(255,255,255,.05)';
    var strong = pal.light ? 'rgba(0,0,0,.10)' : 'rgba(255,255,255,.09)';

    /* ---------- 固定层：价格网格、右侧刻度、最新价虚线、副图边框；不随拖动移动 ---------- */
    var base = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">';
    var lastC = items[len - 1].c, lastY = yP(lastC);
    var chgCls = lastC >= items[len - 1].o ? pal.up : pal.down;
    for (var k = 0; k <= 4; k++) {
      var gv = lo + ((hi - lo) * k) / 4;
      var gy = yP(gv);
      base += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) +
        '" stroke="' + (k === 0 || k === 4 ? strong : grid) + '" stroke-width="1"/>';
      if (Math.abs(gy - lastY) > 9) {
        base += '<text x="' + (axisX + 7) + '" y="' + (gy + 3.5).toFixed(1) + '" fill="' + pal.dim +
          '" font-size="10" font-family="inherit">' + gv.toFixed(2) + '</text>';
      }
    }
    base += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + (volTop - gapY / 2).toFixed(1) +
      '" y2="' + (volTop - gapY / 2).toFixed(1) + '" stroke="' + strong + '" stroke-width="1"/>';
    base += '<text x="' + (axisX + 7) + '" y="' + (volTop + 8).toFixed(1) + '" fill="' + pal.dim +
      '" font-size="9" font-family="inherit">' + fmtVol(maxV) + '</text>';
    base += '<line x1="' + padL + '" x2="' + axisX + '" y1="' + lastY.toFixed(1) + '" y2="' + lastY.toFixed(1) +
      '" stroke="' + hexA(chgCls, 0.45) + '" stroke-width="1" stroke-dasharray="4 3"/>';
    base += '<rect x="' + axisX + '" y="' + (lastY - 8).toFixed(1) + '" width="' + (W - axisX) + '" height="16" rx="3" fill="' +
      chgCls + '"/>';
    base += '<text x="' + (axisX + (W - axisX) / 2) + '" y="' + (lastY + 3.5).toFixed(1) +
      '" text-anchor="middle" fill="#fff" font-size="10" font-weight="700" font-family="inherit">' +
      lastC.toFixed(2) + '</text>';

    /* ---------- 可平移层：蜡烛、均线、量、时间轴、副图曲线 ----------
       裁剪只按纵向分面板，横向交给固定容器 .fk-pan 的 overflow:hidden；
       平移层 SVG 带左右缓冲，若再按本地 0..innerW 裁会把右侧缓冲一起裁掉。 */
    var panW = renderLen * barW;
    var panDefs = '<clipPath id="fkPClipAll"><rect x="0" y="0" width="' + panW.toFixed(2) + '" height="' + H + '"/></clipPath>' +
      '<clipPath id="fkPClipMain"><rect x="0" y="0" width="' + panW.toFixed(2) + '" height="' + (padT + priceH).toFixed(2) + '"/></clipPath>' +
      '<clipPath id="fkPClipVol"><rect x="0" y="' + volTop.toFixed(2) + '" width="' + panW.toFixed(2) + '" height="' + volH.toFixed(2) + '"/></clipPath>';
    var pan = '';
    var xPanAt = function (j) { return j * barW + barW / 2; };

    if (st.pinned >= renderStart && st.pinned < renderStart + renderLen) {
      var pinJ = st.pinned - renderStart;
      var pinX = xPanAt(pinJ), pinIt = all[st.pinned];
      pan += '<g clip-path="url(#fkPClipAll)">';
      pan += '<rect x="' + (pinX - barW / 2).toFixed(1) + '" y="' + padT + '" width="' + Math.max(1, barW).toFixed(1) +
        '" height="' + (H - padT - padB) + '" fill="' + pal.accent + '" fill-opacity="0.10" pointer-events="none"/>';
      var pinTopY = yP(pinIt.h), pinBotY = yP(pinIt.l);
      var pinLine = function (ya, yb) {
        if (yb - ya < 2) return '';
        return '<line x1="' + pinX.toFixed(1) + '" x2="' + pinX.toFixed(1) + '" y1="' + ya.toFixed(1) + '" y2="' + yb.toFixed(1) +
          '" stroke="' + pal.accent + '" stroke-width="1" stroke-dasharray="3 3" opacity="0.78" pointer-events="none"/>';
      };
      pan += pinLine(padT, pinTopY - 3) + pinLine(pinBotY + 3, H - padB) + '</g>';
    }

    var panPathOf = function (arr, yFn, color, width, dash) {
      var d = '', pen = false;
      for (var j = 0; j < arr.length; j++) {
        var v = arr[j];
        if (v == null) { pen = false; continue; }
        d += (pen ? 'L' : 'M') + xPanAt(j).toFixed(1) + ' ' + yFn(v).toFixed(1) + ' ';
        pen = true;
      }
      if (!d) return '';
      return '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + width + '"' +
        (dash ? ' stroke-dasharray="3 2"' : '') + ' opacity=".9"/>';
    };

    pan += '<g clip-path="url(#fkPClipMain)">';
    maSeries.forEach(function (ms) { pan += panPathOf(ms.data, yP, ms.color, 1.15); });
    if (bollFull) {
      pan += panPathOf(bollFull.upper.slice(renderStart, renderStart + renderLen), yP, '#4db6ac', 1, true);
      pan += panPathOf(bollFull.lower.slice(renderStart, renderStart + renderLen), yP, '#4db6ac', 1, true);
      pan += panPathOf(bollFull.mid.slice(renderStart, renderStart + renderLen), yP, '#4db6ac', 1.1);
    }
    var bw = Math.max(1, Math.min(barW * 0.66, 13));
    var volPan = '<g clip-path="url(#fkPClipVol)">';
    for (var j = 0; j < renderLen; j++) {
      var gi = renderStart + j;
      var it = renderItems[j];
      var lc = limitColor(all, gi, st.code, st.name);
      var color = lc || (it.c >= it.o ? pal.up : pal.down);
      var cx = xPanAt(j);
      var isPinCandle = gi === st.pinned;
      pan += '<line x1="' + cx.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y1="' + yP(it.h).toFixed(1) +
        '" y2="' + yP(it.l).toFixed(1) + '" stroke="' + color + '" stroke-width="' + (isPinCandle ? 2 : 1) + '"' +
        (isPinCandle ? ' stroke-linecap="round"' : '') + '/>';
      var y1 = yP(Math.max(it.o, it.c)), y2 = yP(Math.min(it.o, it.c));
      pan += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + y1.toFixed(1) + '" width="' + bw.toFixed(1) +
        '" height="' + Math.max(isPinCandle ? 2.2 : 1.6, y2 - y1).toFixed(1) + '" fill="' + color + '" rx="' + (bw > 4 ? 1 : 0) + '"/>';
      var vy = yV(it.v || 0);
      volPan += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + vy.toFixed(1) + '" width="' + bw.toFixed(1) +
        '" height="' + Math.max(0.8, (volTop + volH - vy)).toFixed(1) + '" fill="' + hexA(color, 0.55) + '"/>';
    }
    pan += '</g>';
    vSeries.forEach(function (vs) { volPan += panPathOf(vs.data, yV, vs.color, 1, true); });
    volPan += '</g>';
    pan += volPan;

    /* 时间刻度：按可见根数决定间距，缓冲根的刻度一起预画，拖出来就有日期；
       按全局根序号对齐，重排缓冲时同一日期的刻度不会左右跳 */
    var maxTicks = Math.max(2, Math.floor(innerW / 88));
    var tickStep = Math.max(1, Math.ceil(len / maxTicks));
    var tickGi = Math.ceil(renderStart / tickStep) * tickStep;
    /* 月份去重也按全局前一个刻度比：只和缓冲起点前一根比的话，重排后同一个月的代表刻度会换位置 */
    var prevKey = '';
    if (tickGi - tickStep >= 0) {
      var pt = new Date(all[tickGi - tickStep].t);
      prevKey = pt.getFullYear() + '-' + pt.getMonth();
    }
    for (; tickGi < renderStart + renderLen; tickGi += tickStep) {
      var tt = new Date(all[tickGi].t);
      var tkey = tt.getFullYear() + '-' + tt.getMonth();
      if (tkey === prevKey) continue;
      prevKey = tkey;
      var tlab = (String(tt.getFullYear()).slice(2)) + '-' + pad2(tt.getMonth() + 1);
      var tx = xPanAt(tickGi - renderStart);
      /* 固定居中，不按屏幕位置切 start/end：拖动时日期的屏幕坐标才连续，贴边由平移层裁剪即可 */
      pan += '<text x="' + tx.toFixed(1) + '" y="' + (H - 9) + '" text-anchor="middle" fill="' + pal.dim +
        '" font-size="10" font-family="inherit">' + tlab + '</text>';
    }

    /* 副图：边框/刻度/读数留在固定层，柱和线放平移层 */
    if (subs.length) {
      var subTop = volTop + volH + gapY;
      subs.forEach(function (key) {
        var top = subTop;
        subTop += subH + gapY;
        var sl = buildIndLayers(key, {
          top: top, h: subH, innerW: innerW, padL: padL, barW: barW,
          start: start, len: len, renderStart: renderStart, renderLen: renderLen,
          panW: panW, closesAll: closesAll, strong: strong, grid: grid, pal: pal
        });
        base += sl.base;
        pan += sl.pan;
        panDefs += sl.clip;
      });
    }
    base += '</svg>';

    var panTx = (-leftExtra * barW).toFixed(2);
    var html = base +
      '<div class="fk-pan" style="left:' + padL + 'px;width:' + innerW.toFixed(2) + 'px;height:' + H + 'px">' +
      '<div class="fk-pan-in" style="transform:translate3d(' + panTx + 'px,0,0)">' +
      '<svg width="' + panW.toFixed(2) + '" height="' + H + '" viewBox="0 0 ' + panW.toFixed(2) + ' ' + H + '">' +
      '<defs>' + panDefs + '</defs>' + pan + '</svg></div></div>';

    var emptyEl = dom.chart.querySelector('.fk-empty');
    if (emptyEl) emptyEl.parentNode.removeChild(emptyEl);
    clearChartGraphics();
    dom.chart.insertAdjacentHTML('afterbegin', html);
    dom.panIn = dom.chart.querySelector('.fk-pan-in');

    /* 图例：均线值贴主图左上角，量均贴成交量副图左上角 */
    var lgMa = '';
    maSeries.forEach(function (ms) { lgMa += '<span data-ma="' + ms.n + '"><i style="background:' + ms.color + '"></i>MA' + ms.n + '<b class="fk-lv"></b></span>'; });
    if (st.ind.boll.on) lgMa += '<span><i style="background:#4db6ac"></i>BOLL' + st.ind.boll.p1 + '</span>';
    if (dom.maOv) dom.maOv.innerHTML = lgMa;
    var lgV = '';
    vSeries.forEach(function (vs) { lgV += '<span data-vma="' + vs.n + '"><i style="background:' + vs.color + ';opacity:.7"></i>量MA' + vs.n + '<b class="fk-lv"></b></span>'; });
    if (dom.vmaOv) {
      dom.vmaOv.innerHTML = lgV;
      dom.vmaOv.style.top = (volTop + 3) + 'px';
    }
    if (dom.legend) dom.legend.innerHTML = '';

    var defIdx = (st.pinned >= start && st.pinned < start + len) ? st.pinned : start + len - 1;
    var showIdx = (st.hover >= start && st.hover < start + len) ? st.hover : defIdx;
    renderMeta(showIdx);
    updateHoverReadouts(showIdx);

    var bb = chartBox();
    if (!st._fit && (Math.abs(bb.h - H) > 2 || Math.abs(bb.w - W) > 2)) {
      st._fit = 1;
      draw();
      st._fit = 0;
    }
  }

  /* 顶部信息条：默认显示最后一根，悬停切换为对应那根 */
  function renderMeta(idx) {
    var all = st.items;
    if (!all.length) { dom.meta.innerHTML = ''; return; }
    var i = Math.max(0, Math.min(all.length - 1, idx));
    var it = all[i];
    var prev = i > 0 ? all[i - 1] : it;
    var chg = prev.c ? ((it.c - prev.c) / prev.c) * 100 : 0;
    var cls = chg > 0 ? 'up' : chg < 0 ? 'down' : '';
    var amp = prev.c ? ((it.h - it.l) / prev.c) * 100 : 0;
    var lp = limitPct(st.code, st.name);
    var upP = lp && prev.c ? Math.round(prev.c * (1 + lp) * 100) / 100 : 0;
    var dnP = lp && prev.c ? Math.round(prev.c * (1 - lp) * 100) / 100 : 0;
    var distUp = upP && it.c ? ((upP - it.c) / it.c) * 100 : 0;
    var distDn = dnP && it.c ? ((it.c - dnP) / it.c) * 100 : 0;
    var limitTxt = '';
    if (lp) {
      /* 除了「离涨停价不到 0.02%」，还得要求价格没越过涨停价。
         否则昨收一旦偏小，4.53 站在 4.49 上方也会被判成涨停（603778 就这么反的） */
      if (distUp <= 0.02 && it.c <= upP + 0.005) limitTxt = '<span class="fk-key up">涨停</span>';
      else if (distDn <= 0.02 && it.c >= dnP - 0.005) limitTxt = '<span class="fk-key down">跌停</span>';
      else limitTxt = '<span>距涨停 <span class="fk-key up">' + distUp.toFixed(2) + '%</span>' +
        '<span class="fk-sub"> / 距跌停 </span><span class="fk-key down">' + distDn.toFixed(2) + '%</span></span>';
    }
    dom.meta.innerHTML =
      '<span class="fk-quote"><b class="' + cls + '">' + it.c.toFixed(2) + '</b>' +
        '<em class="' + cls + '">' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</em></span>' +
      (limitTxt ? '<span class="fk-sep"></span>' + limitTxt : '') +
      '<span class="fk-sep"></span>' +
      '<span>开 ' + it.o.toFixed(2) + '</span>' +
      '<span>高 ' + it.h.toFixed(2) + '</span>' +
      '<span>低 ' + it.l.toFixed(2) + '</span>' +
      '<span>收 ' + it.c.toFixed(2) + '</span>' +
      '<span class="fk-sep"></span>' +
      '<span>振幅 ' + amp.toFixed(2) + '%</span>' +
      '<span>量 ' + fmtVol(it.v) + '</span>' +
      '<span class="fk-sep"></span>' +
      '<span>' + dateWithWeek(it.t) + '</span>' +
      '<span class="fk-sub" title="当前视图根数 / 总根数">' + st.view.len + '/' + all.length + '根</span>';

    renderStat(i);
  }

  /* 价格下方的涨跌停状态行：涨停 / 炸板 / 跌停 / 翘板 + 首封时间 / 炸板次数 */
  var LIMIT_KIND = {
    up: { t: '涨停', c: LIMIT_COLOR.up },
    open: { t: '炸板', c: LIMIT_COLOR.open },
    down: { t: '跌停', c: LIMIT_COLOR.down },
    rebound: { t: '翘板', c: LIMIT_COLOR.rebound }
  };
  var limitCache = { at: 0, code: '', map: null, tradeDate: '', byDay: {}, dayIds: {} };
  var dayLimitCache = {};     /* 历史某日：dayKey -> {tradeDate, map} */
  var dayLimitLoading = {};   /* dayKey -> true，避免同一日重复请求 */
  var dayTried = {};          /* 已尝试过的历史日，防止渲染时反复请求 */
  var limitReady = false;     /* 本地快照索引是否已就绪 */
  var emMerged = {};          /* 已用东财补齐过次数的日期 */

  function dayKeyOf(ts) {
    var d = new Date(ts);
    return String(d.getFullYear()) + pad2(d.getMonth() + 1) + pad2(d.getDate());
  }

  function mapOfSnapshot(snap) {
    var map = {};
    (snap.limitUp || []).forEach(function (x) { map[String(x.code)] = { kind: 'up', d: x }; });
    (snap.broken || []).forEach(function (x) { if (!map[String(x.code)]) map[String(x.code)] = { kind: 'broken', d: x }; });
    (snap.down || []).forEach(function (x) { if (!map[String(x.code)]) map[String(x.code)] = { kind: 'down', d: x }; });
    return map;
  }

  /* 读最近一档涨停/炸板/跌停快照，按代码建索引（拿不到就只用 K 线自算状态）
     同时把 series 里每天最后一个快照 id 记下来，供历史 K 线按日补状态 */
  function loadLimitMap() {
    if (limitCache.map && Date.now() - limitCache.at < 10 * 60 * 1000) return Promise.resolve(limitCache);
    return fetch('/api/limit', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var snap = j && j.latest;
        if (!snap) return limitCache;
        var dayIds = {};
        ((j && j.series) || []).forEach(function (p) {
          var k = String(p.id || '').replace(/-/g, '').slice(0, 8);
          if (k) dayIds[k] = p.id;   /* series 按时间升序，留下的就是当天最后一档 */
        });
        var prevTrade = limitCache.tradeDate;
        limitCache = {
          at: Date.now(), map: mapOfSnapshot(snap),
          tradeDate: String(snap.tradeDate || ''), dayIds: dayIds
        };
        limitReady = true;
        /* 本地索引一到手，之前靠东财粗数据兜底的日期重新用本地快照校准（本地有首封/炸板/板型更全） */
        if (prevTrade !== limitCache.tradeDate) {
          Object.keys(dayLimitCache).forEach(function (k) { if (dayLimitCache[k].src === 'em') delete dayLimitCache[k]; });
          Object.keys(dayTried).forEach(function (k) { delete dayTried[k]; });
        }
        return limitCache;
      })
      .catch(function () { return limitCache; });
  }

  /* 历史某日的涨停状态：优先本地快照；没有快照就用东方财富当日涨停/跌停池
     （含首封时间、炸板次数、连板数，覆盖到一年以前），再不行只按 K 线涨跌幅判定 */
  function fmtSeal(v) {
    var s = String(v == null ? '' : v).replace(/\D/g, '');
    if (!s) return '';
    while (s.length < 6) s = '0' + s;
    return s.slice(0, 2) + ':' + s.slice(2, 4);
  }

  function fetchEmPool(dayKey) {
    var base = 'https://push2ex.eastmoney.com/';
    /* 注意：这两个接口的 sort 参数是必填的，缺了会返回 rc=102 / data=null */
    var q = '?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500&date=' + dayKey;
    var get = function (p, sort) {
      return fetch(base + p + q + sort, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; });
    };
    return Promise.all([
      get('getTopicZTPool', '&sort=fbt%3Aasc'),
      get('getTopicDTPool', '&sort=fund%3Aasc')
    ]).then(function (rs) {
      var up = (rs[0] && rs[0].data && rs[0].data.pool) || [];
      var dn = (rs[1] && rs[1].data && rs[1].data.pool) || [];
      if (!up.length && !dn.length) return null;
      var map = {};
      up.forEach(function (x) {
        map[String(x.c)] = {
          kind: 'up',
          d: {
            firstSealAt: fmtSeal(x.fbt), lastSealAt: fmtSeal(x.lbt),
            breakCount: Number(x.zbc) || 0, streak: Number(x.lbc) || 1
          }
        };
      });
      dn.forEach(function (x) {
        var k = String(x.c);
        if (map[k]) return;
        /* 跌停池没有 breakCount，但有 oc = 当日打开跌停板的次数（翘板/撬板次数）；
           oc 缺失时留 null（不显示），别把"没数据"写成"0 次" */
        map[k] = {
          kind: 'down',
          d: { lastSealAt: fmtSeal(x.lbt), openCount: x.oc == null ? null : Number(x.oc) }
        };
      });
      return { tradeDate: dayKey, map: map, src: 'em' };
    });
  }

  /* 本地快照没有「翘板次数」（跌停打开次数），用东财跌停池的 oc 补一补；
     顺带把本地缺的首封/末封也补齐。每天只补一次。 */
  function mergeEmInto(dayKey) {
    if (emMerged[dayKey]) return Promise.resolve(false);
    emMerged[dayKey] = 1;
    return fetchEmPool(dayKey).then(function (rec) {
      var cur = dayLimitCache[dayKey] || (limitCache.tradeDate === dayKey ? limitCache : null);
      if (!rec || !cur) return false;
      Object.keys(rec.map).forEach(function (code) {
        var hit = cur.map[code];
        if (!hit) return;
        var d = hit.d || (hit.d = {});
        var e = rec.map[code].d || {};
        if (d.openCount == null && e.openCount != null) d.openCount = e.openCount;
        if (d.breakCount == null && e.breakCount != null) d.breakCount = e.breakCount;
        if (!d.firstSealAt && e.firstSealAt) d.firstSealAt = e.firstSealAt;
        if (!d.lastSealAt && e.lastSealAt) d.lastSealAt = e.lastSealAt;
      });
      return true;
    }).catch(function () { return false; });
  }

  /* 取某一天的涨停/跌停明细：本地快照 + 东财当日池 双源合并。
     本地快照可能当天没抓到（空档）或只收录部分个股，单靠它会漏；东财池能补漏，
     本地有更细的字段（首封/末封/板型/连板）时以本地为准。 */
  function loadDayMap(dayKey) {
    if (dayLimitCache[dayKey]) return Promise.resolve(dayLimitCache[dayKey]);
    if (dayLimitLoading[dayKey]) return Promise.resolve(null);
    dayLimitLoading[dayKey] = true;
    var id = limitCache.dayIds && limitCache.dayIds[dayKey];
    var localP = id
      ? fetch('/api/limit/snapshot?id=' + encodeURIComponent(id), { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            var snap = j && j.snapshot;
            if (!snap) return null;
            var m = mapOfSnapshot(snap);
            return Object.keys(m).length ? { tradeDate: String(snap.tradeDate || dayKey), map: m, src: 'local' } : null;
          })
          .catch(function () { return null; })
      : Promise.resolve(null);
    return Promise.all([localP, fetchEmPool(dayKey)]).then(function (rs) {
      var loc = rs[0], em = rs[1], map = {}, srcs = [];
      if (em && em.map) {
        Object.keys(em.map).forEach(function (k) {
          map[k] = { kind: em.map[k].kind, d: Object.assign({}, em.map[k].d) };
        });
        srcs.push('em');
      }
      if (loc && loc.map) {
        Object.keys(loc.map).forEach(function (k) {
          var l = loc.map[k];
          if (!map[k]) { map[k] = { kind: l.kind, d: Object.assign({}, l.d) }; return; }
          map[k].d = Object.assign({}, map[k].d, l.d);      /* 本地字段覆盖，缺的字段（如翘板次数）保留东财的 */
          if (l.kind === 'up' || l.kind === 'broken') map[k].kind = l.kind;
        });
        srcs.push('local');
      }
      var rec = Object.keys(map).length ? { tradeDate: dayKey, map: map, src: srcs.join('+'), emDone: !!(em && em.map) } : null;
      delete dayLimitLoading[dayKey];
      if (rec) {
        dayLimitCache[dayKey] = rec;
        if (rec.emDone) emMerged[dayKey] = 1;   /* 东财那份已经合进来了，别再单独补次数 */
      }
      return rec;
    }).catch(function () { delete dayLimitLoading[dayKey]; return null; });
  }

  function renderStat(i) {
    if (!dom.stat) return;
    /* 分时模式的状态行归 drawMinute 管（要显示日期/周期/昨收）。
       这里如果不挡，初始化时的 renderStat 会把分时信息条覆盖成
       「跌停 末封 13:21 翘板 3 次」这种日 K 的涨跌停剧本。 */
    if (st.mode === 'min') return;
    var all = st.items;
    var it = all[i];
    if (!it) { dom.stat.innerHTML = '<span class="fk-none">暂无当日数据</span>'; return; }
    var raw = String(st.code || '').split('.')[0];
    var lc = limitColor(all, i, st.code, st.name);   /* 注意：返回的是颜色值，要反查成状态键 */
    var kind = '';
    if (lc) { for (var kk in LIMIT_COLOR) { if (LIMIT_COLOR[kk] === lc) { kind = kk; break; } } }
    var dayKey = dayKeyOf(it.t);
    /* 本地快照索引没就绪前先不判断明细，免得先用东财粗数据渲染一遍再跳成精确数据 */
    if (!limitReady) { dom.stat.innerHTML = '<span class="fk-none">加载涨跌停数据…</span>'; return; }
    /* 当天就用最新快照；历史日期用当日快照/东财池，取不到再退回按蜡烛颜色判断 */
    var dayRec = dayLimitCache[dayKey] || (limitCache.tradeDate === dayKey ? limitCache : null);
    var info = dayRec && dayRec.map ? dayRec.map[raw] : null;
    var sameDay = !!(info && dayRec.tradeDate === dayKey);
    var recSrc = dayRec && dayRec.src ? dayRec.src : '';
    /* 只有「这根确实涨跌停」或「当天已有明细但缺这只」时才去补数据，普通日子不发请求；
       每天只试一次（dayTried），避免来回悬停时反复打接口甚至死循环 */
    if (!dayLimitCache[dayKey] && !dayTried[dayKey] && !dayLimitLoading[dayKey] &&
        (kind || (limitCache.dayIds && limitCache.dayIds[dayKey]))) {
      var want = dayKey, wantIdx = i;
      dayTried[want] = 1;
      loadDayMap(dayKey).then(function (rec) {
        if (!rec) return;
        if (!st.opened) return;
        if (dayKeyOf(st.items[wantIdx] ? st.items[wantIdx].t : 0) !== want) return;
        renderStat(st.hover >= 0 && st.hover < st.items.length ? st.hover : wantIdx);
      });
    }

    /* 本地快照往往没有「翘板次数」，这一根是跌停且缺次数时，用东财跌停池补一次 */
    if (sameDay && info && info.kind === 'down' && (info.d || {}).openCount == null && !emMerged[dayKey]) {
      var mDay = dayKey, mIdx = i;
      mergeEmInto(mDay).then(function (ok) {
        if (!ok || !st.opened) return;
        if (dayKeyOf(st.items[mIdx] ? st.items[mIdx].t : 0) !== mDay) return;
        renderStat(st.hover >= 0 && st.hover < st.items.length ? st.hover : mIdx);
      });
    }

    var html = '';
    var kindKey = kind;
    if (!kindKey && sameDay && info) kindKey = info.kind === 'broken' ? 'open' : info.kind;
    if (kindKey && LIMIT_KIND[kindKey]) {
      html += '<span class="fk-chip" style="background:' + LIMIT_KIND[kindKey].c + ';color:' +
        (kindKey === 'up' ? '#3a2500' : '#fff') + '">' + LIMIT_KIND[kindKey].t + '</span>';
    }

    if (sameDay) {
      var d = info.d || {};
      if (d.firstSealAt) html += '<span>首封 <span class="fk-k">' + d.firstSealAt + '</span></span>';
      if (d.lastSealAt && d.lastSealAt !== d.firstSealAt) html += '<span>末封 <span class="fk-k">' + d.lastSealAt + '</span></span>';
      /* 炸板次数：涨停/炸板日都显示（0 也写出来，避免"没有次数"的误解） */
      if (d.breakCount != null && (info.kind === 'up' || info.kind === 'broken')) {
        html += '<span>炸板 <span class="fk-k">' + d.breakCount + '</span> 次</span>';
      }
      /* 翘板次数：跌停日显示当日打开跌停板的次数 */
      if (d.openCount != null && (info.kind === 'down' || info.kind === 'rebound')) {
        html += '<span>翘板 <span class="fk-k">' + d.openCount + '</span> 次</span>';
      }
      if (d.streak != null && d.streak > 1) html += '<span><span class="fk-k">' + d.streak + '</span> 连板</span>';
      if (d.boardType && d.boardType !== '首板') html += '<span>' + d.boardType + '</span>';
    } else if (kind) {
      /* 没有当日明细（本地快照未覆盖到那天）时，明确标注口径，别让人误以为是精确封板时间 */
      html += '<span class="fk-src">当日无快照明细，按收盘涨跌幅判定</span>';
    }

    /* 普通日子留空（高度由 CSS 固定，不会引起图表跳动），不写"无记录"字样免得干扰看盘 */
    dom.stat.innerHTML = html;
  }

  /* ---------------- 十字光标 ---------------- */
  function showCursor(clientX, clientY) {
    if (st.mode === 'min') { showMinCursor(clientX); return; }
    var all = st.items;
    if (!all.length || !st.view.len) return;
    var rect = dom.chart.getBoundingClientRect();
    var g = VIEW_GEOM;
    var useG = !!(g && g.start === st.view.start && g.total === all.length &&
      g.len === Math.min(Math.max(st.view.len, 15), all.length) && g.maKey === st.ma.join(','));
    var W, H, padL, padR, len, barW, hi, lo, priceH;
    if (useG) {
      W = g.W; H = g.H; padL = g.padL; padR = g.padR; len = g.len; barW = g.barW;
      hi = g.hi; lo = g.lo; priceH = g.priceH;
    } else {
      var box = chartBox();
      W = box.w; H = box.h;
      padL = GEO.padL; padR = GEO.padR;
      len = st.view.len;
      barW = (W - padL - padR) / Math.max(1, len);
      hi = -Infinity; lo = Infinity;
      all.slice(st.view.start, st.view.start + len).forEach(function (t2) { if (t2.h > hi) hi = t2.h; if (t2.l < lo) lo = t2.l; });
      st.ma.forEach(function (p) {
        if (p <= 0) return;
        movAvg(all.map(function (z) { return z.c; }), p).slice(st.view.start, st.view.start + len).forEach(function (v) {
          if (v != null) { if (v > hi) hi = v; if (v < lo) lo = v; }
        });
      });
    }
    var x = clientX - rect.left;
    /* 右侧 padR 那 56px 是价格刻度区，以前一进去就 hideCursor，看起来像光标卡住过不去。
       现在整条右边缘都算在图内，索引靠下面的 clamp 吸到最后一根。 */
    if (x < padL - 2 || x > W) { hideCursor(); return; }
    var i = Math.round((x - padL) / barW - 0.5);
    i = Math.max(0, Math.min(len - 1, i));
    var idx = st.view.start + i;
    st.hover = idx;
    renderMeta(idx);
    updateHoverReadouts(idx);

    var cx = padL + i * barW + barW / 2;
    var cur = dom.cursor;
    var line = cur.querySelector('i'), hline = cur.querySelector('u'),
        plab = cur.querySelector('s'), dlab = cur.querySelector('em');
    cur.style.display = 'block';
    line.style.left = Math.round(cx) + 'px';

    /* 横向价格线：用鼠标 y 换算价格。值域/主图高度直接复用 draw() 的 VIEW_GEOM；
       旧逻辑每次 pointermove 都遍历全量 K 线并重算 6 条全量均线，长历史下鼠标一动就掉帧。 */
    if (!useG) {
      var padV = (hi - lo) * 0.06 || 0.1;
      hi += padV; lo -= padV;
      var volH = Math.round(H * GEO.volRatio);
      var subsHover = activeSubInds();
      var subHoverH = subsHover.length ? Math.max(64, Math.round(H * GEO.subRatio)) : 0;
      priceH = H - GEO.padT - GEO.padB - volH - GEO.gap -
        (subsHover.length ? subHoverH * subsHover.length + subsHover.length * GEO.gap : 0);
      if (priceH < 110 && subsHover.length) {
        subHoverH = Math.max(56, subHoverH - Math.ceil((110 - priceH) / subsHover.length));
        priceH = H - GEO.padT - GEO.padB - volH - GEO.gap -
          (subsHover.length ? subHoverH * subsHover.length + subsHover.length * GEO.gap : 0);
      }
    }
    var y = clientY == null ? null : clientY - rect.top;
    if (y != null && y >= GEO.padT && y <= GEO.padT + priceH) {
      var price = hi - ((y - GEO.padT) / priceH) * (hi - lo);
      hline.style.display = 'block';
      hline.style.top = Math.round(y) + 'px';
      plab.style.display = 'block';
      plab.style.top = Math.round(y) + 'px';
      plab.textContent = price.toFixed(2);
    } else {
      hline.style.display = 'none';
      plab.style.display = 'none';
    }
    dlab.textContent = dateWithWeek(all[idx].t);
    var half = Math.min((dlab.offsetWidth || 90) / 2, W / 2);
    dlab.style.left = Math.max(half + 2, Math.min(W - half - 2, cx)) + 'px';
    dom.chart.style.cursor = 'crosshair';
  }
  function hideCursor() {
    if (st.mode === 'min') { hideMinCursor(); return; }
    if (dom.cursor) dom.cursor.style.display = 'none';
    st.hover = -1;
    /* 还在加载（或加载失败）时 items 为空：这时候离开图表不能去 renderMeta(-1)，
       否则会把顶部的「加载中…」/错误提示清掉，只剩中间一行字 */
    if (!st.items.length) return;
    /* 鼠标离开后回到指定日期（在视窗内的话），没有指定日期才回到最后一根 */
    var end = st.view.start + st.view.len - 1;
    var back = (st.pinned >= st.view.start && st.pinned <= end) ? st.pinned : st.items.length - 1;
    renderMeta(back);
    updateHoverReadouts(back);
  }

  /* ---------------- 缩放 / 平移 ---------------- */
  var MIN_BARS = 15;
  // 缩放到指定根数：锚点落在哪根 K 线上，缩放后就还停在哪根（同花顺/东财的手感关键）
  function zoomTo(len, anchorX) {
    var all = st.items;
    if (!all.length) return;
    var box = chartBox();
    var innerW = Math.max(60, box.w - GEO.padL - GEO.padR);
    var v = st.view;
    var target = Math.round(Math.min(Math.max(len, MIN_BARS), all.length));
    if (target === v.len) return;
    var barW = innerW / v.len;
    var px = anchorX == null ? innerW / 2 : Math.max(0, Math.min(innerW, anchorX - GEO.padL));
    var idx = v.start + px / barW;
    var newBarW = innerW / target;
    var start = Math.round(idx - px / newBarW);
    start = Math.min(Math.max(start, 0), Math.max(0, all.length - target));
    st.view = { start: start, len: target };
    st.hover = -1;
    syncRangeBtns();
    draw();
  }
  function zoom(factor, anchorX) {
    zoomTo(st.view.len * factor, anchorX);
  }

  /* ---------------- 事件 ---------------- */
  function bindEvents() {
    dom.mask.addEventListener('click', function (e) {
      if (e.target === dom.mask) close();
    });
    dom.mask.querySelector('#fkClose').addEventListener('click', close);
    dom.mask.querySelector('#fkMaReset').addEventListener('click', function () {
      st.ma = MA_DEFAULT.slice();
      st.vma = VMA_DEFAULT.slice();
      saveCfg();
      buildMaInputs();
      draw();
    });
    /* 指标面板展开/收起：默认收起，省出纵向空间给 K 线 */
    dom.indToggle.addEventListener('click', function () {
      var open = dom.indPanel.hasAttribute('hidden');
      if (open) dom.indPanel.removeAttribute('hidden');
      else dom.indPanel.setAttribute('hidden', '');
      dom.indToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      dom.indToggle.textContent = open ? '指标 ▴' : '指标 ▾';
      /* 面板改了可用高度，等浏览器排版完再重绘，否则 SVG 会按旧高度画 */
      requestAnimationFrame(function () { draw(); });
    });
    dom.range.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-range]');
      if (!b) return;
      var r = null;
      RANGES.forEach(function (x) { if (x[0] === b.getAttribute('data-range')) r = x; });
      if (!r) return;
      var len = Math.min(r[2], st.items.length);
      st.range = r[0];
      st.view = { start: Math.max(0, st.items.length - len), len: len };
      saveRange(r[0]);
      syncRangeBtns();
      draw();
    });
    dom.mask.querySelector('#fkZoomIn').addEventListener('click', function () { zoom(0.8); });
    dom.mask.querySelector('#fkZoomOut').addEventListener('click', function () { zoom(1.25); });
    dom.mask.querySelector('#fkFit').addEventListener('click', function () {
      resetView(true);
      saveRange('all');
      syncRangeBtns();
      draw();
    });
    dom.mode.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-mode]');
      if (b) setMode(b.getAttribute('data-mode'));
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && st.opened) { e.stopPropagation(); close(); }
    }, true);

var stage = dom.chart;
    var panDrag = null, panRaf = 0, pinch = null, touchTimer = null, lastTap = { t: 0, x: 0, y: 0 };

    function maxStart() {
      return Math.max(0, st.items.length - st.view.len);
    }
    function applyPanTransform(dx) {
      if (!dom.panIn || !PAN_META) return;
      var tx = dx - PAN_META.left * PAN_META.barW;
      dom.panIn.style.transform = 'translate3d(' + tx.toFixed(2) + 'px,0,0)';
    }
    function startPan(clientX, clientY) {
      if (!PAN_META || !dom.panIn || st.mode !== 'day' || st.items.length <= st.view.len) return null;
      if (PAN_META.start !== st.view.start || PAN_META.len !== st.view.len) return null;
      return {
        x0: clientX, y0: clientY, t0: Date.now(),
        start0: st.view.start, len: st.view.len, barW: PAN_META.barW,
        clientX: clientX, moved: false, axis: '', dx: 0
      };
    }
    /* 连续像素拖动：want 是当前可视区起始的浮点根序号，dx 只做 translate3d */
    function panWant(d) {
      var want = d.start0 - (d.clientX - d.x0) / d.barW;
      var mx = maxStart();
      return want < 0 ? 0 : (want > mx ? mx : want);
    }
    function panNeedRebuffer(want, len) {
      var pm = PAN_META, total = st.items.length;
      if (!pm) return true;
      if (pm.renderStart > 0 && want < pm.renderStart + 2) return true;
      if (pm.renderEnd < total && want + len > pm.renderEnd - 2) return true;
      var loI = Math.max(0, Math.floor(want));
      var hiI = Math.min(total, Math.ceil(want + len));
      for (var i = loI; i < hiI; i++) {
        var it = st.items[i];
        if (it && (it.h > pm.hi || it.l < pm.lo)) return true;
      }
      return false;
    }
    function flushPan() {
      panRaf = 0;
      var d = panDrag;
      if (!d || !PAN_META) return;
      var mx = maxStart();
      if (mx <= 0) return;
      var want = panWant(d);
      if (panNeedRebuffer(want, d.len)) {
        var ns = Math.min(Math.max(Math.round(want), 0), mx);
        st.view.start = ns;
        draw({ fitRange: [Math.floor(want) - PAN_YLOOK, Math.ceil(want + d.len) + PAN_YLOOK] });
        if (!PAN_META) return;
        /* 重排只换底图与纵轴，不改变手指/鼠标对应的内容位置：反算新的 x0 保持连续性 */
        d.start0 = ns;
        d.x0 = d.clientX - (ns - want) * d.barW;
        want = panWant(d);
      }
      d.dx = (d.start0 - want) * d.barW;
      applyPanTransform(d.dx);
    }
    function finishPan(d) {
      if (panRaf) { cancelAnimationFrame(panRaf); panRaf = 0; }
      if (!d || !d.moved) return;
      var want = panWant(d);
      st.view.start = Math.min(Math.max(Math.round(want), 0), maxStart());
      draw();
    }

    /* 鼠标移动合并到每个动画帧最多算一次十字光标：高回报率鼠标一秒几十上百个事件，
       以前每个事件都改信息条+强制排版一次，开着大窗/毛玻璃时肉眼就是拖影卡顿。 */
    var movePending = null, moveRaf = 0;
    function flushMove() {
      moveRaf = 0;
      if (!movePending) return;
      var mv = movePending;
      movePending = null;
      if (panDrag) return;
      showCursor(mv.x, mv.y);
    }
    function dropMove() {
      if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
      movePending = null;
    }
    stage.addEventListener('pointermove', function (e) {
      if (e.pointerType !== 'mouse' || panDrag) return;
      movePending = { x: e.clientX, y: e.clientY };
      if (!moveRaf) moveRaf = requestAnimationFrame(flushMove);
    });
    stage.addEventListener('pointerleave', function (e) {
      dropMove();
      if (e.pointerType !== 'mouse' || panDrag) return;
      hideCursor();
    });
    stage.addEventListener('pointerdown', function (e) {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      if (st.mode === 'min') return;
      dropMove();
      var d = startPan(e.clientX, e.clientY);
      if (!d) return;
      panDrag = d;
      stage.style.cursor = 'grabbing';
    });
    window.addEventListener('pointermove', function (e) {
      if (!panDrag || e.pointerType !== 'mouse') return;
      var dx = e.clientX - panDrag.x0;
      if (!panDrag.moved && Math.abs(dx) < 4) return;
      if (!panDrag.moved) { panDrag.moved = true; hideCursor(); }
      panDrag.clientX = e.clientX;
      if (!panRaf) panRaf = requestAnimationFrame(flushPan);
    });
    function endMousePan(e) {
      if (!panDrag || e.pointerType !== 'mouse') return;
      var d = panDrag;
      panDrag = null;
      finishPan(d);
      stage.style.cursor = 'crosshair';
    }
    window.addEventListener('pointerup', endMousePan);
    window.addEventListener('pointercancel', endMousePan);
    stage.addEventListener('dblclick', function (e) {
      if (st.mode !== 'day') return;
      var r = stage.getBoundingClientRect();
      openMinuteAt(e.clientX - r.left, e.clientY - r.top);
    });

    // 滚轮：先按 deltaMode 归一化，再合并 16ms 内的连续事件，一格只缩一点点
    var wheelAcc = 0, wheelTimer = null;
    stage.addEventListener('wheel', function (e) {
      e.preventDefault();
      if (st.mode === 'min') return;
      var dy = e.deltaY || 0;
      if (e.deltaMode === 1) dy *= 18;
      else if (e.deltaMode === 2) dy *= 120;
      wheelAcc += dy;
      var rect = stage.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      if (wheelTimer) return;
      wheelTimer = setTimeout(function () {
        var f = Math.exp(wheelAcc * 0.0011);
        f = Math.min(Math.max(f, 0.88), 1.13);
        wheelAcc = 0;
        wheelTimer = null;
        zoom(f, cx);
      }, 16);
    }, { passive: false });

/* 触摸统一走 Pointer Events：拖动中触发重排时 draw() 会替换图表 DOM，
       以前绑定在 touchmove 上，原触摸目标（旧 SVG）被移除后就收不到后续 touchmove/touchend。
       Pointer Events 在窗口层持续派发，且 touch-action:pan-y 仍把竖向滚动让给页面。 */
    var touchPts = [];
    function touchIdx(id) {
      for (var i = 0; i < touchPts.length; i++) if (touchPts[i].id === id) return i;
      return -1;
    }
    stage.addEventListener('pointerdown', function (e) {
      if (e.pointerType !== 'touch') return;
      clearTimeout(touchTimer);
      if (st.mode === 'min') { panDrag = null; pinch = null; touchPts = []; return; }
      var ti = touchIdx(e.pointerId);
      if (ti < 0) touchPts.push({ id: e.pointerId, x: e.clientX, y: e.clientY });
      else { touchPts[ti].x = e.clientX; touchPts[ti].y = e.clientY; }
      if (touchPts.length === 2) {
        hideCursor();
        if (panDrag) {
          if (panRaf) { cancelAnimationFrame(panRaf); panRaf = 0; }
          panDrag = null;
          applyPanTransform(0);
        }
        lastTap.t = 0;
        var p0 = touchPts[0], p1 = touchPts[1];
        var dd = Math.hypot(p0.x - p1.x, p0.y - p1.y);
        var rr = stage.getBoundingClientRect();
        pinch = { d0: Math.max(1, dd), len0: st.view.len, cx: (p0.x + p1.x) / 2 - rr.left };
        return;
      }
      if (touchPts.length > 2) return;
      pinch = null;
      var tx = e.clientX, ty = e.clientY, now = Date.now();
      /* 双击（320ms 内、位移 28px 内）才进当天的分时；滑完图再碰一下不误判双击 */
      if (lastTap.t && now - lastTap.t < 320 && Math.abs(tx - lastTap.x) < 28 && Math.abs(ty - lastTap.y) < 28) {
        lastTap.t = 0;
        panDrag = null;
        touchPts = [];
        var r2 = stage.getBoundingClientRect();
        openMinuteAt(tx - r2.left, ty - r2.top);
        return;
      }
      lastTap.t = 0;
      var td = startPan(tx, ty);
      if (td) { td.pointerId = e.pointerId; panDrag = td; }
      showCursor(tx, ty);
    });

    window.addEventListener('pointermove', function (e) {
      if (e.pointerType !== 'touch') return;
      var ti = touchIdx(e.pointerId);
      if (ti >= 0) { touchPts[ti].x = e.clientX; touchPts[ti].y = e.clientY; }
      if (st.mode === 'min') return;
      if (pinch && touchPts.length >= 2) {
        var p0 = touchPts[0], p1 = touchPts[1];
        var dd = Math.hypot(p0.x - p1.x, p0.y - p1.y);
        if (dd > 4) {
          // 捏合用「初始根数 × 初始距离比」，绝对式，捏多久都不会滑偏
          zoomTo(pinch.len0 * (pinch.d0 / dd), pinch.cx);
        }
        return;
      }
      if (!panDrag || panDrag.pointerId !== e.pointerId) return;
      var tx2 = e.clientX, ty2 = e.clientY;
      var dx = tx2 - panDrag.x0;
      var dy = ty2 - panDrag.y0;
      if (!panDrag.moved) {
        // 先判方向：竖着划留给页面滚动，横着划才接管图表
        if (!panDrag.axis) {
          if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
          panDrag.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
        }
        if (panDrag.axis === 'y') return;
        panDrag.moved = true;
        hideCursor();
      }
      panDrag.clientX = tx2;
      if (!panRaf) panRaf = requestAnimationFrame(flushPan);
    });

    function endTouchPointer(e, canceled) {
      if (e.pointerType !== 'touch') return;
      var ti = touchIdx(e.pointerId);
      if (ti >= 0) touchPts.splice(ti, 1);
      if (pinch) { if (touchPts.length < 2) pinch = null; return; }
      if (!panDrag || panDrag.pointerId !== e.pointerId) return;
      var was = panDrag;
      panDrag = null;
      if (was.moved) { finishPan(was); return; }
      if (!canceled) {
        clearTimeout(touchTimer);
        touchTimer = setTimeout(hideCursor, 2400);
        /* 只有 260ms 内干净抬起的一次轻点才算「第一下」，留给第二次轻点配对成双击 */
        if (!was.axis && Date.now() - (was.t0 || 0) < 260) lastTap = { t: Date.now(), x: was.x0, y: was.y0 };
      }
    }
    window.addEventListener('pointerup', function (e) { endTouchPointer(e, false); });
    window.addEventListener('pointercancel', function (e) { endTouchPointer(e, true); });

    var rz = null;
    window.addEventListener('resize', function () {
      clearTimeout(rz);
      rz = setTimeout(function () { if (st.opened && st.items.length) draw(); }, 160);
    });
  }

  /* ---------------- 打开 / 关闭 ---------------- */
  /* ---------------- 名次切换（上一名 / 下一名） ----------------
     榜单上下文优先用调用方传的 opt.rank.list（当前页正在看的那一档），
     没传就自动拉最新的 24h 榜，保证任何入口打开都有名次可切。 */
  var rankSeq = 0;
  var latestRecCache = { at: 0, rows: null, promise: null };
  var recListCache = { at: 0, items: null, promise: null };
  var quoteMapCache = {};
  var quoteMapLoading = {};
  var sparkCache = {};
  var sparkInflight = {};
  var sparkQueue = [];
  var sparkActive = 0;
  var sparkRaf = 0;
  var klineQuoteCache = {};
  var klineQuoteInflight = {};
  var klineQuoteQueue = [];
  var klineQuoteActive = 0;

  function numOf(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function normCode(c) {
    var s = String(c || '').trim().toUpperCase();
    if (/^\d{6}\.(SH|SZ|BJ)$/.test(s)) return s;
    return fullCodeOf(s);
  }
  function normDateKey(k) {
    var d = String(k || '').replace(/\D/g, '').slice(0, 8);
    return d.length === 8 ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8) : '';
  }
  function fmtHeat(v) {
    var n = numOf(v);
    if (n == null) return '—';
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + '亿';
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + '万';
    return String(Math.round(n));
  }
  /* 侧栏热度文案：快照已加载但没进前 100 就明说「未上榜」，不再显示像加载失败的「—」 */
  function heatLabel(heat) {
    if (numOf(heat) != null) return '热度 ' + fmtHeat(heat);
    if (st.quoteDate === (st.sideQuoteKey || '')) return '热度 未上榜';
    return '热度 …';
  }

  async function getLatestRows() {
    if (latestRecCache.rows && Date.now() - latestRecCache.at < 60 * 1000) return latestRecCache.rows;
    if (latestRecCache.promise) return latestRecCache.promise;
    latestRecCache.promise = (async function () {
      try {
        var r = await fetch('/api/records?limit=1', { cache: 'no-store' }).then(function (x) { return x.json(); });
        var items = (r && r.items) || [];
        if (!items.length) return null;
        var rec = await fetch('/api/records/' + encodeURIComponent(items[0].id), { cache: 'no-store' })
          .then(function (x) { return x.json(); });
        var rows = (rec && rec.ok && rec.record && rec.record.rows) || [];
        if (rows.length) { latestRecCache.rows = rows; latestRecCache.at = Date.now(); return rows; }
        return null;
      } catch (e) { return null; }
      finally { latestRecCache.promise = null; }
    })();
    return latestRecCache.promise;
  }

  async function getAllRecordItems() {
    if (recListCache.items && Date.now() - recListCache.at < 5 * 60 * 1000) return recListCache.items;
    if (recListCache.promise) return recListCache.promise;
    recListCache.promise = (async function () {
      try {
        var r = await fetch('/api/records?limit=all', { cache: 'no-store' }).then(function (x) { return x.json(); });
        var items = (r && r.items) || [];
        if (items.length) { recListCache.items = items; recListCache.at = Date.now(); return items; }
        return [];
      } catch (e) { return []; }
      finally { recListCache.promise = null; }
    })();
    return recListCache.promise;
  }

  function quoteMapFromRows(rows) {
    var map = {};
    (rows || []).forEach(function (row) {
      var c = normCode(row.thscode || row.ticker || '');
      if (!c) return;
      map[c] = { price: numOf(row.price), changePct: numOf(row.changePct), heat: numOf(row.heat) };
    });
    return map;
  }

  /* 取某一天（或最新）榜单快照里的价格 / 涨幅 / 热度；历史日选当天 15:00 那档，没有就取当天最新 */
  async function fetchQuoteMapFor(dateKey) {
    var dk = normDateKey(dateKey);
    var key = dk || 'latest';
    var hit = quoteMapCache[key];
    if (hit && Date.now() - hit.at < (dk ? 5 * 60 * 1000 : 60 * 1000)) return hit.map;
    if (quoteMapLoading[key]) return quoteMapLoading[key];
    quoteMapLoading[key] = (async function () {
      try {
        var rows = null;
        if (!dk) {
          rows = await getLatestRows();
        } else {
          var items = await getAllRecordItems();
          var pickId = '';
          var same = [];
          for (var i = 0; i < items.length; i++) {
            if (String(items[i].id || '').slice(0, 10) === dk) same.push(items[i]);
          }
          if (same.length) {
            /* 记录 id 是「YYYY-MM-DD_HH-MM」：必须用正则取时分，不能 replace(':','')，
               否则 15-00 解析成 NaN，循环挑不到 ≤15:10 的快照，直接回退到 23:00 盘后档
               （盘后榜把江淮汽车这类票挤出前 100，侧栏热度就变成「—」）。 */
            same.sort(function (a, b) { return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0); });
            var pick = null;
            for (var k = 0; k < same.length; k++) {
              var mm = /_(\d{1,2})[-:]?(\d{2})/.exec(String(same[k].id || ''));
              var minuteOfDay = mm ? (Number(mm[1]) * 60 + Number(mm[2])) : NaN;
              /* same 升序：一路覆盖到 15:10 为止，留下的就是当天收盘那档；盘前只有上午档时取最新档 */
              if (isFinite(minuteOfDay) && minuteOfDay <= 15 * 60 + 10) pick = same[k];
            }
            if (!pick) pick = same[0];   /* 只有盘后档的极端情况：取当天最早一档，别拿深夜榜 */
            pickId = pick.id;
          } else {
            for (var j = 0; j < items.length; j++) {
              var id = String(items[j].id || '');
              if (id.slice(0, 10) < dk) { pickId = items[j].id; break; }
            }
          }
          if (pickId) {
            var rec = await fetch('/api/records/' + encodeURIComponent(pickId), { cache: 'no-store' })
              .then(function (x) { return x.json(); });
            rows = (rec && rec.ok && rec.record && rec.record.rows) || null;
          }
        }
        var map = rows ? quoteMapFromRows(rows) : {};
        quoteMapCache[key] = { at: Date.now(), map: map };
        return map;
      } catch (e) {
        return hit ? hit.map : {};
      } finally { quoteMapLoading[key] = null; }
    })();
    return quoteMapLoading[key];
  }

  async function fetchRankList() {
    try {
      var rows = await getLatestRows();
      if (!rows) return null;
      var list = [];
      rows.forEach(function (row) {
        var c = normCode(row.thscode || row.ticker || '');
        if (!c) return;
        list.push({ code: c, name: row.name || c });
      });
      return list.length ? list : null;
    } catch (e) { return null; }
  }

  /* ---------------- 左侧分时走势预览列表 ---------------- */
  function sparkKey(code, dk) { return normCode(code) + '|' + (dk || ''); }

  function sideQuote(code, it) {
    var c = normCode(code);
    var map = (st.quoteMap && st.quoteDate === (st.sideQuoteKey || '')) ? st.quoteMap : null;
    var hit = map && map[c];
    var price = it ? numOf(it.price) : null;
    var pct = it ? numOf(it.changePct) : null;
    if (pct == null && it) pct = numOf(it.chg);
    var heat = it ? numOf(it.heat) : null;
    if (price == null && hit) price = numOf(hit.price);
    if (pct == null && hit) pct = numOf(hit.changePct);
    if (heat == null && hit) heat = numOf(hit.heat);
    /* 本地榜单快照还没覆盖到的历史日：按当天日 K 收盘价补价格和涨幅 */
    var kq = klineQuoteCache[klineQuoteKey(c, st.sideDate || '')];
    if (kq) {
      if (price == null && kq.price != null) price = kq.price;
      if (pct == null && kq.changePct != null) pct = kq.changePct;
    }
    /* 热度榜没收录的连板/炸板股：分时拉回来有昨收和最新价，就用分时补价格和涨幅 */
    var sr = sparkCache[sparkKey(c, st.sideDate || '')];
    if (sr && sr.state === 'ok' && sr.pre > 0) {
      if (price == null) price = sr.last;
      if (pct == null) pct = (sr.last / sr.pre - 1) * 100;
    }
    return { price: price, pct: pct, heat: heat };
  }

  function quoteHtml(q) {
    var cls = q.pct > 0 ? 'up' : q.pct < 0 ? 'down' : '';
    var price = q.price != null ? Number(q.price).toFixed(2) : '—';
    var pct = q.pct != null ? ((q.pct > 0 ? '+' : '') + Number(q.pct).toFixed(2) + '%') : '—';
    return '<b class="' + cls + '">' + price + '</b><span class="' + cls + '">' + pct + '</span>';
  }

  function sparkCls(rec) {
    if (!rec || rec.state !== 'ok' || !rec.pts || rec.pts.length < 2) return '';
    if (rec.pre > 0) return rec.last > rec.pre ? 'up' : (rec.last < rec.pre ? 'down' : '');
    return rec.last >= rec.pts[0] ? 'up' : 'down';
  }

  function sparkSvgHtml(rec) {
    if (!rec || rec.state !== 'ok' || !rec.pts || rec.pts.length < 2) return '<span class="fk-sq-dim">—</span>';
    var pts = rec.pts, w = 96, h = 32, pad = 3;
    var lo = pts[0], hi = pts[0];
    for (var i = 1; i < pts.length; i++) {
      if (pts[i] < lo) lo = pts[i];
      if (pts[i] > hi) hi = pts[i];
    }
    var pre = rec.pre;
    if (pre > 0) {
      if (pre < lo) lo = pre;
      if (pre > hi) hi = pre;
    }
    var span = hi - lo;
    if (!(span > 0)) {
      var base = Math.abs(hi) || 1;
      lo -= base * 0.003; hi += base * 0.003; span = hi - lo;
    }
    var n = pts.length, coords = [];
    for (var k = 0; k < n; k++) {
      var x = pad + (k / (n - 1)) * (w - 2 * pad);
      var y = pad + ((hi - pts[k]) / span) * (h - 2 * pad);
      coords.push(x.toFixed(1) + ',' + y.toFixed(1));
    }
    var line = 'M' + coords.join('L');
    var area = line + 'L' + (w - pad).toFixed(1) + ',' + (h - pad) + 'L' + pad + ',' + (h - pad) + 'Z';
    var tail = coords[coords.length - 1].split(',');
    /* 迷你分时不画昨收虚线（在窄栏里会被看成一截截虚线噪点），只留干净的走势+收尾圆点 */
    return '<svg viewBox="0 0 96 32" preserveAspectRatio="none" aria-hidden="true">' +
      '<path d="' + area + '" fill="currentColor" opacity="0.13"/>' +
      '<path d="' + line + '" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round" ' +
        'stroke-linecap="round" vector-effect="non-scaling-stroke"/>' +
      '<circle cx="' + tail[0] + '" cy="' + tail[1] + '" r="1.7" fill="currentColor"/>' +
      '</svg>';
  }

  function sampleSparkPoints(points) {
    var vals = [];
    for (var i = 0; i < points.length; i++) {
      var p = Number(points[i] && points[i].p);
      if (isFinite(p) && p > 0) vals.push(p);
    }
    if (!vals.length) return [];
    var maxN = 56;
    if (vals.length <= maxN) return vals;
    var out = [];
    for (var k = 0; k < maxN; k++) {
      out.push(vals[Math.round(k * (vals.length - 1) / (maxN - 1))]);
    }
    return out;
  }

  async function loadSparkData(code, dk) {
    var key = sparkKey(code, dk);
    if (sparkCache[key]) return sparkCache[key];
    try {
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 9000) : null;
      var url = '/api/minute?code=' + encodeURIComponent(normCode(code)) + (dk ? '&date=' + encodeURIComponent(dk) : '');
      var r = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (timer) clearTimeout(timer);
      var j = r && r.ok ? await r.json() : null;
      var pts = (j && j.ok) ? sampleSparkPoints(j.points || []) : [];
      if (pts.length >= 2) {
        var res = { state: 'ok', pts: pts, pre: numOf(j.pre) || 0, last: pts[pts.length - 1] };
        sparkCache[key] = res;
        return res;
      }
    } catch (e) { /* 超时 / 没有分时就显示占位 */ }
    var fail = { state: 'fail' };
    sparkCache[key] = fail;
    return fail;
  }

  /* 历史日没有本地分时/榜单快照时，用日 K 取那一天（或之前最近交易日）的收盘价与涨幅 */
  function klineQuoteKey(code, dk) { return normCode(code) + '|' + (dk || ''); }

  async function loadKlineQuote(code, dk) {
    var c = normCode(code);
    var key = klineQuoteKey(c, dk);
    if (klineQuoteCache[key]) return klineQuoteCache[key];
    try {
      var j = await fetch('/api/kline?code=' + encodeURIComponent(c) + '&days=0', { cache: 'no-store' })
        .then(function (x) { return x.json(); });
      var items = (j && j.ok && j.items) || [];
      if (items.length) {
        var want = String(dk || '').replace(/\D/g, '');
        var idx = -1;
        for (var i = items.length - 1; i >= 0; i--) {
          var k = dayKeyOf(items[i].t);
          if (!want || k <= want) { idx = i; break; }
        }
        if (idx >= 0) {
          var close = numOf(items[idx].c);
          var prev = idx > 0 ? numOf(items[idx - 1].c) : null;
          if (close > 0) {
            var res = { price: close, changePct: prev > 0 ? (close / prev - 1) * 100 : null };
            klineQuoteCache[key] = res;
            return res;
          }
        }
      }
    } catch (e) { /* 拿不到就继续显示占位 */ }
    var none = { price: null, changePct: null };
    klineQuoteCache[key] = none;
    return none;
  }

  function pumpKlineQuoteQueue() {
    while (klineQuoteActive < 4 && klineQuoteQueue.length) {
      (function (job) {
        klineQuoteActive++;
        loadKlineQuote(job.code, job.dk).then(function () {
          delete klineQuoteInflight[job.key];
          if (!dom.sideList) return;
          var rows = dom.sideList.querySelectorAll('.fk-srow');
          for (var i = 0; i < rows.length; i++) {
            if (rows[i].getAttribute('data-spark-key') === job.key) updateOneRowQuote(rows[i]);
          }
        }).catch(function () { delete klineQuoteInflight[job.key]; }).then(function () {
          klineQuoteActive--;
          pumpKlineQuoteQueue();
        });
      })(klineQuoteQueue.shift());
    }
  }

  function requestKlineQuoteRow(row, dk) {
    if (!row) return;
    var code = normCode(row.getAttribute('data-code') || '');
    if (!code) return;
    var key = klineQuoteKey(code, dk);
    if (klineQuoteCache[key]) { updateOneRowQuote(row); return; }
    if (klineQuoteInflight[key]) return;
    klineQuoteInflight[key] = true;
    klineQuoteQueue.push({ code: code, dk: dk, key: key });
    pumpKlineQuoteQueue();
  }

  function klineFallbackByKey(key) {
    if (!dom.sideList) return;
    var rows = dom.sideList.querySelectorAll('.fk-srow');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-spark-key') !== key) continue;
      var idx = parseInt(rows[i].getAttribute('data-i'), 10);
      var it = st.nav && st.nav[idx];
      var q = sideQuote(rows[i].getAttribute('data-code'), it);
      if (q.price == null || q.pct == null) requestKlineQuoteRow(rows[i], st.sideDate);
    }
  }

  function updateOneRowQuote(row) {
    if (!row || !st.nav) return;
    var idx = parseInt(row.getAttribute('data-i'), 10);
    var it = st.nav[idx];
    if (!it) return;
    var q = sideQuote(it.code, it);
    var sh = row.querySelector('.fk-sh');
    if (sh) sh.textContent = heatLabel(q.heat);
    var sq = row.querySelector('.fk-sq');
    if (sq) sq.innerHTML = quoteHtml(q);
  }

  function paintSparkRow(row, rec) {
    var cell = row.querySelector('.fk-spark');
    if (!cell) return;
    var cls = sparkCls(rec);
    cell.className = 'fk-spark' + (cls ? ' ' + cls : '');
    cell.innerHTML = sparkSvgHtml(rec);
    updateOneRowQuote(row);
  }

  function paintSparkByKey(key, rec) {
    if (!dom.sideList) return;
    var rows = dom.sideList.querySelectorAll('.fk-srow');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-spark-key') === key) {
        rows[i].setAttribute('data-spark-painted', key);
        paintSparkRow(rows[i], rec);
      }
    }
  }

  function pumpSparkQueue() {
    while (sparkActive < 4 && sparkQueue.length) {
      (function (job) {
        sparkActive++;
        loadSparkData(job.code, job.dk).then(function () {
          delete sparkInflight[job.key];
          var rec = sparkCache[job.key];
          if (rec) {
            paintSparkByKey(job.key, rec);
            if (rec.state !== 'ok') klineFallbackByKey(job.key);
          }
        }).catch(function () { delete sparkInflight[job.key]; }).then(function () {
          sparkActive--;
          pumpSparkQueue();
        });
      })(sparkQueue.shift());
    }
  }

  function requestSparkRow(row, dk) {
    var code = row.getAttribute('data-code') || '';
    var key = sparkKey(code, dk);
    if (sparkCache[key]) {
      if (row.getAttribute('data-spark-painted') !== key) {
        row.setAttribute('data-spark-painted', key);
        paintSparkRow(row, sparkCache[key]);
      }
      return;
    }
    if (sparkInflight[key]) return;
    sparkInflight[key] = true;
    sparkQueue.push({ code: code, dk: dk, key: key });
    pumpSparkQueue();
  }

  function loadVisibleSparks() {
    if (!dom.sideList || !st.nav || !st.nav.length || !st.sideDate) return;
    if (st.quoteDate !== (st.sideQuoteKey || '')) return;
    var dk = st.sideDate;
    var box = dom.sideList;
    var br = box.getBoundingClientRect();
    if (!br.width || !br.height) return;
    var rows = box.querySelectorAll('.fk-srow');
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var rr = row.getBoundingClientRect();
      if (rr.bottom < br.top - 140 || rr.top > br.bottom + 140 ||
          rr.right < br.left - 140 || rr.left > br.right + 140) continue;
      if (st.sideOld) requestKlineQuoteRow(row, dk);
      else requestSparkRow(row, dk);
    }
  }

  function scheduleVisibleSparks() {
    if (sparkRaf) return;
    sparkRaf = setTimeout(function () {
      sparkRaf = 0;
      loadVisibleSparks();
    }, 30);
  }

  function updateSideQuotes() {
    if (!dom.sideList) return;
    var rows = dom.sideList.querySelectorAll('.fk-srow');
    for (var i = 0; i < rows.length; i++) updateOneRowQuote(rows[i]);
  }

  function syncSideActive(scrollInto) {
    if (!dom.sideList) return;
    var rows = dom.sideList.querySelectorAll('.fk-srow');
    var cur = String(st.code || '').toUpperCase();
    var active = null;
    for (var i = 0; i < rows.length; i++) {
      var on = String(rows[i].getAttribute('data-code') || '').toUpperCase() === cur;
      rows[i].classList.toggle('on', on);
      if (on) active = rows[i];
    }
    if (active && scrollInto !== false) {
      var box = dom.sideList;
      var rr = active.getBoundingClientRect(), br = box.getBoundingClientRect();
      if (rr.top < br.top) box.scrollTop += rr.top - br.top;
      else if (rr.bottom > br.bottom) box.scrollTop += rr.bottom - br.bottom;
      if (rr.left < br.left) box.scrollLeft += rr.left - br.left;
      else if (rr.right > br.right) box.scrollLeft += rr.right - br.right;
    }
  }

  function sideRowHtml(it, i, cur) {
    var code = normCode(it && it.code) || String((it && it.code) || '');
    var name = (it && it.name) || code;
    var q = sideQuote(code, it);
    var on = code.toUpperCase() === cur;
    var key = sparkKey(code, st.sideDate || '');
    var rec = sparkCache[key];
    var cellCls = rec ? sparkCls(rec) : '';
    var sparkHtml = rec ? sparkSvgHtml(rec) : '<span class="fk-sq-dim">' + (st.sideOld ? '—' : '…') + '</span>';
    return '<button type="button" class="fk-srow' + (on ? ' on' : '') + '" data-i="' + i + '" data-code="' + esc(code) +
      '" data-spark-key="' + esc(key) + '">' +
      '<span class="fk-sname"><b>' + esc(name) + '</b><span class="fk-sh">' + heatLabel(q.heat) + '</span></span>' +
      '<span class="fk-spark' + (cellCls ? ' ' + cellCls : '') + '">' + sparkHtml + '</span>' +
      '<span class="fk-sq">' + quoteHtml(q) + '</span>' +
    '</button>';
  }

  function renderSide(force) {
    if (!dom.sideList || !dom.card) return;
    var list = st.nav || [];
    var has = list.length > 0;
    dom.card.classList.toggle('fk-noside', !has);
    if (!has) {
      dom.sideList.innerHTML = '';
      st.sideSig = '';
      return;
    }
    var dk = st.sideDate || '';
    var codes = list.map(function (x) { return normCode(x && x.code); }).join(',');
    var sig = dk + '|' + list.length + '|' + codes;
    if (!force && st.sideSig === sig) { syncSideActive(); return; }
    st.sideSig = sig;
    var cur = String(st.code || '').toUpperCase();
    var html = '';
    for (var i = 0; i < list.length; i++) html += sideRowHtml(list[i], i, cur);
    dom.sideList.innerHTML = html;
    dom.sideList.scrollTop = 0;
    dom.sideList.scrollLeft = 0;
    syncSideActive();
    if (st.quoteDate === (st.sideQuoteKey || '')) scheduleVisibleSparks();
  }

  function ensureSideData() {
    if (!st.nav || !st.nav.length) return;
    if (!st.sideReady) return;   /* 等日 K 落定交易日再拉分时/热度，别拿周末日期空打上游 */
    var dk = st.sideDate || '';
    if (!dk) return;
    var qk = st.sideQuoteKey || '';
    var qttl = qk === 'latest' ? 60 * 1000 : 5 * 60 * 1000;
    if (st.quoteDate === qk && st.quoteAt && Date.now() - st.quoteAt < qttl) { scheduleVisibleSparks(); return; }
    if (st.quoteLoading === qk + '|' + dk) return;
    st.quoteLoading = qk + '|' + dk;
    fetchQuoteMapFor(qk).then(function (map) {
      if (st.quoteLoading === qk + '|' + dk) st.quoteLoading = '';
      if ((st.sideQuoteKey || '') !== qk || st.sideDate !== dk) return;
      st.quoteMap = map || {};
      st.quoteDate = qk;
      st.quoteAt = Date.now();
      st.sideOld = !!qk && qk !== 'latest' && (!map || !Object.keys(map).length);
      updateSideQuotes();
      if (st.sideOld) renderSide(true);
      else scheduleVisibleSparks();
    });
  }

  function setSideVisible(on) {
    if (!dom.card) return;
    var phone = window.matchMedia ? window.matchMedia('(max-width:720px)').matches : window.innerWidth <= 720;
    if (phone) dom.card.classList.toggle('fk-side-open', !!on);
    else dom.card.classList.toggle('fk-side-min', !on);
    if (on) scheduleVisibleSparks();
    if (!phone) relayoutChart();
  }

  function syncNav() {
    var list = st.nav;
    if (dom.nav) {
      if (!list || !list.length) {
        dom.nav.style.display = 'none';
      } else {
        var cur = String(st.code || '').toUpperCase();
        var i = -1;
        for (var k = 0; k < list.length; k++) {
          if (normCode(list[k].code) === cur) { i = k; break; }
        }
        if (i < 0) {
          dom.nav.style.display = 'none';
        } else {
          st.navIdx = i;
          dom.nav.style.display = 'flex';
          dom.pos.textContent = (i + 1) + ' / ' + list.length;
          dom.prev.disabled = i <= 0;
          dom.next.disabled = i >= list.length - 1;
        }
      }
    }
    if (!list || !list.length) st.navIdx = -1;
    if (!st.sideReady) return;
    renderSide();
    ensureSideData();
  }

  function navTo(d) {
    var list = st.nav;
    if (!list || !list.length) return;
    var i = (st.navIdx == null ? -1 : st.navIdx) + d;
    if (i < 0 || i >= list.length) return;
    var it = list[i];
    /* 切下一只时保持当前的日K/分时模式和日期锚点：
       在看 12-11 那天的日K，就继续看 12-11 的下一名。 */
    open(it.code, it.name, { keepNav: true, date: st.pinDate || '', mode: st.mode });
  }

  async function open(code, name, opt) {
    code = String(code || '').trim();
    if (!code) return;
    opt = opt || {};
    /* 可选：opt.date = '2026-11-30'（历史日榜点进来时，直接定位并展示那天的状态） */
    var pinKey = String(opt.date || '').replace(/[^0-9]/g, '').slice(0, 8);
    buildDom();
    loadCfg();
    loadMode();
    st.minInd = loadMinInd();
    buildMaInputs();
    /* 配置读完要重画一次指标面板，否则勾选框还是默认值，和真正生效的指标对不上 */
    buildIndPanel();
    applyTheme();
    /* 从历史榜单指定日期进来时强制日 K，否则沿用上次看的模式；
       名次切换时沿用当前模式（看分时就继续看分时） */
    if (opt.mode === 'day' || opt.mode === 'min') st.mode = opt.mode;
    else if (pinKey) st.mode = 'day';
    syncModeBtns();

    st.code = code;
    st.name = name || '';
    st.items = [];
    st.hover = -1;
    st.min = null;
    st.minDate = '';
    st.minPrev = null;
    st.minPrevKey = '';
    /* 从历史记录点进来时记住那天：切分时要看的是那一天，不是今天 */
    st.pinDate = pinKey || '';
    st.sideDate = pinKey || '';
    /* 无指定日期时用 'latest' 作为哨兵：空字符串会和未加载态 quoteDate==='' 撞车，
       导致 ensureSideData 直接早退、不拉最新榜单，侧栏热度永远显示「—」。 */
    st.sideQuoteKey = st.pinDate ? normDateKey(st.pinDate) : 'latest';
    st.minHover = -1;
    st.minReq++;
    st.opened = true;
    /* 日 K 还没回来之前 pinDate 可能落在周末（比如周六打开高频页传今天），
       先别启动侧栏分时/热度请求，等落到真实交易日再统一拉，避免一批 1 秒级的空日期请求把界面拖卡。 */
    st.sideReady = false;
    st.reqId++;
    var myReq = st.reqId;

    /* 名次列表：切换时沿用上一只的榜单，避免每切一次都重拉 */
    if (!opt.keepNav || !st.nav || !st.nav.length) {
      st.nav = null;
      if (opt.rank && opt.rank.list && opt.rank.list.length) {
        st.nav = opt.rank.list;
      } else {
        var seq = ++rankSeq;
        fetchRankList().then(function (list) {
          if (seq !== rankSeq || !st.opened) return;
          if (list) { st.nav = list; syncNav(); }
        });
      }
    }
    syncNav();

    var sameName = !st.name || st.name === code;
    dom.name.textContent = sameName ? code : st.name;
    dom.code.textContent = sameName ? '' : code;
    dom.meta.innerHTML = '<span>加载中…</span>';
    dom.legend.innerHTML = '';
    dom.stat.innerHTML = '';
    /* 均线/量均读数是在图表层（fk-ma-ov / fk-vma-ov）里；换股票时先清掉上一只的数值，
       否则加载期间还挂着上一只股票的 MA，看起来像数据串了 */
    if (dom.maOv) dom.maOv.innerHTML = '';
    if (dom.vmaOv) dom.vmaOv.innerHTML = '';
    dom.chart.style.cursor = 'crosshair';
    clearChartGraphics();
    if (!dom.chart.querySelector('.fk-empty')) {
      dom.chart.insertAdjacentHTML('beforeend', '<div class="fk-empty">加载中…</div>');
    } else {
      dom.chart.querySelector('.fk-empty').textContent = '加载中…';
    }
    dom.cursor.style.display = 'none';
    dom.mask.classList.add('fk-show');
    document.body.classList.add('fk-open');
    setHostLayer(true);

    try {
      var items = await fetchCandles(code);
      if (myReq !== st.reqId) return;
      st.items = items;
      st.range = null;
      if (!applySavedRange()) { resetView(false); syncRangeBtns(); }
      /* 指定日期：把那天放到视窗最右端（右边不再露出之后的历史 K 线），
         并让它成为信息条/状态行的当前根。指定日不是交易日（周末/节假日）或当天 K 线
         还没出时，落到之前最近的一根交易日 K，同时把 pinDate 改成实际落到的交易日，
         分时/上一名下一名才不会去查一个没有数据的日子。 */
      var pinIdx = -1;
      st.pinned = -1;
      if (pinKey) {
        for (var pi = items.length - 1; pi >= 0; pi--) { if (dayKeyOf(items[pi].t) === pinKey) { pinIdx = pi; break; } }
        if (pinIdx < 0) {
          for (var pj = items.length - 1; pj >= 0; pj--) { if (dayKeyOf(items[pj].t) < pinKey) { pinIdx = pj; break; } }
        }
        if (pinIdx >= 0) {
          /* 视窗根数最多铺到目标日为止（新股/早期日期也保证目标日是最右端一根） */
          var pinLen = Math.min(Math.max(1, st.view.len || 1), pinIdx + 1);
          st.view = { start: pinIdx - pinLen + 1, len: pinLen };
          syncRangeBtns();
          st.hover = pinIdx;
          st.pinned = pinIdx;
          st.pinDate = dayKeyOf(items[pinIdx].t);
        }
      }
      /* 左侧分时预览跟随实际落到的那一天（周末/节假日会回落到之前最近交易日） */
      var sideDk = st.pinDate || latestDayKey();
      if (sideDk !== st.sideDate) {
        st.sideDate = sideDk;
        st.sideOld = false;
      }
      var quoteDk = st.pinDate ? normDateKey(st.pinDate) : 'latest';
      if (quoteDk !== (st.sideQuoteKey || '') || st.quoteDate !== quoteDk) {
        st.sideQuoteKey = quoteDk;
        if (st.quoteDate !== quoteDk) { st.quoteMap = null; st.quoteDate = ''; st.quoteAt = 0; }
        st.sideOld = false;
      }
      st.sideReady = true;
      renderSide();
      ensureSideData();
      var minDk = st.pinDate || pinKey || latestDayKey();
      if (st.mode === 'min') {
        /* 周末/节假日打开时「今天」没有分钟数据，回落到最新一根 K 线的交易日 */
        loadMinute(minDk);
      } else {
        draw();
        if (pinIdx >= 0) renderMeta(pinIdx);
        /* 后台预取实际交易日的分时：用户点「分时」时直接出图，不用再等一次往返 */
        (function () {
          var warmKey = minDk;
          fetchMinute(code, warmKey).then(function (j) {
            if (myReq !== st.reqId) return;
            if (st.min && st.min.ok) return;   /* 用户已经自己拉过了 */
            st.min = withOpenAnchor(j);
            st.minDate = warmKey;
          }).catch(function () {});
        })();
        /* 涨停状态数据（首封时间/炸板次数）异步补上，不挡出图 */
        loadLimitMap().then(function () {
          if (myReq !== st.reqId) return;
          renderStat(st.hover >= 0 && st.hover < st.items.length ? st.hover : st.items.length - 1);
        });
      }
    } catch (err) {
      if (myReq !== st.reqId) return;
      dom.meta.innerHTML = '';
      dom.stat.innerHTML = '';
      var emsg = (err && err.message) || '加载失败';
      var e2 = dom.chart.querySelector('.fk-empty');
      if (!e2) { dom.chart.insertAdjacentHTML('beforeend', '<div class="fk-empty"></div>'); e2 = dom.chart.querySelector('.fk-empty'); }
      e2.innerHTML = '<div class="fk-err"><span>' + esc(emsg) + '</span><button type="button" class="fk-retry">重试</button></div>';
    }
  }

  var hostLayerOn = false;
  /* iframe 页面的弹窗原本在父文档导航条(z-index:30)下面。这里只把当前 iframe 层级临时抬到导航条之上，
     让弹窗自身遮罩盖住导航条；不改父文档 body 的类、不隐藏导航条、不触发它重排或重建毛玻璃层。 */
  function setHostLayer(open) {
    var want = !!open;
    if (hostLayerOn === want) return;
    hostLayerOn = want;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ fnKlineLayer: want }, '*');
      }
    } catch (e) {}
  }

  function close() {
    if (!dom.mask) return;
    dom.mask.classList.remove('fk-show');
    if (dom.card) dom.card.classList.remove('fk-side-open');
    document.body.classList.remove('fk-open');
    setHostLayer(false);
    st.opened = false;
    st.reqId++;
  }

  window.FuyaoKline = { open: open, close: close, version: '1.0' };
})();

