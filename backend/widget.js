(function () {
  var VER = 5;
  if (window.__kdCtl && typeof window.__kdCtl.destroy === 'function') {
    try { window.__kdCtl.destroy(); } catch (e) {}
  }

  var W = 12;
  var wrap = null;
  var eqBox = null;
  var bars = [];
  var langBtn = null;
  var micBtn = null;
  var targetBars = new Array(W).fill(0);
  var shownBars = new Array(W).fill(0);
  var rafId = null;
  var destroyed = false;
  var lastBeat = Date.now();
  var queue = [];
  var prevRecording = false;
  var isLiveRec = false;
  var lastLangLabel = '';
  var lastStateLabel = '';

  var basePrefix = '';
  var lastTailLen = 0;
  var lastTailPiece = null;
  var suppressUntilNextRec = false;

  var CSS = [
    '#kimi-dictate-w{display:inline-flex;align-items:center;gap:6px;height:32px;margin-left:4px;font-family:var(--font-ui,-apple-system,"Segoe UI",sans-serif);user-select:none;vertical-align:middle;}',
    '#kimi-dictate-w .kd-eq{display:flex;align-items:center;justify-content:space-between;width:58px;height:32px;flex:none;}',
    '#kimi-dictate-w .kd-bar{display:block;width:3px;height:3px;border-radius:2px;background:var(--color-line-strong,rgba(128,128,128,.45));transition:background-color 180ms ease;flex:none;}',
    '#kimi-dictate-w.live .kd-bar{background:#2b6de8;}',
    '#kimi-dictate-w .kd-lang{height:25px;padding:0 7px;border-radius:7px;border:1px solid var(--color-line,rgba(128,128,128,.25));background:transparent;color:var(--color-text-muted,#8b949e);font:600 11px/1 var(--font-ui,sans-serif);cursor:pointer;outline:none;flex:none;}',
    '#kimi-dictate-w .kd-lang:hover{background:var(--color-hover,rgba(128,128,128,.12));color:var(--color-text,#e6edf3);}',
    '#kimi-dictate-w .kd-mic{width:32px;height:32px;border-radius:50%;border:none;padding:0;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:#fff;background:#2b6de8;outline:none;flex:none;transition:transform .12s ease,background-color .15s ease,box-shadow .15s ease;}',
    '#kimi-dictate-w .kd-mic:hover{background:#1f5ad1;transform:scale(1.05);}',
    '#kimi-dictate-w .kd-mic:active{transform:scale(.96);}',
    '#kimi-dictate-w.rec .kd-mic{background:rgba(220,38,38,.15);box-shadow:0 0 0 3px rgba(220,38,38,.12);}',
    '#kimi-dictate-w.rec .kd-mic:hover{background:rgba(220,38,38,.22);}',
    '#kimi-dictate-w.err .kd-mic{background:#b45309;}'
  ].join('');

  var MIC_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11.5" rx="3" fill="currentColor" stroke="none"/><path d="M5.5 10.5a6.5 6.5 0 0 0 13 0"/><path d="M12 17v4.5"/><path d="M8.5 21.5h7"/></svg>';
  var STOP_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3" fill="#dc2626"/></svg>';

  function findCard() {
    var cards = document.querySelectorAll('.composer-card');
    var best = null, bestArea = 0;
    for (var i = 0; i < cards.length; i++) {
      var r = cards[i].getBoundingClientRect();
      if (r.width < 200 || r.height < 40 || r.bottom < 0 || r.top > window.innerHeight) continue;
      var area = r.width * r.height;
      if (area > bestArea) { bestArea = area; best = cards[i]; }
    }
    return best;
  }

  function findEditor() {
    var card = wrap ? wrap.closest('.composer-card') : null;
    if (!card) card = findCard();
    if (!card) return null;
    var eds = card.querySelectorAll('div.ProseMirror[contenteditable="true"]');
    for (var i = 0; i < eds.length; i++) {
      if (eds[i].getBoundingClientRect().width > 50) return eds[i];
    }
    return eds[0] || null;
  }

  function combinePrefix(base, tail) {
    base = base || '';
    tail = tail || '';
    if (!base) return tail;
    if (!tail) return base;
    var last = base.slice(-1);
    var first = tail.charAt(0);
    var sep = (/\s/.test(last) || /\s/.test(first)) ? '' : ' ';
    return base + sep + tail;
  }

  function pointAtCharOffset(root, pos) {
    if (pos <= 0) return { node: root, offset: 0 };
    var total = root.textContent.length;
    if (pos >= total) return { node: root, offset: root.childNodes.length };
    var tw = document.createTreeWalker(root, 4, null, false);
    var n = tw.nextNode();
    var acc = 0;
    while (n) {
      var len = n.nodeValue.length;
      if (acc + len >= pos) return { node: n, offset: pos - acc };
      acc += len;
      n = tw.nextNode();
    }
    return { node: root, offset: root.childNodes.length };
  }

  function replaceTail(baseLen, tailPiece) {
    var ed = findEditor();
    if (!ed) return false;
    var txt = ed.textContent;
    var startChar = Math.min(Math.max(0, baseLen), txt.length);
    var endChar = Math.min(txt.length, startChar + lastTailLen);
    if (txt.slice(startChar, endChar) === tailPiece) return true;
    try {
      if (document.activeElement !== ed) ed.focus();
      var sp = pointAtCharOffset(ed, startChar);
      var ep = pointAtCharOffset(ed, endChar);
      var range = document.createRange();
      range.setStart(sp.node, sp.offset);
      range.setEnd(ep.node, ep.offset);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, tailPiece);
      return true;
    } catch (e) {
      return false;
    }
  }

  function triggerExternalClear() {
    if (suppressUntilNextRec) return;
    suppressUntilNextRec = true;
    queue.push({ type: 'externalClear' });
  }

  function onDocClick(ev) {
    if (!isLiveRec || suppressUntilNextRec) return;
    var t = ev.target;
    if (!t || typeof t.closest !== 'function') return;
    var b = t.closest('button.send');
    if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return;
    if (wrap && b.closest('.composer-card') !== wrap.closest('.composer-card')) return;
    triggerExternalClear();
  }

  function onDocKeydown(ev) {
    if (!isLiveRec || suppressUntilNextRec) return;
    if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.isComposing) return;
    var ed = findEditor();
    if (!ed || !(ev.target === ed || (ev.target && ed.contains(ev.target)))) return;
    window.setTimeout(function () {
      if (destroyed || !isLiveRec || suppressUntilNextRec) return;
      var nowEd = findEditor();
      if (nowEd && nowEd.textContent.trim().length === 0) triggerExternalClear();
    }, 60);
  }

  function ensureBuilt() {
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'kimi-dictate-w';

      var style = document.createElement('style');
      style.textContent = CSS;
      wrap.appendChild(style);

      eqBox = document.createElement('span');
      eqBox.className = 'kd-eq';
      bars = [];
      for (var i = 0; i < W; i++) {
        var b = document.createElement('i');
        b.className = 'kd-bar';
        eqBox.appendChild(b);
        bars.push(b);
      }

      langBtn = document.createElement('button');
      langBtn.type = 'button';
      langBtn.className = 'kd-lang';
      langBtn.textContent = 'RU+EN';
      langBtn.title = 'Язык распознавания: русский и английский (нажмите, чтобы сменить)';
      langBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        queue.push({ type: 'cycleLang' });
      });

      micBtn = document.createElement('button');
      micBtn.type = 'button';
      micBtn.className = 'kd-mic';
      micBtn.innerHTML = MIC_SVG;
      micBtn.title = 'Начать диктовку';
      micBtn.setAttribute('aria-label', 'Диктовка');
      micBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        queue.push({ type: 'toggle' });
      });

      wrap.appendChild(eqBox);
      wrap.appendChild(langBtn);
      wrap.appendChild(micBtn);
    }

    var card = findCard();
    var left = card && card.querySelector('.toolbar-left');
    if (left) {
      if (wrap.parentElement !== left || !wrap.isConnected) left.appendChild(wrap);
      wrap.style.display = 'inline-flex';
    } else {
      wrap.style.display = 'none';
    }
  }

  function startRaf() {
    if (rafId !== null || destroyed) return;
    var step = function () {
      rafId = null;
      if (destroyed) return;
      var maxDiff = 0;
      for (var i = 0; i < W; i++) {
        var diff = targetBars[i] - shownBars[i];
        shownBars[i] += diff * (Math.abs(diff) > 0.25 ? 0.55 : 0.35);
        if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
        var h = Math.max(3, Math.min(26, Math.round(shownBars[i] * 26)));
        if (bars[i]) bars[i].style.height = h + 'px';
      }
      var isRec = wrap && wrap.classList.contains('rec');
      if (isRec || maxDiff > 0.006) rafId = window.requestAnimationFrame(step);
      else for (var j = 0; j < W; j++) if (bars[j]) bars[j].style.height = '3px';
    };
    rafId = window.requestAnimationFrame(step);
  }

  function tick(s) {
    if (destroyed || !s) return { actions: [], mounted: false };
    lastBeat = Date.now();
    ensureBuilt();

    var langMap = { ru_en: ['RU+EN', 'Русский и английский'], ru: ['RU', 'Только русский'], en: ['EN', 'Только английский'] };
    var li = langMap[s.lang] || langMap.ru_en;
    if (li[0] !== lastLangLabel) {
      lastLangLabel = li[0];
      if (langBtn) {
        langBtn.textContent = li[0];
        langBtn.title = 'Язык распознавания: ' + li[1] + ' (нажмите, чтобы сменить)';
      }
    }

    var rec = s.recording === true;
    isLiveRec = rec;

    if (rec && !prevRecording) {
      suppressUntilNextRec = false;
      var edStart = findEditor();
      basePrefix = edStart ? edStart.textContent : '';
      lastTailLen = 0;
      lastTailPiece = null;
    }

    if (wrap) {
      wrap.classList.toggle('rec', rec);
      wrap.classList.toggle('live', rec);
      wrap.classList.toggle('err', !!s.error && !rec);
    }

    var label = rec ? 'rec' : (s.error ? 'err' : (s.ready === false ? 'loading' : 'idle'));
    if (label !== lastStateLabel) {
      lastStateLabel = label;
      if (micBtn) {
        micBtn.innerHTML = rec ? STOP_SVG : MIC_SVG;
        micBtn.title = rec ? 'Остановить диктовку' : (s.error ? String(s.error) : 'Начать диктовку');
      }
    }

    var text = typeof s.text === 'string' ? s.text : '';
    if (rec) {
      if (!suppressUntilNextRec) {
        if (lastTailPiece && lastTailPiece.length > 0) {
          var edNow = findEditor();
          if (edNow && edNow.textContent.trim().length === 0) triggerExternalClear();
        }
        if (!suppressUntilNextRec) {
          var full = combinePrefix(basePrefix, text);
          var tailPart = full.slice(Math.min(basePrefix.length, full.length));
          if ((text.length > 0 || lastTailLen > 0) && replaceTail(basePrefix.length, tailPart)) {
            lastTailLen = tailPart.length;
            lastTailPiece = tailPart;
          }
        }
      }
    } else if (prevRecording) {
      if (!suppressUntilNextRec && text.length > 0) {
        var fullEnd = combinePrefix(basePrefix, text);
        var tailEnd = fullEnd.slice(Math.min(basePrefix.length, fullEnd.length));
        if (replaceTail(basePrefix.length, tailEnd)) {
          lastTailLen = tailEnd.length;
          lastTailPiece = tailEnd;
        }
      }
      lastTailPiece = null;
    }
    prevRecording = rec;

    var nextTargets = new Array(W).fill(0);
    if (rec && Array.isArray(s.levels) && s.levels.length >= W) {
      for (var i = 0; i < W; i++) {
        var idx = Math.min(s.levels.length - 1, Math.floor((i * s.levels.length) / W + 1));
        nextTargets[i] = Math.max(0, Math.min(1, Number(s.levels[idx]) || 0));
      }
    }
    targetBars = nextTargets;
    startRaf();

    return { actions: queue.splice(0, queue.length), mounted: !!(wrap && wrap.isConnected && wrap.style.display !== 'none') };
  }

  document.addEventListener('click', onDocClick, false);
  document.addEventListener('keydown', onDocKeydown, false);

  function destroy() {
    destroyed = true;
    if (rafId !== null) {
      try { window.cancelAnimationFrame(rafId); } catch (e) {}
      rafId = null;
    }
    clearInterval(watchdog);
    document.removeEventListener('click', onDocClick, false);
    document.removeEventListener('keydown', onDocKeydown, false);
    if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
    wrap = null;
    if (window.__kdCtl && window.__kdCtl.ver === VER) delete window.__kdCtl;
  }

  var watchdog = setInterval(function () {
    if (Date.now() - lastBeat > 12000) destroy();
  }, 1000);

  window.__kdCtl = { ver: VER, ready: true, tick: tick, destroy: destroy, mount: ensureBuilt };
  ensureBuilt();
  return { ok: true, mounted: !!(wrap && wrap.isConnected) };
})()
