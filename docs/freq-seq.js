/* 名次序列横向浏览：唯一偏移状态 + GPU transform。
   每行 .freq-seq 只做裁剪窗口，内部 .freq-seq-in 用 translate3d 平移；
   不写滚动位置、不产生滚动事件/滚动回声，拖动与滚轮每帧最多写一轮 transform。
   鼠标/笔/触摸统一走 Pointer Events（触摸纵向滑动交给 touch-action:pan-y）。
   freq 页仅 Shift+滚轮或横向触控板转横向；trend 页普通滚轮也可转横向。 */
(function () {
  'use strict';
  var active = null;
  var winBound = false;

  function clampX(v, max) {
    if (v < 0) return 0;
    if (v > max) return max;
    return v;
  }

  function elList(box, st) {
    var first = box.querySelector('.freq-seq');
    if (!first) {
      st.els = [];
      st.x = 0;
      st.max = null;
      st.applied = 0;
      return st.els;
    }
    if (!st.els.length || st.els[0] !== first) {
      st.els = Array.prototype.slice.call(box.querySelectorAll('.freq-seq'));
      st.x = 0;
      st.max = null;
      st.applied = 0;
    }
    return st.els;
  }

  function maxOf(box, st) {
    var els = elList(box, st);
    if (st.max == null) {
      var seq = els[0];
      var tr = seq && seq.firstElementChild;
      if (!tr) {
        st.max = 0;
        return 0;
      }
      var cs = window.getComputedStyle(seq);
      var pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      st.max = Math.max(0, tr.offsetWidth + pad - seq.clientWidth);
    }
    return st.max;
  }

  function apply(st, x) {
    var max = st.max == null ? 0 : st.max;
    x = clampX(x, max);
    st.x = x;
    var tx = Math.round(x);
    if (st.applied === tx) return;
    st.applied = tx;
    var els = st.els;
    var tf = 'translate3d(' + (-tx) + 'px,0,0)';
    for (var i = 0; i < els.length; i++) {
      var tr = els[i].firstElementChild;
      if (tr) tr.style.transform = tf;
    }
  }

  function onMove(e) {
    if (!active || e.pointerId !== active.id) return;
    var dx = e.clientX - active.x0;
    var dy = e.clientY - active.y0;
    if (!active.moved) {
      if (Math.abs(dx) < 4) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.5) return;   /* 竖向手势不抢 */
      active.moved = true;
      active.box.classList.add('freq-seq-dragging');
      try { active.seq.setPointerCapture(e.pointerId); } catch (err) {}
    }
    active.dx = dx;
    if (active.raf) return;
    var d = active;
    d.raf = requestAnimationFrame(function () {
      d.raf = 0;
      if (active !== d) return;
      apply(d.st, d.base - d.dx);
    });
  }

  function endDrag(e) {
    if (!active) return;
    if (e && e.pointerId !== undefined && e.pointerId !== active.id) return;
    var d = active;
    if (d.raf) cancelAnimationFrame(d.raf);
    active = null;
    d.box.classList.remove('freq-seq-dragging');
    try {
      if (d.seq.hasPointerCapture && d.seq.hasPointerCapture(d.id)) d.seq.releasePointerCapture(d.id);
    } catch (err) {}
    if (!d.moved) return;
    apply(d.st, d.base - d.dx);
    d.st.skipClick = true;
    clearTimeout(d.st.skipTimer);
    d.st.skipTimer = setTimeout(function () { d.st.skipClick = false; }, 120);
  }

  function bindWindow() {
    if (winBound) return;
    winBound = true;
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
  }

  function bind(box, mode) {
    if (!box) return;
    var st = box._freqSeq;
    if (st) {
      elList(box, st);
      return;
    }
    bindWindow();
    st = box._freqSeq = {
      els: [], x: 0, max: null, applied: 0,
      wheelMode: mode === 'always' ? 'always' : 'shift',
      pending: 0, wheelRaf: 0, skipClick: false, skipTimer: 0
    };
    elList(box, st);

    box.addEventListener('click', function (e) {
      if (!st.skipClick) return;
      st.skipClick = false;
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    }, true);

    box.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      var seq = e.target && e.target.closest && e.target.closest('.freq-seq');
      if (!seq) return;
      if (active) return;
      var max = maxOf(box, st);
      if (max <= 1) return;
      active = {
        box: box, st: st, seq: seq, id: e.pointerId, pointerType: e.pointerType,
        x0: e.clientX, y0: e.clientY, base: st.x, dx: 0, moved: false, raf: 0
      };
    });

    box.addEventListener('wheel', function (e) {
      var seq = e.target && e.target.closest && e.target.closest('.freq-seq');
      if (!seq) return;
      var max = maxOf(box, st);
      if (max <= 1) return;
      var dx = e.deltaX || 0;
      var dy = e.deltaY || 0;
      var delta = 0;
      if (Math.abs(dx) > Math.abs(dy)) delta = dx;
      else if (st.wheelMode === 'always' || e.shiftKey) delta = dy;
      else return;
      if (!delta) return;
      if (e.cancelable) e.preventDefault();
      st.pending += delta;
      if (st.wheelRaf) return;
      st.wheelRaf = requestAnimationFrame(function () {
        st.wheelRaf = 0;
        var d = st.pending;
        st.pending = 0;
        if (d) apply(st, st.x + d);
      });
    }, { passive: false });

    window.addEventListener('resize', function () {
      var cur = box._freqSeq;
      if (!cur) return;
      cur.max = null;
      if (!elList(box, cur).length) return;
      var m = maxOf(box, cur);
      apply(cur, Math.min(cur.x, m));
    });
  }

  window.FreqSeq = {
    bind: bind,
    setX: function (box, x) {
      var st = box && box._freqSeq;
      if (!st || !elList(box, st).length) return;
      if (st.max == null) maxOf(box, st);
      apply(st, Number(x) || 0);
    }
  };
})();