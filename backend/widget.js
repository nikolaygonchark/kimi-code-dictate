(function () {
  var VER = 6;
  if (window.__kdCtl && typeof window.__kdCtl.destroy === 'function') {
    try { window.__kdCtl.destroy(); } catch (e) {}
  }
  var prevPop = document.getElementById('kimi-dictate-pop');
  if (prevPop && prevPop.parentNode) prevPop.parentNode.removeChild(prevPop);

  var CATALOG = Array.isArray(window.__kdCatalog) ? window.__kdCatalog : [];
  var byCode = new Map();
  for (var ci = 0; ci < CATALOG.length; ci++) byCode.set(CATALOG[ci].code, CATALOG[ci]);

  var W = 12;
  var wrap = null;
  var eqBox = null;
  var bars = [];
  var langBtn = null;
  var langTextEl = null;
  var micBtn = null;

  var pop = null;
  var searchInput = null;
  var plusBtn = null;
  var secLabel = null;
  var secRight = null;
  var listEl = null;
  var footEl = null;

  var popOpen = false;
  var popMode = 'my';
  var highlight = 0;
  var currentLang = 'ru_en';
  var optimisticCode = null;
  var optimisticAt = 0;
  var pendingSelectCode = null;
  var lastRenderSig = '';
  var visibleCodes = [];
  var latestPayload = null;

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
    '#kimi-dictate-w .kd-lang{height:28px;padding:0 8px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--color-text,#e6edf3);font:500 12px/1 var(--font-ui,sans-serif);cursor:pointer;outline:none;flex:none;display:inline-flex;align-items:center;gap:4px;transition:background-color .12s ease;}',
    '#kimi-dictate-w .kd-lang:hover{background:var(--color-hover,rgba(128,128,128,.12));}',
    '#kimi-dictate-w .kd-lang.open{background:var(--color-selected,rgba(128,128,128,.16));}',
    '#kimi-dictate-w .kd-lang .kd-chev{opacity:.6;display:inline-flex;transition:transform .15s ease;}',
    '#kimi-dictate-w .kd-lang.open .kd-chev{transform:rotate(180deg);}',
    '#kimi-dictate-w .kd-mic{width:32px;height:32px;border-radius:50%;border:none;padding:0;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:#fff;background:#2b6de8;outline:none;flex:none;transition:transform .12s ease,background-color .15s ease,box-shadow .15s ease;}',
    '#kimi-dictate-w .kd-mic:hover{background:#1f5ad1;transform:scale(1.05);}',
    '#kimi-dictate-w .kd-mic:active{transform:scale(.96);}',
    '#kimi-dictate-w.rec .kd-mic{background:rgba(220,38,38,.15);box-shadow:0 0 0 3px rgba(220,38,38,.12);}',
    '#kimi-dictate-w.rec .kd-mic:hover{background:rgba(220,38,38,.22);}',
    '#kimi-dictate-w.err .kd-mic{background:#b45309;}',
    '#kimi-dictate-pop{position:fixed;z-index:2147483000;width:300px;display:flex;flex-direction:column;overflow:hidden;border-radius:var(--radius-lg,12px);border:1px solid var(--color-line,rgba(128,128,128,.2));background:var(--color-surface-raised,var(--color-surface,#292929));color:var(--color-text,#e6edf3);font-family:var(--font-ui,-apple-system,"Segoe UI",sans-serif);font-size:13px;box-shadow:var(--shadow-lg,0 12px 32px rgba(0,0,0,.3));user-select:none;}',
    '#kimi-dictate-pop *{box-sizing:border-box;}',
    '#kimi-dictate-pop .kd-top{display:flex;align-items:center;gap:8px;padding:10px 10px 6px;}',
    '#kimi-dictate-pop .kd-search{flex:1;min-width:0;height:32px;padding:0 10px;border-radius:var(--radius-md,8px);border:1px solid transparent;background:var(--color-fill-1,rgba(128,128,128,.08));color:var(--color-text,inherit);font:400 13px var(--font-ui,sans-serif);outline:none;transition:border-color .12s ease,background-color .12s ease;}',
    '#kimi-dictate-pop .kd-search:focus{border-color:var(--color-line-strong,rgba(128,128,128,.35));background:var(--color-fill-1,rgba(128,128,128,.1));}',
    '#kimi-dictate-pop .kd-search::placeholder{color:var(--color-text-faint,rgba(128,128,128,.5));}',
    '#kimi-dictate-pop .kd-plus{width:32px;height:32px;flex:none;border-radius:var(--radius-md,8px);border:none;background:transparent;color:var(--color-text-muted,inherit);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;transition:background-color .12s ease,color .12s ease;}',
    '#kimi-dictate-pop .kd-plus:hover{background:var(--color-hover,rgba(128,128,128,.1));color:var(--color-text);}',
    '#kimi-dictate-pop .kd-plus.active{background:var(--color-selected,rgba(37,99,235,.2));color:var(--color-accent,#1a88ff);}',
    '#kimi-dictate-pop .kd-plus svg{transition:transform .15s ease;}',
    '#kimi-dictate-pop .kd-plus.active svg{transform:rotate(45deg);}',
    '#kimi-dictate-pop .kd-sec{display:flex;align-items:center;justify-content:space-between;padding:4px 12px 6px;font-size:11.5px;color:var(--color-text-muted,inherit);opacity:.85;}',
    '#kimi-dictate-pop .kd-list{overflow-y:auto;padding:0 6px 6px;}',
    '#kimi-dictate-pop .kd-list::-webkit-scrollbar{width:6px;}',
    '#kimi-dictate-pop .kd-list::-webkit-scrollbar-thumb{background:var(--color-fill-2,rgba(128,128,128,.2));border-radius:3px;}',
    '#kimi-dictate-pop .kd-row{position:relative;display:flex;align-items:center;gap:8px;min-height:34px;padding:6px 8px;border-radius:8px;cursor:pointer;}',
    '#kimi-dictate-pop .kd-row:hover{background:var(--color-hover,rgba(128,128,128,.1));}',
    '#kimi-dictate-pop .kd-row.sel{background:var(--color-selected,rgba(128,128,128,.14));}',
    '#kimi-dictate-pop .kd-row.hi{outline:1px solid var(--color-line,rgba(128,128,128,.25));}',
    '#kimi-dictate-pop .kd-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px;}',
    '#kimi-dictate-pop .kd-sub{color:var(--color-text-muted,inherit);opacity:.7;font-size:11px;line-height:14px;flex:none;}',
    '#kimi-dictate-pop .kd-check{color:var(--color-accent,#1a88ff);display:inline-flex;flex:none;}',
    '#kimi-dictate-pop .kd-dl{display:inline-flex;align-items:center;gap:4px;color:var(--color-text-muted,inherit);font-size:11px;flex:none;}',
    '#kimi-dictate-pop .kd-pct{color:var(--color-accent,#1a88ff);font-size:11.5px;font-weight:600;flex:none;}',
    '#kimi-dictate-pop .kd-err{font-size:11px;color:#ef4444;flex:none;}',
    '#kimi-dictate-pop .kd-prog{position:absolute;left:8px;right:8px;bottom:1px;height:2px;border-radius:1px;background:var(--color-accent,#1a88ff);transition:width .2s linear;}',
    '#kimi-dictate-pop .kd-empty{padding:18px 12px;text-align:center;color:var(--color-text-muted,inherit);font-size:12px;}',
    '#kimi-dictate-pop .kd-foot{border-top:1px solid var(--color-line,rgba(128,128,128,.14));padding:7px 12px;font-size:11px;line-height:15px;color:var(--color-text-muted,inherit);min-height:28px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}'
  ].join('');

  var MIC_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11.5" rx="3" fill="currentColor" stroke="none"/><path d="M5.5 10.5a6.5 6.5 0 0 0 13 0"/><path d="M12 17v4.5"/><path d="M8.5 21.5h7"/></svg>';
  var STOP_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3" fill="#dc2626"/></svg>';
  var CHEV_SVG = '<span class="kd-chev"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>';
  var PLUS_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
  var CHECK_SVG = '<span class="kd-check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg></span>';
  var DL_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14"/></svg>';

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

  function ensurePop() {
    if (pop) return;
    pop = document.createElement('div');
    pop.id = 'kimi-dictate-pop';
    pop.style.display = 'none';

    var style = document.createElement('style');
    style.textContent = CSS;
    pop.appendChild(style);

    var top = document.createElement('div');
    top.className = 'kd-top';
    searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'kd-search';
    searchInput.placeholder = 'Поиск языка…';
    searchInput.setAttribute('autocomplete', 'off');
    searchInput.spellcheck = false;

    plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = 'kd-plus';
    plusBtn.title = 'Добавить язык из каталога TinyASR';
    plusBtn.innerHTML = PLUS_SVG;

    top.appendChild(searchInput);
    top.appendChild(plusBtn);

    var sec = document.createElement('div');
    sec.className = 'kd-sec';
    secLabel = document.createElement('span');
    secLabel.textContent = 'Мои языки';
    secRight = document.createElement('span');
    sec.appendChild(secLabel);
    sec.appendChild(secRight);

    listEl = document.createElement('div');
    listEl.className = 'kd-list';

    footEl = document.createElement('div');
    footEl.className = 'kd-foot';

    pop.appendChild(top);
    pop.appendChild(sec);
    pop.appendChild(listEl);
    pop.appendChild(footEl);
    document.body.appendChild(pop);

    searchInput.addEventListener('input', function () {
      highlight = 0;
      lastRenderSig = '';
      renderList();
      positionPop();
    });

    searchInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        ev.stopPropagation();
        if (visibleCodes.length > 0) { highlight = (highlight + 1) % visibleCodes.length; lastRenderSig = ''; renderList(); }
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        ev.stopPropagation();
        if (visibleCodes.length > 0) { highlight = (highlight - 1 + visibleCodes.length) % visibleCodes.length; lastRenderSig = ''; renderList(); }
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        var code = visibleCodes[highlight];
        var it = code ? byCode.get(code) : null;
        if (it) chooseLang(it);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closePop();
      }
    });

    plusBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      popMode = popMode === 'my' ? 'catalog' : 'my';
      plusBtn.classList.toggle('active', popMode === 'catalog');
      highlight = 0;
      lastRenderSig = '';
      renderList();
      positionPop();
      searchInput.focus();
    });
  }

  function isItemInstalled(it, installedArr) {
    if (!it) return false;
    if (it.builtin) return true;
    return Array.isArray(installedArr) && installedArr.indexOf(it.pack) !== -1;
  }

  function computeVisibleItems(s) {
    var q = searchInput ? searchInput.value.trim().toLowerCase() : '';
    if (q) {
      return CATALOG.filter(function (it) {
        return it.nameRu.toLowerCase().indexOf(q) !== -1
          || it.nameEn.toLowerCase().indexOf(q) !== -1
          || it.code.toLowerCase().indexOf(q) !== -1
          || it.short.toLowerCase().indexOf(q) !== -1;
      });
    }
    if (popMode === 'catalog') {
      var rest = CATALOG.filter(function (it) { return it.code !== 'ru_en'; });
      rest.sort(function (a, b) { return a.nameRu.localeCompare(b.nameRu, 'ru'); });
      return rest;
    }
    var my = Array.isArray(s.myCodes) ? s.myCodes : ['ru_en', 'ru', 'en'];
    var list = [];
    if (byCode.has('ru_en')) list.push(byCode.get('ru_en'));
    for (var i = 0; i < my.length; i++) {
      if (my[i] === 'ru_en') continue;
      if (byCode.has(my[i])) list.push(byCode.get(my[i]));
    }
    if (list.length <= 1) {
      var common = ['ru', 'en'];
      for (var j = 0; j < common.length; j++) if (byCode.has(common[j])) list.push(byCode.get(common[j]));
    }
    return list;
  }

  function renderList() {
    if (!pop || !popOpen) return;
    var s = latestPayload || { myCodes: ['ru_en', 'ru', 'en'], installedPacks: [], downloads: {} };
    var items = computeVisibleItems(s);
    visibleCodes = items.map(function (it) { return it.code; });
    if (highlight >= items.length) highlight = items.length > 0 ? items.length - 1 : 0;

    var dls = s.downloads || {};
    var sigParts = [popMode, searchInput ? searchInput.value : '', s.lang, highlight, (s.installedPacks || []).join(','), (s.myCodes || []).join(',')];
    for (var k in dls) sigParts.push(k + ':' + dls[k].status + ':' + (dls[k].pct || 0));
    var sig = sigParts.join('|');
    if (sig === lastRenderSig) return;
    lastRenderSig = sig;

    secLabel.textContent = (searchInput && searchInput.value.trim()) ? 'Результаты поиска' : (popMode === 'catalog' ? 'Каталог TinyASR · все языки' : 'Мои языки');
    secRight.textContent = popMode === 'catalog' ? 'нажмите, чтобы скачать/выбрать' : '';
    if (popMode === 'my') plusBtn.title = 'Добавить язык из каталога TinyASR';
    else plusBtn.title = 'Вернуться к моим языкам';

    var oldScroll = listEl.scrollTop;
    listEl.replaceChildren();

    if (items.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'kd-empty';
      empty.textContent = 'Ничего не найдено';
      listEl.appendChild(empty);
    }

    items.forEach(function (it, idx) {
      var row = document.createElement('div');
      row.className = 'kd-row' + (it.code === currentLang ? ' sel' : '') + (idx === highlight ? ' hi' : '');
      row.dataset.code = it.code;

      var name = document.createElement('span');
      name.className = 'kd-name';
      name.textContent = it.nameRu;
      row.appendChild(name);

      var d = dls[it.pack];
      if (d && d.status === 'downloading') {
        var pct = document.createElement('span');
        pct.className = 'kd-pct';
        pct.textContent = d.pct !== null && d.pct !== undefined ? d.pct + '%' : '…';
        row.appendChild(pct);
        var bar = document.createElement('div');
        bar.className = 'kd-prog';
        bar.style.width = (d.pct !== null && d.pct !== undefined ? d.pct : 10) + '%';
        row.appendChild(bar);
      } else if (d && d.status === 'error') {
        var err = document.createElement('span');
        err.className = 'kd-err';
        err.textContent = 'Ошибка · повтор';
        row.appendChild(err);
      } else if (it.code === currentLang) {
        var ck = document.createElement('span');
        ck.innerHTML = CHECK_SVG;
        row.appendChild(ck);
      } else if (!isItemInstalled(it, s.installedPacks)) {
        var dl = document.createElement('span');
        dl.className = 'kd-dl';
        dl.innerHTML = DL_SVG;
        dl.appendChild(document.createTextNode(it.packSizeMb ? Math.round(it.packSizeMb) + ' МБ' : ''));
        row.appendChild(dl);
      } else {
        var sub = document.createElement('span');
        sub.className = 'kd-sub';
        sub.textContent = it.code;
        row.appendChild(sub);
      }

      row.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        chooseLang(it);
      });
      listEl.appendChild(row);
    });

    listEl.scrollTop = oldScroll;
    var hiRow = listEl.querySelectorAll('.kd-row')[highlight];
    if (hiRow && (searchInput && document.activeElement === searchInput)) {
      var rTop = hiRow.offsetTop - listEl.offsetTop;
      if (rTop < listEl.scrollTop) listEl.scrollTop = rTop;
      else if (rTop + hiRow.offsetHeight > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = rTop + hiRow.offsetHeight - listEl.clientHeight;
    }

    var foot = '';
    if (s.packLoading) foot = 'Загружаю модель в память…';
    else {
      for (var pk in dls) {
        if (dls[pk] && dls[pk].status === 'downloading') { foot = 'Скачиваю модель TinyASR…'; break; }
        if (dls[pk] && dls[pk].status === 'error') { foot = 'Ошибка скачивания: ' + (dls[pk].error || ''); break; }
      }
    }
    footEl.textContent = foot || 'Распознавание локально · модели tinyasr';
  }

  function positionPop() {
    if (!popOpen || !pop || !langBtn) return;
    var r = langBtn.getBoundingClientRect();
    var above = r.top - 12;
    var below = window.innerHeight - r.bottom - 12;
    var maxBox = Math.min(380, above >= 210 || above >= below ? above : below);
    var w = 300;
    var left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left));
    pop.style.left = Math.round(left) + 'px';
    if (above >= 210 || above >= below) {
      pop.style.top = 'auto';
      pop.style.bottom = Math.round(window.innerHeight - r.top + 6) + 'px';
    } else {
      pop.style.bottom = 'auto';
      pop.style.top = Math.round(r.bottom + 6) + 'px';
    }
    listEl.style.maxHeight = Math.max(90, Math.round(maxBox - 122)) + 'px';
  }

  function openPop() {
    ensurePop();
    popOpen = true;
    popMode = 'my';
    highlight = 0;
    if (searchInput) searchInput.value = '';
    if (plusBtn) plusBtn.classList.remove('active');
    lastRenderSig = '';
    if (wrap) langBtn.classList.add('open');
    pop.style.display = 'flex';
    renderList();
    positionPop();
    try { searchInput.focus(); } catch (e) {}
  }

  function closePop() {
    if (!popOpen) return;
    popOpen = false;
    if (langBtn) langBtn.classList.remove('open');
    if (pop) pop.style.display = 'none';
  }

  function chooseLang(it) {
    if (!it) return;
    var s = latestPayload || {};
    optimisticCode = it.code;
    optimisticAt = Date.now();
    lastLangLabel = '';
    if (isItemInstalled(it, s.installedPacks)) {
      closePop();
      pendingSelectCode = null;
    } else {
      pendingSelectCode = it.code;
    }
    queue.push({ type: 'selectLang', code: it.code });
    lastRenderSig = '';
    renderList();
  }

  function onDocPointerDown(ev) {
    if (!popOpen || !pop) return;
    var t = ev.target;
    if (!t) return;
    if (pop.contains(t)) return;
    if (langBtn && langBtn.contains(t)) return;
    closePop();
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
    if (ev.key === 'Escape' && popOpen) {
      closePop();
      return;
    }
    if (!isLiveRec || suppressUntilNextRec) return;
    if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.isComposing) return;
    if (popOpen && pop && pop.contains(ev.target)) return;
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
      langTextEl = document.createElement('span');
      langTextEl.textContent = 'RU+EN';
      langBtn.appendChild(langTextEl);
      langBtn.insertAdjacentHTML('beforeend', CHEV_SVG);
      langBtn.title = 'Язык распознавания: Авто RU+EN (нажмите, чтобы выбрать)';
      langBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (popOpen) closePop();
        else openPop();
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
      if (popOpen) closePop();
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
    latestPayload = s;
    ensureBuilt();

    if (typeof s.lang === 'string') currentLang = s.lang;
    if (optimisticCode && (s.lang === optimisticCode || Date.now() - optimisticAt > 4000)) optimisticCode = null;
    var shownCode = optimisticCode || currentLang;

    var item = byCode.get(shownCode);
    var shortLabel = item ? item.short : String(shownCode).toUpperCase().slice(0, 4);
    var fullName = item ? item.nameRu : shownCode;
    var keyLang = shortLabel + '|' + fullName;
    if (keyLang !== lastLangLabel && langTextEl) {
      lastLangLabel = keyLang;
      langTextEl.textContent = shortLabel;
      langBtn.title = 'Язык распознавания: ' + fullName + ' (нажмите, чтобы выбрать)';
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

    if (pendingSelectCode && s.lang === pendingSelectCode) {
      pendingSelectCode = null;
      closePop();
    }

    if (popOpen) {
      if (!pop) ensurePop();
      renderList();
      positionPop();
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

  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('click', onDocClick, false);
  document.addEventListener('keydown', onDocKeydown, false);

  function destroy() {
    destroyed = true;
    closePop();
    if (rafId !== null) {
      try { window.cancelAnimationFrame(rafId); } catch (e) {}
      rafId = null;
    }
    clearInterval(watchdog);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('click', onDocClick, false);
    document.removeEventListener('keydown', onDocKeydown, false);
    if (pop && pop.parentNode) pop.parentNode.removeChild(pop);
    pop = null;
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
