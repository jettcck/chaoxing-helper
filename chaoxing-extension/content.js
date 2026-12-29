(function () {
  'use strict';

  /* ================= 配置与状态 ================= */

  var SETTINGS_KEY = 'cx_settings';
  var CACHE_KEY = 'cx_answer_cache';
  var MAX_AI_PER_QUESTION = 3;
  var MAX_CACHE_ENTRIES = 1500;
  var BATCH_AI_SIZE = 8;

  // 默认值统一来自 shared.js（manifest 里先于本脚本注入），避免两份 DEFAULTS 漂移
  var SHARED = (typeof window !== 'undefined' && window.CX_DEFAULTS) || null;
  var SCRIPT_VERSION = '1.15.2';
  var DEFAULTS = SHARED ? SHARED.DEFAULTS : {
    schemaVersion: 2,
    autoPlay: true, mute: true, speed: 1, autoNext: true, autoAnswer: true,
    useAI: true, batchAI: true, useBank: false, retry: 2, skipDialog: true, fillInputs: true,
    autoSubmitInlineQuiz: true, autoSubmitPage: false, submitGap: 3
  };
  var migrateSettings = SHARED ? SHARED.migrate : function (s) { return Object.assign({}, DEFAULTS, s || {}); };

  var settings = Object.assign({}, DEFAULTS);
  var bank = [];
  var cache = {};
  var cacheDirty = false;
  var bankTried = false;

  var state = { answered: 0, lastAction: '等待启动', lastError: '', speed: 0, hasVideo: false, aiCalls: 0, cacheHits: 0 };
  var answering = false;
  var lastAnswerAt = 0;
  var pageSubmitDone = false;
  var nextWatchTimer = null;
  var seenVideos = new WeakSet();
  var rootStates = new WeakMap();
  var lastDialogActionAt = 0;
  var lastAdvanceAt = 0;
  var lastAskAt = 0;
  var lastChapterKey = '';
  var chapterGeneration = 0;
  var nextRequestPending = false;
  var videoStates = new WeakMap();
  var blankChapter = { since: 0, button: null, advanced: false, status: '' };
  var BLANK_CHAPTER_WAIT_MS = 8000;
  var READING_WAIT_MS = 30000;
  var READING_SETTLE_MS = 8000;
  var remoteContent = new WeakMap();
  var contentIds = new WeakMap();
  var nextContentId = 0;
  var frameReading = {};
  var submitClickedAt = 0;   // 点击"提交"的时刻（0=尚未提交）；提交与下一节必须隔开，等平台记上"已完成"

  /* ================= 引入模块化纯函数工具 ================= */

  var TEXT_UTILS = (typeof window !== 'undefined' && window.CX_TEXT_UTILS) ||
    (typeof require === 'function' ? require('./modules/text_utils.js') : null);
  var PROMPT_MOD = (typeof window !== 'undefined' && window.CX_PROMPT) ||
    (typeof require === 'function' ? require('./modules/prompt.js') : null);

  var norm = TEXT_UTILS.norm;
  var tokensOf = TEXT_UTILS.tokensOf;
  var letterAt = TEXT_UTILS.letterAt;
  var cleanStem = TEXT_UTILS.cleanStem;
  var validStem = TEXT_UTILS.validStem;
  var richText = TEXT_UTILS.richText;
  var collectImageUrls = function (el) { return TEXT_UTILS.collectImageUrls(el, EDITOR_CHROME); };
  var stripOptionPrefix = TEXT_UTILS.stripOptionPrefix;
  var sameLetters = TEXT_UTILS.sameLetters;
  var lookupBank = TEXT_UTILS.lookupBank;

  var isHardQuestion = PROMPT_MOD.isHardQuestion || function () { return false; };
  var buildPrompt = PROMPT_MOD.buildPrompt;
  var parseModelAnswer = PROMPT_MOD.parseModelAnswer;
  var buildBatchPrompt = PROMPT_MOD.buildBatchPrompt;
  var parseBatchAnswer = PROMPT_MOD.parseBatchAnswer;
  var resolveIndexes = PROMPT_MOD.resolveIndexes;
  var indexesFromAnswer = PROMPT_MOD.indexesFromAnswer;

  /* ================= DOM 基础工具 ================= */

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    // 用元素自己所属窗口的 getComputedStyle（跨同源 iframe 时全局那个不适用）
    var win = (el.ownerDocument && el.ownerDocument.defaultView) ||
      (typeof window !== 'undefined' ? window : null);
    if (!win || !win.getComputedStyle) return true;
    var st = win.getComputedStyle(el);
    if (!st) return true;
    return st.visibility !== 'hidden' && st.display !== 'none';
  }

  function isTopFrame() {
    try { return window.top === window; } catch (e) { return false; }
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function videos() {
    return Array.prototype.slice.call(document.querySelectorAll('video'));
  }

  function playbackMedia() {
    return Array.prototype.slice.call(document.querySelectorAll('video, audio'));
  }

  function hasVisibleAudio() {
    return playbackMedia().some(function (v) { return v.tagName === 'AUDIO' && !v.hidden && visible(v); });
  }

  function textOf(el) {
    return ((el && (el.innerText || el.value)) || '').replace(/\s+/g, '');
  }

  /* ================= 视频控制 ================= */

  function applySpeed() {
    var vs = playbackMedia();
    for (var i = 0; i < vs.length; i++) {
      var v = vs[i];
      // 刷课要的是"播完就下一节"，视频若带 loop 会永远播不到结尾，ended 事件永不触发
      if (v.loop) { try { v.loop = false; } catch (e) { /* ignore */ } }
      if (Math.abs(v.playbackRate - settings.speed) > 0.001) {
        try { v.playbackRate = settings.speed; } catch (e) { /* 播放器就绪前可能失败 */ }
      }
      if (settings.mute && !v.muted) v.muted = true;
    }
    if (vs.length) state.speed = vs[0].playbackRate;
  }

  function videoComplete(v) {
    return v.ended || (isFinite(v.duration) && v.duration > 0 &&
      v.currentTime > 0 && v.currentTime >= v.duration - 0.05);
  }

  function videoState(v) {
    var source = v.currentSrc || v.src || '';
    var st = videoStates.get(v);
    if (!st || st.source !== source) {
      st = { source: source, endedAt: 0, advanced: false };
      videoStates.set(v, st);
    }
    if (!videoComplete(v)) { st.endedAt = 0; st.advanced = false; }
    return st;
  }

  function videoSummary() {
    return playbackMedia().map(function (v, i) {
      var st = videoStates.get(v);
      var duration = isFinite(v.duration) ? Math.round(v.duration) : '?';
      var progress = isFinite(v.currentTime) ? Math.round(v.currentTime) : 0;
      return (v.tagName === 'AUDIO' ? '音频 ' : '') + '#' + (i + 1) + ' ' + progress + '/' + duration + '秒 ' +
        (!visible(v) ? '隐藏' : videoComplete(v) ? '已结束' : v.paused ? '已暂停' : '播放中') +
        (st && st.advanced ? '（已触发下一节）' : '');
    }).join('；') || '无视频';
  }

  function bindVideo(v) {
    if (seenVideos.has(v)) return;
    seenVideos.add(v);
    v.addEventListener('ended', function () {
      if (!settings.autoNext) return;
      checkChapterChange();
      var generation = chapterGeneration;
      var st = videoState(v);
      if (!st.endedAt) st.endedAt = Date.now();
      setTimeout(function () {
        checkChapterChange();
        if (generation === chapterGeneration && videoState(v) === st) checkVideoEnded(playbackMedia());
      }, 1200);
    });
    v.addEventListener('ratechange', function () { state.speed = v.playbackRate; });
    v.addEventListener('play', function () { state.hasVideo = true; });
    v.addEventListener('loadedmetadata', function () { videoStates.delete(v); });
    v.addEventListener('emptied', function () { videoStates.delete(v); });
  }

  /** 事件和轮询共用每个视频的结束状态；入口晚出现时继续尝试，成功后停止。
      同页有多个可见视频时等全部播完，隐藏占位播放器不参与。 */
  function checkVideoEnded(vs) {
    if (!settings.autoNext) return false;
    var active = vs.filter(function (v) { return visible(v) && (v.duration > 0 || v.ended); });
    if (!active.length) return false;
    var records = active.map(videoState);
    if (!active.every(videoComplete) || records.every(function (st) { return st.advanced; })) return false;
    records.forEach(function (st) { if (!st.endedAt) st.endedAt = Date.now(); });
    if (records.some(function (st) { return Date.now() - st.endedAt < 1200; })) return false;
    var generation = chapterGeneration;
    function advanced() {
      if (generation !== chapterGeneration) return;
      active.forEach(function (v, i) {
        if (videoState(v) === records[i]) records[i].advanced = true;
      });
    }
    // 本页有题时沿用提交确认与冷却链路，不能由视频结束直接越过。
    if (findQuestionGroups().length > 0 || submitClickedAt) {
      state.lastAction = '视频已播完，等待本页题目/提交状态确认后再下一节';
      return ensureAdvance(advanced);
    }
    if (!advanceAllowed(4000) || nextRequestPending) return false;
    if (clickNextChapter()) { advanced(); return true; }
    askOtherFramesForNext(advanced);
    return false;
  }

  var IDLE_SUBFRAME_INTERVAL_MS = 10000;
  var lastIdleTickAt = 0;

  /** 判断当前是否为与课程媒体/题目/阅读文档无关的辅助空子帧（降频休眠，减少后台 CPU 占用） */
  function isIdleSubframe() {
    if (isTopFrame()) return false;
    var href = '';
    try { href = String(location.href || ''); } catch (e) { href = ''; }
    if (/\/(?:ananas|knowledge\/cards|studentstudy|studentwork|mycourse|work|quiz|exam|video|audio|pdf|ppt|doc|document|read|reader)(?:[/?#]|$)/i.test(href)) {
      return false;
    }
    try {
      if (document.querySelector('video, audio, ' + QUESTION_SELECTOR + ', ' + READER_SURFACE)) return false;
    } catch (e) { /* ignore */ }
    return true;
  }

  function tick() {
    if (isIdleSubframe()) {
      if (Date.now() - lastIdleTickAt < IDLE_SUBFRAME_INTERVAL_MS) return;
      lastIdleTickAt = Date.now();
    }
    checkChapterChange();
    var vs = playbackMedia();
    vs.forEach(bindVideo);
    state.hasVideo = videos().length > 0;
    applySpeed();
    if (settings.autoPlay) {
      vs.forEach(function (v) {
        if (v.paused && !videoComplete(v)) {
          try {
            var p = v.play();
            if (p && p.catch) p.catch(function () { /* 自动播放策略拦截，忽略 */ });
          } catch (e) { state.lastError = '视频播放失败：' + String(e.message || e); }
        }
      });
    }
    skipDialogs();
    if (settings.autoAnswer && needsWork()) answerQuiz(false);
    else if (settings.autoSubmitPage) autoSubmitTick();
    checkVideoEnded(vs);
    ensureAdvance();
    checkContentChapter();
    if (!isIdleSubframe()) reportState();
  }

  /* ================= 阅读 / 图文 / 文档章节 ================= */

  var READING_DONE_TEXTS = ['完成阅读', '标记已读', '确认已读', '我已阅读', '阅读完成'];
  var READER_URL = /\/ananas\/modules\/(?:pdf|ppt|doc|document|read|reader|book|image)\//i;

  function contentId(el) {
    if (!contentIds.has(el)) contentIds.set(el, ++nextContentId);
    return contentIds.get(el);
  }

  function isReaderControl(el) {
    return (el.tagName === 'SELECT' || (el.tagName === 'INPUT' && /^(text|number|range)$/.test(el.type))) &&
      (/\/(?:pdf|ppt|doc|document|read|reader)\//i.test(el.ownerDocument.URL) || el.closest('[role="toolbar"]')) &&
      /页码|缩放|page|zoom/i.test(el.id + ' ' + el.name + ' ' + el.getAttribute('aria-label') + ' ' + el.title + ' ' + el.placeholder);
  }

  var READER_SURFACE = '#viewerContainer, .pdfViewer, [data-page-number], [data-page-index]';
  var READER_TOOLBAR = '[role="toolbar"], #toolbarContainer, #toolbarViewer, .toolbar, .pdf-toolbar';

  function documentSurface(doc) {
    return READER_URL.test(doc.URL) || !!doc.querySelector(READER_SURFACE);
  }

  /** 不可直接读取的学习通 iframe 由其内容脚本检查，未响应时继续等待。
      缓存绑定 iframe、地址和章节代数，旧页面的异步响应不能放行新章节。 */
  function inspectRemoteContent(frame) {
    var src = frame.src || '';
    var record = remoteContent.get(frame);
    if (!record || record.src !== src) {
      record = { src: src, at: 0, pending: false, info: null, serial: 0 };
      remoteContent.set(frame, record);
      frame.addEventListener('load', function () {
        if (remoteContent.get(frame) !== record) return;
        record.serial += 1; record.info = null; record.pending = false; record.at = 0;
      });
    }
    if (!record.pending && Date.now() - record.at >= 2000) {
      record.pending = true;
      record.at = Date.now();
      var generation = chapterGeneration;
      var serial = ++record.serial;
      var timeout = setTimeout(function () {
        if (record.serial === serial) { record.pending = false; record.info = null; }
      }, 3500);
      try {
        chrome.runtime.sendMessage({ type: 'GET_FRAME_CONTENT', url: src, parentUrl: frame.ownerDocument.URL }, function (resp) {
          clearTimeout(timeout);
          if (generation !== chapterGeneration || remoteContent.get(frame) !== record || frame.src !== src || record.serial !== serial) return;
          record.pending = false;
          record.info = !chrome.runtime.lastError && resp && resp.ok ? resp.content : null;
          record.receivedAt = Date.now();
        });
      } catch (e) { clearTimeout(timeout); record.pending = false; record.info = null; }
    }
    return record.info && Date.now() - record.receivedAt < 5000 ? record.info : null;
  }

  /** 排除课程目录和导航；同源 iframe 递归检查，跨域帧仅使用后台定向检查结果。 */
  function inspectChapterContent(next) {
    var ignored = Array.prototype.slice.call(document.querySelectorAll('nav, aside, header, footer, [role="tree"]'));
    var titles = [];
    function titleKey(text) { return norm(String(text || '').replace(/^\s*\d+(?:\.\d+)*\s*/, '')); }
    // 用目录的搜索框和标签识别侧栏，不把目录、任务图标或章节标题当作正文。
    Array.prototype.forEach.call(document.querySelectorAll('input[type="search"], input[placeholder*="搜索"]'), function (input) {
      for (var p = input.parentElement; p && p !== document.body; p = p.parentElement) {
        var t = p.textContent || '';
        if (t.indexOf('目录') !== -1 && /讨论|笔记/.test(t) && (!next || !p.contains(next))) {
          ignored.push(p);
          Array.prototype.forEach.call(p.querySelectorAll('a, li, span, div'), function (el) {
            var label = (el.textContent || '').trim();
            if (label && label.length <= 160) titles.push(titleKey(label));
          });
          break;
        }
      }
    });
    var scope = document.body;
    for (var parent = next && next.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.querySelector('h1, h2, h3, [role="heading"]')) { scope = parent; break; }
    }
    // studentstudy 的课程正文在 cards 帧；搜索/笔记等课程外壳不参与完成判断。
    var courseRoots = [];
    if (/\/mycourse\/studentstudy(?:[/?#]|$)/i.test(document.URL)) {
      var chapter = chapterIdOf(document.URL);
      courseRoots = Array.prototype.filter.call(document.querySelectorAll('iframe'), function (frame) {
        var src = frame.src || '';
        var id = src.match(/[?&]knowledgeid=([^&#]+)/i);
        if (!/\/(?:mooc-ans\/)?knowledge\/cards(?:[/?#]|$)/i.test(src) || (id && chapter && id[1] !== chapter)) return false;
        for (var p = frame; p; p = p.parentElement) {
          var st = p.ownerDocument.defaultView.getComputedStyle(p);
          if (p.hidden || st.display === 'none' || st.visibility === 'hidden') return false;
        }
        return true;
      });
    }
    var shellTexts = ['上一节', '下一节', '上一章', '下一章', '返回课程', '章节详情',
      '目录', '讨论', '笔记', '标注', '任务点已完成', '写笔记'].concat(READING_DONE_TEXTS).map(norm);
    var info = { reason: '', kind: 'empty', signature: '', identity: '', scrollers: [], finishButtons: [], remoteReady: true,
      pendingResources: 0, failedResources: 0, resourceStatus: '', readerDocuments: 0 };
    var fingerprint = 2166136261;
    var identity = [];
    var contentCount = 0;
    function mix(text) {
      text = String(text || '');
      for (var i = 0; i < text.length; i++) fingerprint = Math.imul(fingerprint ^ text.charCodeAt(i), 16777619);
    }
    function passive(kind, key) {
      contentCount += 1;
      if (kind === 'document' || info.kind === 'empty') info.kind = kind;
      mix(key);
    }
    function addScroller(el, always, reader) {
      if (!el || info.scrollers.indexOf(el) !== -1 || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 4) return;
      var win = el.ownerDocument.defaultView;
      var st = win && win.getComputedStyle(el);
      if (always || (st && /auto|scroll/.test(st.overflowY + ' ' + st.overflow)) ||
          (st && /hidden/.test(st.overflowY + ' ' + st.overflow) && (reader || el.querySelector(READER_SURFACE + ', canvas, img')))) {
        info.scrollers.push(el);
      }
    }
    function addDocument(doc) {
      mix('doc:' + contentId(doc) + ':' + doc.URL);
      identity.push(contentId(doc) + ':' + doc.URL);
      if (documentSurface(doc)) info.readerDocuments += 1;
      addScroller(doc.scrollingElement, true);
      addScroller(doc.documentElement, true);
      addScroller(doc.body, true);
    }
    function walk(el, depth, reader) {
      if (!el || info.reason) return;
      if (el.nodeType === 3) {
        var text = norm(el.nodeValue);
        if (text && shellTexts.indexOf(text) === -1 && titles.indexOf(titleKey(el.nodeValue)) === -1 &&
            !/^(已阅读|阅读时长|剩余时间|学习时长)\d/.test(text)) {
          passive('reading', text.length + ':' + text.slice(0, 2000));
        }
        return;
      }
      if (el.nodeType !== 1 || ignored.indexOf(el) !== -1) return;
      if (el.ownerDocument !== document && el.matches('nav, aside, header, footer, [role="tree"]')) return;
      var win = el.ownerDocument.defaultView;
      var style = win && win.getComputedStyle(el);
      if (el.hidden || (style && (style.display === 'none' || style.visibility === 'hidden'))) return;
      // 阅读器搜索、页码、缩放及装饰图标不属于正文或作答。
      if (reader && el.matches(READER_TOOLBAR) && !el.querySelector('.TiMu, .ans-videoquiz, .exam-question, input[type="radio"], input[type="checkbox"], textarea, [contenteditable="true"]')) return;
      if (el.matches('[aria-busy="true"], [role="progressbar"][aria-valuenow="0"]') ||
          /^(加载中|正在加载|内容加载中|请稍候|请稍等)[.。…]*$/.test((el.textContent || '').trim())) {
        info.reason = '等待课程内容加载'; return;
      }
      if (el.matches('.TiMu, .Zy_TItle, .ans-videoquiz, .videoquiz, .exam-question, .question, .q-item, .subject')) {
        info.reason = '等待题目完成，使用答题流程'; return;
      }
      if (/^(VIDEO|AUDIO)$/.test(el.tagName)) {
        if (!visible(el)) return;
        info.reason = '等待音视频完成，使用播放流程'; return;
      }
      var label = (el.textContent || el.value || '').replace(/\s+/g, '');
      if (READING_DONE_TEXTS.indexOf(label) !== -1 && visible(el) && navigationEnabled(el)) {
        info.finishButtons.push({ el: el, idx: READING_DONE_TEXTS.indexOf(label), len: label.length });
      }
      if (/^(SCRIPT|STYLE|NOSCRIPT|H1|H2|H3|H4|H5|H6|BUTTON)$/.test(el.tagName) || el.getAttribute('role') === 'heading') return;
      addScroller(el, false, reader);
      if (/^(IMG|CANVAS|OBJECT|EMBED)$/.test(el.tagName)) {
        if (el.tagName === 'IMG') {
          var source = el.currentSrc || el.getAttribute('src') || '';
          var lazySource = el.getAttribute('data-src') || el.getAttribute('data-original') || el.getAttribute('data-lazy-src') || '';
          if ((source || lazySource || el.getAttribute('srcset')) && (!source || !el.complete)) {
            info.pendingResources += 1;
            info.resourceStatus = '等待阅读图片加载';
          } else if (source && el.complete && el.naturalWidth === 0) {
            info.failedResources += 1;
            info.resourceStatus = '阅读图片加载失败，等待重新加载';
          }
        }
        passive('document', el.tagName + ':' + (el.currentSrc || el.src || el.data || '') + ':' + el.width + ':' + el.height);
        return;
      }
      if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.getAttribute('contenteditable') === 'true') {
        // 文档工具栏页码/缩放控件不属于作答；其它输入仍等待用户交互。
        if (!isReaderControl(el)) info.reason = '章节包含待完成的交互内容';
        return;
      }
      if (el.tagName === 'IFRAME') {
        mix('frame:' + contentId(el) + ':' + (el.src || ''));
        identity.push('frame:' + contentId(el) + ':' + (el.src || ''));
        try {
          var doc = el.contentDocument;
          var src = el.getAttribute('src') || '';
          if (!doc) {
            var remote = inspectRemoteContent(el);
            if (!remote || remote.reason) { info.reason = remote && remote.reason || '等待课程 iframe 加载/脚本响应'; return; }
            mix(remote.signature);
            identity.push(remote.identity || remote.signature);
            if (remote.documentMode) info.readerDocuments += 1;
            if (remote.kind !== 'empty') passive(remote.kind, 'remote');
            info.remoteReady = info.remoteReady && remote.ready === true;
            return;
          }
          if (!doc.body || doc.readyState !== 'complete' || depth >= 8 ||
              (src && src !== 'about:blank' && doc.URL === 'about:blank')) {
            info.reason = '等待课程 iframe 加载'; return;
          }
          if (/\/(?:video|audio|work|quiz|exam)\//i.test(doc.URL)) { info.reason = '等待音视频或题目加载'; return; }
          addDocument(doc);
          var before = contentCount;
          walk(doc.body, depth + 1, documentSurface(doc));
          if (!info.reason && READER_URL.test(doc.URL) && contentCount === before && !info.finishButtons.length) {
            info.reason = '等待阅读/文档正文渲染';
          }
        } catch (e) { info.reason = '等待课程 iframe 加载'; }
        return;
      }
      if (el.tagName === 'INPUT') {
        if (!/^(button|submit|hidden)$/.test(el.type) && !isReaderControl(el)) {
          info.reason = '章节包含待完成的交互内容：input[' + el.type + ']' + (el.id ? '#' + el.id : '') + (el.name ? '[name=' + el.name + ']' : '');
        }
        return;
      }
      Array.prototype.forEach.call(el.childNodes, function (node) { walk(node, depth, reader); });
    }
    if (document.readyState !== 'complete' || !scope) info.reason = '等待课程页面加载';
    else if (/\/(?:video|audio|work|quiz|exam)\//i.test(document.URL)) info.reason = '等待音视频或题目完成';
    else {
      addDocument(document);
      if (courseRoots.length) courseRoots.forEach(function (frame) {
        for (var p = frame.parentElement; p && p !== document.body; p = p.parentElement) addScroller(p, false, false);
        walk(frame, 0, false);
      });
      else walk(scope, 0, documentSurface(document));
    }
    if (!info.reason && info.kind === 'empty' && info.finishButtons.length) passive('reading', 'reading-confirmation');
    if (!info.reason && info.kind === 'empty' && READER_URL.test(document.URL)) info.reason = '等待阅读/文档正文渲染';
    info.signature = info.kind + ':' + (fingerprint >>> 0);
    info.identity = identity.join('|');
    return info;
  }

  /** 每次仅滚动约一屏，覆盖正文和 iframe 内可滚动容器，留出底部记录时间。 */
  function chapterContentSummary(info) {
    return '滚动容器 ' + info.scrollers.length + ' 个' + (info.scrollers.length ? '：' + info.scrollers.slice(0, 4).map(function (el) {
      return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ' ' + Math.round(el.scrollTop) + '/' + Math.max(0, Math.round(el.scrollHeight - el.clientHeight));
    }).join('；') : '') + '｜待加载图片 ' + info.pendingResources + '｜失败图片 ' + info.failedResources;
  }

  function browseChapterContent(info, progress, scroll) {
    var reader = info.readerDocuments > 0 && info.kind === 'document';
    var key = reader ? info.identity : info.signature;
    if (progress.key !== key || !progress.since) {
      progress.key = key;
      progress.since = Date.now();
      progress.bottomAt = 0;
      progress.finishAt = 0;
      progress.finishButton = null;
      progress.stableAt = Date.now();
    }
    if (progress.signature !== info.signature) { progress.signature = info.signature; progress.stableAt = Date.now(); progress.bottomAt = 0; }
    var elapsed = Date.now() - progress.since;
    var bottom = info.remoteReady;
    info.scrollers.forEach(function (el) {
      var end = Math.max(0, el.scrollHeight - el.clientHeight);
      if (scroll && elapsed >= BLANK_CHAPTER_WAIT_MS && el.scrollTop < end - 4) {
        var before = el.scrollTop;
        el.scrollTop = Math.min(end, el.scrollTop + Math.max(300, el.clientHeight * 0.85));
        if (el.scrollTop <= before + 1 && typeof el.scrollTo === 'function') {
          el.scrollTo({ top: Math.min(end, before + Math.max(300, el.clientHeight * 0.85)), behavior: 'instant' });
        }
        var win = el.ownerDocument.defaultView;
        if (win) el.dispatchEvent(new win.Event('scroll', { bubbles: true }));
      }
      // 懒加载可能在 scroll 回调里增加正文高度，必须重新取底部。
      end = Math.max(0, el.scrollHeight - el.clientHeight);
      if (el.scrollTop < end - 4) bottom = false;
    });
    if (!bottom) progress.bottomAt = 0;
    else if (!progress.bottomAt) progress.bottomAt = Date.now();
    var wait = info.kind === 'empty' ? BLANK_CHAPTER_WAIT_MS : READING_WAIT_MS;
    var remaining = Math.max(0, wait - elapsed, info.kind === 'empty' ? 0 : READING_SETTLE_MS - (Date.now() - (progress.bottomAt || Date.now())));
    if (reader) remaining = Math.max(remaining, READING_SETTLE_MS - (Date.now() - progress.stableAt));
    if (info.pendingResources || info.failedResources) {
      progress.bottomAt = 0;
      return { ready: false, remaining: remaining, bottom: false, resourceStatus: info.resourceStatus };
    }
    if (!bottom || remaining > 0) return { ready: false, remaining: remaining, bottom: bottom };
    var finish = pickInnermost(info.finishButtons);
    if (scroll && finish && !progress.finishAt) {
      finish.click();
      progress.finishButton = finish;
      progress.finishAt = Date.now();
    }
    if (progress.finishAt && Date.now() - progress.finishAt < READING_SETTLE_MS) {
      return { ready: false, remaining: READING_SETTLE_MS - (Date.now() - progress.finishAt), confirming: true, bottom: true };
    }
    return { ready: true, remaining: 0, bottom: true };
  }

  function contentSnapshot() {
    if (!settings.autoNext) return { reason: '自动下一节已关闭', ready: false };
    var info = inspectChapterContent(null);
    if (info.reason) { frameReading = {}; return { reason: info.reason, ready: false }; }
    var browsing = browseChapterContent(info, frameReading, true);
    return { reason: '', kind: info.kind, signature: info.signature, identity: info.identity,
      documentMode: info.readerDocuments > 0, ready: browsing.ready };
  }

  /** 只有课程顶层执行跳节；阅读子帧只检查和滚动，避免跨帧重复翻页。 */
  function checkContentChapter() {
    if (!settings.autoNext || !isTopFrame() ||
        !/\/mycourse\/studentstudy(?:[/?#]|$)/i.test(location.href) || !chapterIdOf(location.href)) {
      blankChapter.since = 0; blankChapter.key = ''; blankChapter.status = ''; return false;
    }
    // 测验提交仍走原来的确认链路。
    if (submitClickedAt || pageSubmitDone || resultsDetected()) return false;
    if (blankChapter.advanced) return false;
    var next = findNextButton() || findNextChapterLink(false);
    // 有些阅读模板要滚动或确认后才启用下一节，浏览不能依赖按钮已经可点。
    var info = inspectChapterContent(next);
    if (info.reason) {
      blankChapter.since = 0; blankChapter.key = ''; blankChapter.status = info.reason; return false;
    }
    var browsing = browseChapterContent(info, blankChapter, true);
    blankChapter.details = chapterContentSummary(info);
    var label = info.kind === 'empty' ? '正文为空，等待加载' : info.kind === 'document' ? '图文/文档浏览' : '阅读正文浏览';
    if (!browsing.ready) {
      blankChapter.status = browsing.resourceStatus ? label + '：滚动并' + browsing.resourceStatus : browsing.confirming ? '已点击完成阅读，等待页面记录' :
        label + '：' + (!browsing.bottom ? '滚动正文/等待资料帧浏览完成' : '还需 ' + Math.ceil(browsing.remaining / 1000) + ' 秒');
      state.lastAction = blankChapter.status; return false;
    }
    if (!next) {
      blankChapter.status = '内容浏览已结束，等待下一节入口就绪';
      state.lastAction = blankChapter.status; return false;
    }
    if (!advanceAllowed(4000) || nextRequestPending) return false;
    // 使用顶层已经确认的入口，文档播放器自己的 next/下一页不参与跳节。
    next.click();
    markAdvance(false);
    blankChapter.advanced = true;
    blankChapter.status = (info.kind === 'empty' ? '空章节' : '阅读/资料章节') + '已触发下一节';
    state.lastAction = blankChapter.status;
    return true;
  }

  function quickQuestionCount() {
    if (!document.querySelector(QUESTION_SELECTOR)) return 0;
    return findQuestionGroups().length;
  }

  /** 上报本 frame 状态，供后台挑选"有题目的 frame" */
  function reportState() {
    try {
      chrome.runtime.sendMessage({
        type: 'FRAME_STATE',
        state: {
          questions: quickQuestionCount(),
          hasVideo: videos().length > 0,
          hasAudio: hasVisibleAudio(),
          url: location.href,
          answered: state.answered,
          lastAction: state.lastAction,
          lastError: state.lastError,
          aiCalls: state.aiCalls,
          cacheHits: state.cacheHits,
          speed: state.speed,
          videoStatus: videoSummary(),
          scriptVersion: SCRIPT_VERSION,
          chapterStatus: blankChapter.status,
          documentStatus: blankChapter.details || ''
        }
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { /* 非扩展环境 */ }
  }

  /* ================= 下一节 / 弹窗 ================= */

  // 学习通底部「上一节/下一节」常是 <div class="jb_btn">下一节</div> 这类非标准按钮，
  // 不落在 a/button/.btn 上，故这里扫描更广的标签集，并用"文本精确匹配 + 取最内层"定位。
  var CLICKABLE_SELECTOR = 'a, button, span, div, li, p, strong, em, font, ' +
    'input[type="button"], input[type="submit"], [role="button"], [onclick]';

  function pickInnermost(list) {
    if (!list.length) return null;
    var leafs = list.filter(function (c) {
      return !list.some(function (o) { return o.el !== c.el && c.el.contains(o.el); });
    });
    var pool = leafs.length ? leafs : list;
    pool.sort(function (a, b) { return (a.idx - b.idx) || (a.len - b.len); });
    return pool[0].el;
  }

  /** 视频 iframe 的导航常在同源父页面，deep 时先沿父窗口向上查找。
      跨域父页面交给后台通信；顶层调用仍兼容同源子 iframe 的导航。 */
  function docsToScan(deep) {
    var docs = [];
    try { docs.push(document); } catch (e) { return docs; }
    if (!deep) return docs;
    try {
      var win = window;
      for (var depth = 0; depth < 16 && win.parent && win.parent !== win; depth++) {
        win = win.parent;
        try {
          var parentDoc = win.document;
          if (parentDoc && docs.indexOf(parentDoc) === -1) docs.push(parentDoc);
        } catch (e) { break; }
      }
    } catch (e) { /* 跨域父窗口由后台代点 */ }
    if (!isTopFrame()) return docs;
    try {
      var frames = Array.prototype.slice.call(document.querySelectorAll('iframe'));
      for (var i = 0; i < frames.length; i++) {
        try {
          var cd = frames[i].contentDocument;
          if (cd && docs.indexOf(cd) === -1) docs.push(cd);
        } catch (e) { /* 跨域，跳过 */ }
      }
    } catch (e) { /* ignore */ }
    return docs;
  }

  /** 本轮 iframe 点击锁：跨帧点击后，短时间内不再跨帧点击，避免"顶层点一次 + 子帧点一次"连跳两节。
      仅在这种特殊点击后抬升到 12s；普通本帧点击仍用 4s。 */
  var crossFrameLockUntil = 0;

  /** 当前是否允许点击"下一节/下一章"入口（含跨帧） */
  function advanceAllowed(minGapMs) {
    var gap = minGapMs == null ? 4000 : minGapMs;
    if (Date.now() < crossFrameLockUntil) return false;
    return Date.now() - lastAdvanceAt >= gap;
  }

  /** 记一次"下一节"点击。crossFrame=true 表示这次点到的是子 iframe 里的按钮 */
  function markAdvance(crossFrame) {
    lastAdvanceAt = Date.now();
    if (crossFrame) crossFrameLockUntil = Date.now() + 12000;
    return true;
  }

  function isInTopDoc(el) {
    try { return el && el.ownerDocument === document; } catch (e) { return false; }
  }

  /** 按文本找可点击元素：优先"完全等于"，其次"包含"；都取最内层，避免点到同名包裹层。
      先用 textContent 做廉价文本筛选，再对幸存者判可见（避免全量触发 reflow，页面卡顿） */
  function findClickableByText(texts, maxLen, deep, accept) {
    var docs = docsToScan(deep);
    var exact = [];
    var loose = [];
    var limit = maxLen || 12;
    docs.forEach(function (doc) {
      var els;
      try { els = doc.querySelectorAll(CLICKABLE_SELECTOR); } catch (e) { return; }
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var raw = (el.textContent || el.value || '').replace(/\s+/g, '');
        if (!raw) raw = (el.getAttribute('aria-label') || el.title || '').replace(/\s+/g, '');
        if (!raw || raw.length > limit) continue;
        var eIdx = -1, lIdx = -1;
        for (var j = 0; j < texts.length; j++) {
          if (eIdx === -1 && raw === texts[j]) eIdx = j;
          if (lIdx === -1 && raw.indexOf(texts[j]) !== -1) lIdx = j;
        }
        if (eIdx === -1 && lIdx === -1) continue;
        if (accept && !accept(el)) continue;
        if (!visible(el)) continue;
        if (eIdx !== -1) exact.push({ el: el, idx: eIdx, len: raw.length });
        else loose.push({ el: el, idx: lIdx, len: raw.length });
      }
    });
    return pickInnermost(exact) || pickInnermost(loose);
  }

  var NEXT_TEXTS = ['下一节', '下一章', '下一个', '下一任务', '下一课'];

  function navigationEnabled(el) {
    if (!el || el.disabled || el.closest('video, .video-js, .vjs-control-bar, .mejs-controls')) return false;
    // 文档/图文阅读器的翻页按钮不是课程的下一节。
    var label = (el.textContent || el.value || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.title || '');
    if (/下一页|下页|next\s*page/i.test(label) || /page[-_]?next|next[-_]?page/i.test(String(el.id || '') + ' ' + String(el.className || ''))) return false;
    for (var p = el; p && p.nodeType === 1; p = p.parentElement) {
      if (p.getAttribute('aria-disabled') === 'true' || p.hasAttribute('disabled') ||
          /(^|\s)(disabled|disable)(\s|$)/i.test(String(p.className || ''))) return false;
    }
    return true;
  }

  /** 找"下一节"入口：文本优先，其次按 class/id 含 next 的可点击元素兜底；deep 时跨同源 iframe */
  function findNextButton(deep) {
    var byText = findClickableByText(NEXT_TEXTS, 12, deep, navigationEnabled);
    if (byText) return byText;
    var docs = docsToScan(deep);
    var cands = [];
    docs.forEach(function (doc) {
      var list;
      try {
        list = Array.prototype.slice.call(
          doc.querySelectorAll('[class*="next"],[class*="Next"],[id*="next"],[id*="Next"]')
        );
      } catch (e) { return; }
      list.forEach(function (e) {
        if (!visible(e) || !navigationEnabled(e)) return;
        // 只有具备点击语义的 next 控件可作为无文本兜底，排除普通 next 容器。
        if (!e.matches('a, button, [role="button"], [onclick], input[type="button"], input[type="submit"]')) return;
        var t = textOf(e);
        if (t.length > 8) return;
        if (/上一[节章个]|prev/i.test(t + ' ' + String(e.className || '') + ' ' + String(e.id || ''))) return;
        if (/(下一|next)/i.test(t + ' ' + String(e.className || '') + ' ' + String(e.id || ''))) cands.push(e);
      });
    });
    if (!cands.length) return null;
    cands.sort(function (a, b) { return textOf(a).length - textOf(b).length; });
    return cands[0];
  }

  function isExamLink(a) {
    return /(作业|考试|测验|实验|问卷|讨论|互评)/.test(textOf(a));
  }

  function chapterIdOf(href) {
    var m = String(href || '').match(/[?&]chapterId=([^&#]+)/i);
    return m ? m[1] : '';
  }

  function findNextChapterLinkIn(doc) {
    var links = Array.prototype.slice.call(doc.querySelectorAll('a[href*="chapterId"]'))
      .filter(function (a) { return visible(a); });
    if (!links.length) return null;
    var activeIdx = -1;
    var currentId = chapterIdOf(doc.URL);
    for (var i = 0; i < links.length; i++) {
      var self = links[i];
      if (currentId && chapterIdOf(self.href) === currentId) {
        activeIdx = i;
        break;
      }
    }
    if (activeIdx === -1) {
      for (var k = 0; k < links.length; k++) {
        var el = links[k];
        var holder = el.closest('li, div, span');
        if (/^(page|step|true)$/.test(el.getAttribute('aria-current') || '') ||
            /(^|\s)(active|current|cur|on)(\s|$)/i.test(String(el.className || '')) ||
            (holder && /(^|\s)(active|current|cur|on)(\s|$)/i.test(String(holder.className || '')))) {
          activeIdx = k;
          break;
        }
      }
    }
    if (activeIdx === -1) return null;
    for (var j = activeIdx + 1; j < links.length; j++) {
      if (navigationEnabled(links[j]) && !isExamLink(links[j])) return links[j];
    }
    return null;
  }

  function findNextChapterLink(deep) {
    var docs = docsToScan(deep);
    for (var i = 0; i < docs.length; i++) {
      var link = findNextChapterLinkIn(docs[i]);
      if (link) return link;
    }
    return null;
  }

  function clickNextChapter(byUser) {
    if (!byUser && !settings.autoNext) return false;
    // 自动链路要过点击锁，避免"提交后翻页"与"视频结束翻页"同时触发连跳两节；用户手动点不拦
    if (!byUser && !advanceAllowed(2500)) {
      state.lastAction = '刚翻过一页，稍后再试下一节（防连跳）';
      return false;
    }
    var btn = findNextButton(true) ||
      findClickableByText(['继续学习', '继续课程', '进入下一章', '继续观看', '继续答题'], 8, true, navigationEnabled);
    if (btn) {
      btn.click();
      markAdvance(!isInTopDoc(btn));
      state.lastAction = '点击下一节按钮：' + textOf(btn);
      return true;
    }
    var link = findNextChapterLink(true);
    if (link) {
      link.click();
      markAdvance(!isInTopDoc(link));
      state.lastAction = '点击目录下一节';
      return true;
    }
    state.lastAction = '未找到下一节入口';
    return false;
  }

  /* ---------- 弹窗处理：提示框 / 提交确认 / "任务点未完成" ----------
     学习通在"章节还有任务点未完成"时会弹「提示：当前章节还有任务点未完成，是否去完成？」
     按钮为「去学习」「下一节」。刷课要往前走，故此类弹窗点「下一节」。
     旧逻辑只认「确定/继续/知道了」，所以卡死在这里。 */

  var DIALOG_SELECTOR = [
    '[class*="dialog"]', '[class*="Dialog"]', '[class*="popup"]', '[class*="Popup"]',
    '[class*="popBox"]', '[class*="pop-box"]', '[class*="popLayer"]',
    '[class*="confirm"]', '[class*="Confirm"]', '[class*="msgbox"]', '[class*="MsgBox"]',
    '[class*="message-box"]', '[class*="alert"]', '[class*="Alert"]',
    '[class*="layer"]', '[class*="Layer"]', '[class*="modal"]', '[class*="Modal"]',
    '[class*="tips"]', '[class*="Tips"]', '[class*="z16"]', '[class*="z17"]',
    '[class*="maskDiv"]', '[id*="dialog"]', '[id*="popup"]', '[id*="popBox"]'
  ].join(',');

  // 前进类按钮（"任务点未完成"弹窗优先点这个）
  var DIALOG_NEXT = ['下一节', '下一章', '下一任务', '下一个', '继续学习'];
  // 提交确认类
  var DIALOG_SUBMIT = ['确定提交', '确认提交', '提交', '交卷'];
  // 普通确认/关闭类
  var DIALOG_OK = ['确定', '确认', '继续', '好的', '好', '是', '我知道了', '知道了', '关闭', '完成', '返回'];
  // 绝不自动点的按钮
  var DIALOG_CANCEL = ['取消', '关闭弹窗', '放弃', '暂离', '暂时保存', '保存', '稍后', '以后再说'];

  function dialogButtonsIn(el) {
    var all = Array.prototype.slice.call(
      el.querySelectorAll('a, button, span, div, input[type="button"], input[type="submit"]')
    ).filter(function (b) {
      if (!visible(b)) return false;
      var t = textOf(b);
      return t.length >= 1 && t.length <= 8 && DIALOG_CANCEL.indexOf(t) === -1;
    });
    // 只保留"叶子"按钮，避免点到包裹层（包裹层的文本也等于按钮文本）
    return all.filter(function (b) {
      return !all.some(function (o) { return o !== b && b.contains(o); });
    });
  }

  /** 找出当前可见的弹窗容器（只保留最内层，避免父子重复） */
  function findDialogs() {
    var els = Array.prototype.slice.call(document.querySelectorAll(DIALOG_SELECTOR));
    var out = [];
    els.forEach(function (el) {
      if (!visible(el)) return;
      var t = textOf(el);
      if (!t || t.length > 200) return;
      var btns = dialogButtonsIn(el);
      if (!btns.length) return;
      out.push({ el: el, text: t, btns: btns });
    });
    return out.filter(function (d) {
      return !out.some(function (o) { return o.el !== d.el && d.el.contains(o.el); });
    });
  }

  /** 弹窗语义分类 */
  function classifyDialog(text) {
    if (/未完成|还有.{0,8}任务|任务点.{0,4}(未|没有)|请先完成|是否去完成/.test(text)) return 'incomplete';
    if (/确定.{0,4}提交|确认.{0,4}提交|提交后|交卷|提交答案/.test(text)) return 'submit';
    return 'ok';
  }

  /** 在弹窗按钮里按语义挑一个（先精确匹配，再包含匹配） */
  function pickDialogButton(btns, kind) {
    var order = kind === 'incomplete' ? DIALOG_NEXT
      : kind === 'submit' ? DIALOG_SUBMIT
      : DIALOG_OK;
    var i, j, t;
    for (i = 0; i < order.length; i++) {
      for (j = 0; j < btns.length; j++) {
        if (textOf(btns[j]) === order[i]) return btns[j];
      }
    }
    for (i = 0; i < order.length; i++) {
      for (j = 0; j < btns.length; j++) {
        t = textOf(btns[j]);
        if (t.length <= 6 && t.indexOf(order[i]) !== -1) return btns[j];
      }
    }
    return null;
  }

  function skipDialogs() {
    if (Date.now() - lastDialogActionAt < 2000) return false;
    var dialogs = findDialogs();
    for (var i = 0; i < dialogs.length; i++) {
      var d = dialogs[i];
      var kind = classifyDialog(d.text);
      var btn = null;
      if (kind === 'incomplete') {
        if (!settings.autoNext) continue;
        // 本页仍有题未答完时先不跳过，交给答题流程
        if (settings.autoAnswer && needsWork()) continue;
        // 刚提交、平台还没记上"已完成"时不要跳，否则这一节会被判未完成
        if (submitClickedAt && !submitSettled()) continue;
        // 刚翻过页就别再点：弹窗里的「下一节」和底部「下一节」是同一个动作，连点会跳两节
        if (!advanceAllowed(2500)) continue;
        btn = pickDialogButton(d.btns, 'incomplete');
        if (btn) {
          btn.click();
          markAdvance(!isInTopDoc(btn));
          lastDialogActionAt = Date.now();
          state.lastAction = '弹窗：任务点未完成 → ' + textOf(btn);
          return true;
        }
      } else if (kind === 'submit') {
        if (!settings.skipDialog) continue;
        btn = pickDialogButton(d.btns, 'submit');
        if (btn) { btn.click(); lastDialogActionAt = Date.now(); state.lastAction = '弹窗：确认提交 → ' + textOf(btn); return true; }
      } else {
        if (!settings.skipDialog) continue;
        btn = pickDialogButton(d.btns, 'ok');
        if (btn) { btn.click(); lastDialogActionAt = Date.now(); state.lastAction = '关闭弹窗：' + textOf(btn); return true; }
      }
    }
    return false;
  }

  /** 章节切换（chapterId/jobid 变化）时重置每章状态，避免"下一章后不再提交" */
  function chapterKey() {
    var href = '';
    try { href = String((typeof location !== 'undefined' && location.href) || ''); } catch (e) { href = ''; }
    if (!href) return '';
    var m = href.match(/chapterId=([^&]+)/) ||
            href.match(/[?&]jobid=([^&]+)/) ||
            href.match(/[?&]workId=([^&]+)/);
    return (m && m[1]) || href;
  }

  function checkChapterChange() {
    var k = chapterKey();
    if (!k) return;
    if (lastChapterKey && k !== lastChapterKey) {
      chapterGeneration += 1;
      blankChapter = { since: 0, button: null, advanced: false, status: '' };
      remoteContent = new WeakMap();
      frameReading = {};
      // 切章后旧播放器可能暂时仍留在 DOM，不能让它的结束状态再次翻页。
      playbackMedia().forEach(function (v) {
        var st = videoStates.get(v);
        if (st && videoComplete(v)) st.advanced = true;
      });
      nextRequestPending = false;
      pageSubmitDone = false;
      submitClickedAt = 0;
      rootStates = new WeakMap();
      lastAdvanceAt = 0;
      lastDialogActionAt = 0;
      lastAskAt = 0;
      crossFrameLockUntil = 0;   // 新章节允许立刻操作，不被上一章的跨帧锁拖住
      if (nextWatchTimer) { clearInterval(nextWatchTimer); nextWatchTimer = null; }
      state.lastAction = '检测到章节切换，状态已重置';
    }
    lastChapterKey = k;
  }

  /* ================= 题目结构解析 ================= */

  /** 学习通作业/测验页优先，其次通用结构 */
  var OPTION_SELECTORS = [
    '.Zy_ulTop li', '.Zy_ulBottom li', '.Zy_ulTop > li', '.ZY_ulTop li', '.Zy_ulTop2 li',
    '.stem_answer .clearfix', '.answerBg', '.answer_p',
    '.TiMu ul li', '.TiMu .option', '.options li', '.option', '.choices li',
    '.answerOption li', 'ul.options li', 'li.option', '.answer li', '.cy li', '.select_li', 'label'
  ];

  var STEM_SELECTORS = [
    '[data-question-stem]', '.mark_name', '.mark_title', '.newZy_TItle', '.questionStem', '.question-title',
    '.Zy_TItle .fl', '.Zy_TItle', '.TiMu_title', '.Cy_TItle', '.Cy_TItitle .clearfix',
    '.Cy_TItitle', '.qtContent', '.q-title', '.subject .title', '.stem', '.q-stem'
  ];

  function collectOptions(root) {
    var heading = root.querySelector('[data-question-stem], .mark_name, .Zy_TItle, .TiMu_title, .question-title');
    if (heading && /填空题|论述题|简答题|问答题/.test(heading.textContent || '')) return [];
    var found = null;
    for (var i = 0; i < OPTION_SELECTORS.length; i++) {
      var els = Array.prototype.slice.call(root.querySelectorAll(OPTION_SELECTORS[i]))
        .filter(function (el) {
          if (!visible(el)) return false;
          if (el.closest(EDITOR_CHROME)) return false;
          var t = String(richText(el) || '').trim();
          return t.length > 0 && t.length < 400;
        });
      if (els.length >= 2) { found = els; break; }
    }
    if (!found) return [];

    // 只保留最内层节点，避免 li / label / a 同时命中同一选项
    var uniq = [];
    found.forEach(function (el) { if (uniq.indexOf(el) === -1) uniq.push(el); });
    var leaves = uniq.filter(function (el) {
      return !uniq.some(function (o) { return o !== el && el.contains(o); });
    });

    var list = [];
    leaves.forEach(function (el, idx) {
      var rawText = String(richText(el) || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      var parsed = stripOptionPrefix(rawText);
      var expected = letterAt(idx);
      // 兜底：形如 "A1840年"（字母与正文之间无分隔符），仅当字母与位置一致时才剥离，避免误伤 "A股市场"
      if (!parsed.letter && expected && rawText.length > 1 && rawText.charAt(0).toUpperCase() === expected) {
        parsed = { letter: expected, text: rawText.slice(1).replace(/^[\s、．.,，:：)）】\]]+/, '').trim() };
      }
      var input = el.querySelector('input[type="radio"], input[type="checkbox"]');
      var dataLetter = '';
      if (el.getAttribute) {
        dataLetter = String(el.getAttribute('data') || el.getAttribute('data-value') || el.getAttribute('value') || '').toUpperCase();
        if (!/^[A-Z]$/.test(dataLetter)) dataLetter = '';
      }
      var item = {
        el: el,
        input: input || (el.parentElement ? el.parentElement.querySelector('input[type="radio"], input[type="checkbox"]') : null),
        letter: parsed.letter || dataLetter || expected,
        text: parsed.text || rawText
      };
      if (!list.some(function (x) { return x.letter === item.letter; })) list.push(item);
    });
    return list;
  }

  var QUESTION_SELECTOR = '.TiMu, .Zy_TItle, .ans-videoquiz, .videoquiz, .exam-question, .question, .q-item, .subject, .questionLi, .question-item, .questionItem, [data-question-id], .fill-in, .fillblank';
  var EDITOR_CHROME = '[role="toolbar"], .edui-editor-toolbarbox, .tox-toolbar, .tox-dialog, .mce-toolbar, .cke_top, .cke_dialog';

  function editableVisible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    for (var p = el; p && p.nodeType === 1; p = p.parentElement) {
      var win = p.ownerDocument.defaultView;
      var style = win && win.getComputedStyle(p);
      if (p.hidden || (style && (style.display === 'none' || style.visibility === 'hidden'))) return false;
    }
    return el.tagName === 'BODY' || visible(el);
  }

  function collectFillInputs(root) {
    var fields = Array.prototype.slice.call(root.querySelectorAll('input[type="text"], input:not([type]), textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'))
      .filter(function (el) {
        if (!editableVisible(el) || el.closest(EDITOR_CHROME)) return false;
        if (el.tagName === 'INPUT' && /搜索|search|页码|pageNumber|zoom/i.test(el.id + ' ' + el.name + ' ' + el.placeholder)) return false;
        return true;
      });
    fields = fields.filter(function (el) { return !fields.some(function (other) { return other !== el && other.contains(el); }); });
    Array.prototype.forEach.call(root.querySelectorAll('iframe'), function (frame) {
      if (!editableVisible(frame)) return;
      try {
        var doc = frame.contentDocument;
        if (!doc || !doc.body || doc.readyState === 'loading') return;
        if (doc.designMode === 'on' || /^(true|plaintext-only)$/.test(doc.body.getAttribute('contenteditable') || '')) fields.push(doc.body);
        else Array.prototype.forEach.call(doc.querySelectorAll('[contenteditable="true"], [contenteditable="plaintext-only"], textarea'), function (el) {
          if (editableVisible(el) && !el.closest(EDITOR_CHROME)) fields.push(el);
        });
      } catch (e) { /* 编辑器未就绪时保留待处理题目 */ }
    });
    // DOM 顺序对应空序；iframe 编辑器与普通输入可混用。
    fields.sort(function (a, b) {
      var left = a.ownerDocument === root.ownerDocument ? a : a.ownerDocument.defaultView.frameElement;
      var right = b.ownerDocument === root.ownerDocument ? b : b.ownerDocument.defaultView.frameElement;
      return left === right ? 0 : left.compareDocumentPosition(right) & 2 ? 1 : -1;
    });
    return fields;
  }

  function questionMode(root, options, fields) {
    var stem = getStem(root, options || []);
    if (options && options.length) return { kind: 'choice', count: 0, minLength: 0 };
    var essay = /论述题|简答题|问答题|分析题|作文|名词解释/.test(stem) ||
      (!/填空题/.test(stem) && fields.some(function (el) { return el.tagName === 'TEXTAREA' || el.tagName === 'BODY' || el.hasAttribute('contenteditable'); }));
    var min = 0;
    var match = String(root.innerText || root.textContent || '').match(/(?:至少|最少|不少于|不低于|最低)\s*([\d,]+)\s*[个]?\s*(?:字|字符)/);
    if (match) min = parseInt(match[1].replace(/,/g, ''), 10) || 0;
    fields.forEach(function (el) { min = Math.max(min, parseInt(el.getAttribute('minlength') || el.getAttribute('data-minlength'), 10) || 0); });
    return { kind: essay ? 'essay' : 'blank', count: fields.length, minLength: min };
  }

  function getStem(root, options) {
    for (var i = 0; i < STEM_SELECTORS.length; i++) {
      var el = root.querySelector(STEM_SELECTORS[i]);
      if (!el) continue;
      var t = cleanStem(richText(el));
      if (validStem(t)) return t;
    }
    var text = richText(root, 'input, textarea, iframe, [contenteditable], ' + EDITOR_CHROME, true);
    (options || []).forEach(function (o) { if (o.text) text = text.split(o.text).join(''); });
    var lines = text.split('\n').map(cleanStem).filter(validStem);
    return lines.length ? lines.join(' ') : cleanStem(text);
  }

  /** 按"选项叶子节点归属"分组，天然支持一页多题 */
  function findQuestionGroups() {
    var sels = QUESTION_SELECTOR.split(',').map(function (s) { return s.trim(); });
    var cands = [];
    sels.forEach(function (s) {
      Array.prototype.slice.call(document.querySelectorAll(s)).forEach(function (el) {
        if (visible(el) && cands.indexOf(el) === -1) cands.push(el);
      });
    });

    var groups = [];
    cands.forEach(function (el) {
      var opts = collectOptions(el);
      if (opts.length >= 2 && opts.length <= 12) groups.push({ root: el, opts: opts });
    });
    groups.sort(function (a, b) { return a.opts.length - b.opts.length; });

    var used = [];
    var result = [];
    groups.forEach(function (g) {
      var overlap = g.opts.some(function (o) { return used.indexOf(o.el) !== -1; });
      if (overlap) return;
      used = used.concat(g.opts.map(function (o) { return o.el; }));
      result.push(g);
    });

    if (settings.fillInputs) {
      var fillCands = Array.prototype.slice.call(
        document.querySelectorAll(QUESTION_SELECTOR)
      );
      fillCands.sort(function (a, b) { return a.contains(b) ? 1 : b.contains(a) ? -1 : 0; });
      fillCands.forEach(function (el) {
        if (!visible(el)) return;
        if (collectOptions(el).length >= 2 && !/填空题|论述题|简答题|问答题/.test(getStem(el, []))) return;
        if (result.some(function (g) { return el === g.root || el.contains(g.root); })) return;
        var fills = collectFillInputs(el);
        if (!fills.length && !el.querySelector('iframe, .edui-editor, .tox-tinymce, .cke')) return;
        if (fills.some(function (f) { return used.indexOf(f) !== -1; })) return;
        used = used.concat(fills);
        result.push({ root: el, opts: [] });
      });
    }
    result.sort(function (a, b) {
      if (a.root === b.root || !a.root.compareDocumentPosition) return 0;
      return (a.root.compareDocumentPosition(b.root) & 2) ? 1 : -1;
    });
    return result;
  }

  function findQuestionRoots() {
    return findQuestionGroups().map(function (g) { return g.root; });
  }

  var SUBMIT_TEXTS = ['提交', '提交答案', '提交试卷', '确认提交', '交卷', '完成作答', '确定提交'];
  var SAVE_TEXTS = ['保存', '暂存', '暂离'];

  /** 找提交按钮：先精确选择器，再按文本兜底；永不点"保存/暂存" */
  function findSubmitButton(scope) {
    var root = scope || document;
    var preciseSels = [
      '#submitBtn', '[id*="submit"]', '[class*="submit"]', '[id*="subBtn"]', '[class*="subBtn"]',
      '[id*="sub_btn"]', '[class*="sub_btn"]', '[class*="sub"]', '[id*="sub"]',
      'button', 'input[type="submit"]', 'input[type="button"]', '.btn', '.Btn'
    ];
    var cands = [];
    preciseSels.forEach(function (s) {
      Array.prototype.slice.call(root.querySelectorAll(s)).forEach(function (el) {
        if (cands.indexOf(el) === -1) cands.push(el);
      });
    });
    Array.prototype.slice.call(root.querySelectorAll('a, div, span, button, input')).forEach(function (el) {
      if (cands.indexOf(el) === -1) cands.push(el);
    });

    function textHasSubmit(el) {
      var t = textOf(el);
      return SUBMIT_TEXTS.some(function (s) { return t.indexOf(s) !== -1; });
    }

    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el)) continue;
      var t = textOf(el);
      if (!t || t.length > 12) continue;
      if (SAVE_TEXTS.some(function (s) { return t.indexOf(s) !== -1; })) continue;

      var hit = -1;
      for (var j = 0; j < SUBMIT_TEXTS.length; j++) {
        if (t === SUBMIT_TEXTS[j]) { hit = j; break; }
      }
      if (hit === -1) {
        for (var j2 = 0; j2 < SUBMIT_TEXTS.length; j2++) {
          if (t.indexOf(SUBMIT_TEXTS[j2]) !== -1) { hit = j2 + 100; break; }
        }
      }
      if (hit === -1) continue;

      var tag = String(el.tagName || '').toLowerCase();
      var idc = String(el.className || '') + ' ' + String(el.id || '');
      var score = hit < 100 ? (100 - hit) : (50 - (hit - 100));
      if (/btn|sub|submit|commit/i.test(idc)) score += 15;
      if (tag === 'button' || tag === 'input' || tag === 'a') score += 10;
      score -= t.length;
      var wrapsOther = cands.some(function (o) {
        return o !== el && el.contains(o) && textHasSubmit(o);
      });
      if (wrapsOther) score -= 40;
      if (!best || score > best.score) best = { el: el, score: score };
    }
    return best ? best.el : null;
  }

  function findRetryButton() {
    return findClickableByText(['重新作答', '再答一次', '重新回答', '重做', '重新测试'], 6);
  }

  function findResumeButton() {
    return findClickableByText(['继续播放', '继续学习', '继续', '关闭', '我知道了', '知道了', '完成', '确定'], 5);
  }

  /** 只在结果节点上判定对错，避免题干里出现"正确"导致误判 */
  function verdictOf(root) {
    var nodes = Array.prototype.slice.call(root.querySelectorAll(
      '[class*="wrong"], [class*="error"], [class*="right"], [class*="correct"], [class*="dui"], [class*="cuo"], .result, .jieguo, .answer-result'
    ));
    for (var i = 0; i < nodes.length; i++) {
      var t = textOf(nodes[i]);
      if (/错误|不正确|答错/.test(t)) return 'wrong';
      if (/正确|答对/.test(t)) return 'right';
    }
    var whole = textOf(root);
    if (/(回答错误|答案错误|作答错误|回答不正确|答案不正确)/.test(whole)) return 'wrong';
    if (/(回答正确|答案正确|作答正确)/.test(whole)) return 'right';
    return '';
  }

  var SELECT_TOKENS = ['selected', 'active', 'checked', 'choosed', 'cur', 'sel', 'on', 'dui', 'right'];

  function hasSelectToken(el) {
    if (!el || !el.className || typeof el.className !== 'string') return false;
    var parts = el.className.split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      if (SELECT_TOKENS.indexOf(parts[i].toLowerCase()) !== -1) return true;
    }
    return /(selected|choosed|checked)/i.test(el.className);
  }

  /** 选中态：input.checked / 自身 class / 内部节点 class / 祖先 li 的 class（学习通把 cur 挂 li 上） */
  function selectedState(opt) {
    if (opt.input && opt.input.checked) return true;
    if (opt.el.getAttribute && opt.el.getAttribute('aria-checked') === 'true') return true;
    if (hasSelectToken(opt.el)) return true;
    var inner = opt.el.querySelector && opt.el.querySelector('input, i, span, em');
    if (inner && hasSelectToken(inner)) return true;
    var p = opt.el.parentElement;
    for (var depth = 0; p && depth < 3; p = p.parentElement, depth += 1) {
      if (hasSelectToken(p)) return true;
      var pin = p.querySelector && p.querySelector('input[type="radio"], input[type="checkbox"]');
      if (pin && pin.checked) return true;
    }
    return false;
  }

  function dispatchClick(el) {
    if (!el || !el.dispatchEvent) return;
    try {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch (e) {
      try { el.click(); } catch (e2) { /* ignore */ }
    }
  }

  /** 依次尝试 input / 选项元素 / 内部节点 / 祖先 li，命中选中态即停，避免反复切换 */
  function clickOption(opt) {
    if (selectedState(opt)) return true;
    var targets = [];
    if (opt.input) targets.push(opt.input);
    targets.push(opt.el);
    var inner = opt.el.querySelector && opt.el.querySelector('label, i, span.num, a, em');
    if (inner) targets.push(inner);
    var holder = opt.el.closest && opt.el.closest('li');
    if (holder && holder !== opt.el) targets.push(holder);

    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      if (!t || !t.dispatchEvent) continue;
      try { t.click(); } catch (e) { /* ignore */ }
      if (selectedState(opt)) return true;
      dispatchClick(t);
      if (selectedState(opt)) return true;
    }
    return selectedState(opt);
  }

  function clearSelections(options) {
    options.forEach(function (o) {
      if (o.input && o.input.checked) {
        try { o.input.click(); } catch (e) { /* ignore */ }
      }
    });
  }

  function selectOptions(options, indexes) {
    var seq = Promise.resolve();
    var ok = [];
    indexes.forEach(function (i) {
      seq = seq.then(function () {
        var o = options[i];
        if (!o) return null;
        if (clickOption(o)) return sleep(150);
        return sleep(250).then(function () {
          if (!selectedState(o)) clickOption(o);
          return sleep(250);
        });
      }).then(function () {
        if (options[i] && selectedState(options[i])) ok.push(i);
      });
    });
    return seq.then(function () { return ok; });
  }

  var lastUserEditAt = 0;
  var USER_EDIT_PAUSE_MS = 5000;
  var UPLOAD_REPORT_RE = /(?:上传|提交|附上|附交)\s*(?:.{0,12})?(?:附件|文件|pdf|word|doc|docx|ppt|pptx|zip|rar|压缩包|报告|论文|截图|作业)|(?:pdf\s*报告|实验报告|课程报告|课程论文|调研报告|实习报告|读书报告|附件形式|以附件|word\s*文档|电子版报告)/i;

  function hasFileUploadControl(scope) {
    if (!scope || !scope.querySelectorAll) return false;
    var inputs = scope.querySelectorAll('input[type="file"]');
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (!el.closest || !el.closest(EDITOR_CHROME)) return true;
    }
    var areas = scope.querySelectorAll('.ans-attach-online, .attachBox, .uploadBox, .fileUpload, [class*="upload-btn"], [class*="uploadBtn"]');
    for (var j = 0; j < areas.length; j++) {
      if (visible(areas[j]) && (!areas[j].closest || !areas[j].closest(EDITOR_CHROME))) return true;
    }
    return false;
  }

  /** 检测学习通字体加密混淆（font-cxsecret），避免读取乱码直接送 AI 误答 */
  function hasFontObfuscation(scope) {
    if (!scope || !scope.querySelectorAll) return false;
    try {
      if (scope.matches && scope.matches('.font-cxsecret, [class*="cxsecret"]')) return true;
      var nodes = scope.querySelectorAll('.font-cxsecret, [class*="cxsecret"], [style*="font-cxsecret"]');
      return nodes.length > 0;
    } catch (e) {
      return false;
    }
  }

  /** 判断题目是否需要人工完成（上传文件 / PDF报告 / 实验报告 / 已有人工草稿），避免抢焦点、覆盖内容或误交 */
  function manualWorkReason(root, stem, options, fills) {
    if (options && options.length) return '';
    if (hasFileUploadControl(root)) return '包含文件上传/附件控件';
    if (UPLOAD_REPORT_RE.test(String(stem || ''))) return '题目要求提交附件/PDF/报告';
    if (fills && fills.length) {
      var st = rootStates.get(root);
      var filledByUs = st && st.chosenLetters && st.chosenLetters.length > 0;
      if (!filledByUs && fills.some(function (el) { return writtenText(el).length > 0; })) {
        return '输入框已有人工内容';
      }
    }
    return '';
  }

  function isEditableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      var type = String(el.type || 'text').toLowerCase();
      return /^(text|search|number|email|url|tel|password|file)$/.test(type);
    }
    var ce = String(el.getAttribute && el.getAttribute('contenteditable') || '').toLowerCase();
    if (ce === 'true' || ce === 'plaintext-only') return true;
    return !!(el.ownerDocument && el.ownerDocument.designMode === 'on' && tag === 'BODY');
  }

  function userIsEditing() {
    if (lastUserEditAt && Date.now() - lastUserEditAt < USER_EDIT_PAUSE_MS) return true;
    try {
      var active = document.activeElement;
      for (var depth = 0; active && depth < 4 && String(active.tagName || '').toUpperCase() === 'IFRAME'; depth++) {
        try {
          var doc = active.contentDocument;
          if (!doc) return false;
          if (doc.designMode === 'on') return true;
          active = doc.activeElement;
        } catch (e1) {
          return false;
        }
      }
      if (active && isEditableElement(active)) {
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function setInputValue(el, value) {
    var win = el.ownerDocument.defaultView;
    var rich = el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA';
    var active = null;
    try { active = el.ownerDocument.activeElement; } catch (e0) { active = null; }
    var shouldFocus = !active || active === el.ownerDocument.body || active === el.ownerDocument.documentElement;
    if (shouldFocus && el.focus) {
      try { el.focus(); } catch (e1) { /* ignore */ }
    }
    if (rich) {
      // 使用 textContent 和文本节点，模型返回的 HTML 作为文字保留，不能注入页面。
      el.textContent = '';
      String(value).split(/\r?\n/).forEach(function (line, i) {
        if (i) el.appendChild(el.ownerDocument.createElement('br'));
        el.appendChild(el.ownerDocument.createTextNode(line));
      });
    } else {
      try {
        var proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, value);
      } catch (e) { el.value = value; }
    }
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
    el.dispatchEvent(new win.KeyboardEvent('keyup', { bubbles: true, key: ' ' }));
    if (shouldFocus && el.blur) {
      try { el.blur(); } catch (e2) { /* ignore */ }
    }
    if (rich && el.ownerDocument.defaultView.frameElement) {
      var frame = el.ownerDocument.defaultView.frameElement;
      frame.dispatchEvent(new frame.ownerDocument.defaultView.Event('change', { bubbles: true }));
    }
  }

  function writtenText(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return String(el.value || '').trim();
    var copy = el.cloneNode(true);
    if (copy.querySelectorAll) {
      Array.prototype.forEach.call(copy.querySelectorAll('script, style, noscript'), function (n) { n.remove(); });
      Array.prototype.forEach.call(copy.querySelectorAll('br'), function (br) { br.replaceWith('\n'); });
    }
    return String(copy.textContent || '').trim();
  }

  function freeTextValues(answer, mode) {
    if (mode.kind === 'blank' && Array.isArray(answer) && answer.length !== mode.count) return { error: '需要 ' + mode.count + ' 个非空答案，当前返回 ' + answer.length + ' 个' };
    var values;
    if (mode.kind === 'blank' && mode.count > 1) {
      if (Array.isArray(answer)) values = answer.map(function (a) { return String(a == null ? '' : a).trim(); });
      else {
        var raw = String(answer || '').trim();
        try { var arr = JSON.parse(raw); if (Array.isArray(arr)) values = arr.map(function (a) { return String(a == null ? '' : a).trim(); }); } catch (e) { /* 使用明确的分空分隔符 */ }
        if (!values) values = raw.split(/\r?\n|[;；]/).map(function (a) { return a.replace(/^\s*(?:第\s*\d+\s*空\s*[:：]|\d+\s*[.、])\s*/, '').trim(); }).filter(Boolean);
      }
    } else values = [Array.isArray(answer) ? answer.join('\n') : String(answer || '').trim()];
    if (values.length !== mode.count || values.some(function (v) { return !v; })) return { error: '需要 ' + mode.count + ' 个非空答案，当前返回 ' + values.length + ' 个' };
    if (mode.kind === 'essay' && values[0].replace(/\s/g, '').length < mode.minLength) return { error: '论述题至少 ' + mode.minLength + ' 字，当前答案只有 ' + values[0].replace(/\s/g, '').length + ' 字' };
    return { values: values };
  }

  function syncEditorBacking(root, fields, values) {
    var used = [];
    fields.forEach(function (field, i) {
      if (field.tagName === 'INPUT' || field.tagName === 'TEXTAREA') return;
      var anchor = field.ownerDocument === root.ownerDocument ? field : field.ownerDocument.defaultView.frameElement;
      for (var p = anchor.parentElement; p && root.contains(p); p = p.parentElement) {
        var hidden = Array.prototype.filter.call(p.querySelectorAll('textarea'), function (el) {
          return fields.indexOf(el) === -1 && used.indexOf(el) === -1 && !editableVisible(el);
        });
        if (hidden.length === 1) { setInputValue(hidden[0], values[i]); used.push(hidden[0]); break; }
        if (p === root) break;
      }
    });
  }

  /* ================= 答案缓存 ================= */

  function loadCache() {
    try {
      chrome.storage.local.get(CACHE_KEY, function (d) { cache = (d && d[CACHE_KEY]) || {}; });
    } catch (e) { cache = {}; }
  }

  function inferQuestionType(stem, options, mode, chosenLetters) {
    var m = String(stem || '').match(/(单选题|多选题|判断题|填空题|简答题|论述题|问答题|名词解释)/);
    if (m) return m[1];
    if (mode && mode.kind === 'essay') return '论述题';
    if (mode && mode.kind === 'blank') return '填空题';
    if (options && options.length === 2 && options.some(function (o) { return /^(正确|对|是|true|√)$/i.test(String(o.text || '').trim()); })) {
      return '判断题';
    }
    if (chosenLetters && chosenLetters.length > 1) return '多选题';
    if (options && options.length) return '单选题';
    return '';
  }

  function saveCache() {
    if (!cacheDirty) return;
    cacheDirty = false;
    var keys = Object.keys(cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort(function (a, b) {
        var ea = cache[a] || {}, eb = cache[b] || {};
        if (!!ea.verified !== !!eb.verified) return ea.verified ? 1 : -1;
        return (Number(ea.updatedAt) || 0) - (Number(eb.updatedAt) || 0);
      });
      var trimmed = {};
      keys.slice(keys.length - MAX_CACHE_ENTRIES).forEach(function (k) { trimmed[k] = cache[k]; });
      cache = trimmed;
    }
    try { chrome.storage.local.set({ [CACHE_KEY]: cache }); } catch (e) { /* ignore */ }
  }

  function rememberAnswer(stem, answer, meta) {
    var key = norm(stem);
    if (!key) return;
    var entry = cache[key] || { answer: answer, bad: [] };
    entry.answer = answer;
    entry.bad = entry.bad || [];
    entry.question = String(stem || entry.question || '').trim();
    if (meta && Array.isArray(meta.options) && meta.options.length) entry.options = meta.options.slice();
    if (meta && meta.type) entry.type = meta.type;
    if (meta && meta.verified) entry.verified = true;
    entry.updatedAt = Date.now();
    cache[key] = entry;
    cacheDirty = true;
  }

  function markCacheVerified(stem) {
    var key = norm(stem);
    if (!key || !cache[key] || !cache[key].answer) return;
    if (!cache[key].verified) {
      cache[key].verified = true;
      cache[key].updatedAt = Date.now();
      cacheDirty = true;
    }
  }

  function rememberWrong(stem, letters) {
    var key = norm(stem);
    if (!key || !letters || !letters.length) return;
    cache[key] = cache[key] || { answer: '', bad: [] };
    cache[key].bad = (cache[key].bad || []).concat(letters);
    cache[key].verified = false;
    cache[key].updatedAt = Date.now();
    cacheDirty = true;
  }

  var UNVERIFIED_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

  function lookupCache(stem) {
    var entry = cache[norm(stem)];
    if (!entry || !entry.answer) return null;
    var badList = entry.bad || [];
    var repeated = badList.some(function (b) { return sameLetters(b, entry.answer); });
    var expired = !entry.verified && Number(entry.updatedAt) > 0 &&
      (Date.now() - Number(entry.updatedAt) > UNVERIFIED_CACHE_TTL_MS);
    if (!repeated && !expired) entry.updatedAt = Date.now();
    return { answer: entry.answer, bad: badList, stale: repeated || expired, expired: expired };
  }

  /* ================= 大模型调用 ================= */

  function askAI(messages, maxTokens, images, crossCheck) {
    return new Promise(function (resolve) {
      try {
        var payload = { type: 'LLM_CHAT', messages: messages, maxTokens: maxTokens };
        if (Array.isArray(images) && images.length) payload.images = images;
        if (crossCheck) payload.crossCheck = true;
        chrome.runtime.sendMessage(payload, function (resp) {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || { ok: false, error: '后台无响应' });
        });
      } catch (e) {
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  /** 是否有任何可用的答案来源（AI / 题库 / 缓存）。都为关时不应进入重试循环 */
  function hasAnswerSource() {
    return !!(settings.useAI || settings.useBank);
  }

  function getAnswer(stem, options, st, mode, root) {
    var texts = options.map(function (o) { return o.text; });
    var cached = lookupCache(stem);

    if (cached && !cached.stale && (mode.kind === 'choice' || !freeTextValues(cached.answer, mode).error) && !st.writeFailed) {
      state.cacheHits += 1;
      state.lastAction = '使用缓存答案：' + cached.answer;
      return Promise.resolve({ answer: cached.answer, from: 'cache' });
    }

    if (st && st.prefetched) {
      var pf = st.prefetched;
      st.prefetched = null;
      state.lastAction = 'AI 批量答案：' + pf.answer;
      return Promise.resolve(pf);
    }

    var canAskAI = settings.useAI && (st.aiCalls || 0) < MAX_AI_PER_QUESTION;
    var chain;
    if (canAskAI) {
      st.aiCalls = (st.aiCalls || 0) + 1;
      var feedback = st.answerFeedback || (st.wrongLetters || []).join(',') || (cached && cached.bad ? cached.bad.join(',') : '');
      var images = root ? collectImageUrls(root) : [];
      var crossCheck = mode.kind === 'choice' && isHardQuestion(stem, options);
      chain = askAI([
        { role: 'system', content: '你是严谨的学习通课程答题助手，只输出 JSON，不要输出 JSON 外的说明。' },
        { role: 'user', content: buildPrompt(stem, texts, feedback, mode) }
      ], mode.kind === 'essay' ? Math.min(4096, Math.max(1000, mode.minLength * 3 + 300)) : Math.min(2000, Math.max(600, mode.count * 80)), images, crossCheck).then(function (resp) {
        if (resp && resp.ok && resp.answer) {
          var parsed = parseModelAnswer(resp.answer, mode);
          if (parsed) {
            state.aiCalls += 1;
            if (mode.kind !== 'choice') {
              var check = freeTextValues(parsed, mode);
              if (check.error) { st.answerFeedback = check.error; state.lastError = check.error; return null; }
            }
            var tag = resp.crossChecked ? (resp.agreed ? '双模型一致：' : '双模型仲裁：') : (resp.usedFallback ? '备用模型返回答案：' : 'AI 返回答案：');
            state.lastAction = tag + parsed;
            return { answer: parsed, from: 'ai', raw: resp.answer };
          }
          state.lastError = 'AI 返回无法解析：' + String(resp.answer).slice(0, 40);
        } else if (resp && resp.error) {
          state.lastError = 'AI 调用失败：' + resp.error;
        }
        return null;
      });
    } else {
      chain = Promise.resolve(null);
    }

    return chain.then(function (aiResult) {
      if (aiResult) return aiResult;
      if (settings.useBank) {
        ensureBankLoaded();
        var hit = lookupBank(stem, bank);
        if (hit && (mode.kind === 'choice' || !freeTextValues(hit.answer, mode).error)) return { answer: hit.answer, from: 'bank' };
      }
      return null;
    });
  }

  /* ================= 答题流程 ================= */

  function getRootState(root) {
    var st = rootStates.get(root);
    if (!st) {
      st = {
        phase: 'new', tries: 0, wrongLetters: [], chosenLetters: [],
        submitted: false, lastAt: 0, fails: 0, cooldownUntil: 0, aiCalls: 0
      };
      rootStates.set(root, st);
    }
    return st;
  }

  function needsWork() {
    var groups = findQuestionGroups();
    for (var i = 0; i < groups.length; i++) {
      var st = rootStates.get(groups[i].root);
      if (!st) return true;
      if (st.phase === 'manual' || st.phase === 'done' || st.phase === 'selected') continue;
      if (st.phase === 'new' || st.phase === 'retry') return true;
      if (st.phase === 'cooldown' && Date.now() >= st.cooldownUntil) return true;
      if (st.phase === 'submitted' && Date.now() - st.lastAt > 5000) return true;
    }
    return false;
  }

  function avoidWrongIndexes(indexes, options, st) {
    var bad = (st.wrongLetters || []).map(function (l) { return String(l).toUpperCase(); });
    if (!bad.length) return indexes;
    var filtered = indexes.filter(function (i) {
      return options[i] && bad.indexOf(options[i].letter) === -1;
    });
    if (filtered.length) return filtered;
    var untried = [];
    for (var i = 0; i < options.length; i++) {
      if (bad.indexOf(options[i].letter) === -1) untried.push(i);
    }
    return untried.length ? [untried[0]] : indexes;
  }

  function attemptRoot(root, st) {
    var options = collectOptions(root);
    var fills = settings.fillInputs ? collectFillInputs(root) : [];
    var stem = getStem(root, options);
    var mode = questionMode(root, options, fills);
    if (!options.length && Array.prototype.some.call(root.querySelectorAll('iframe'), function (frame) {
      if (!editableVisible(frame)) return false;
      try {
        var doc = frame.contentDocument;
        return !doc || doc.readyState === 'loading' || !fills.some(function (el) { return el.ownerDocument === doc; });
      } catch (e) { return true; }
    })) {
      st.phase = 'retry'; state.lastAction = '等待填空/论述题编辑器就绪'; return Promise.resolve(false);
    }

    if (!validStem(stem)) {
      st.phase = 'done';
      state.lastAction = '题干无法识别，已跳过（点「诊断题目」可查看解析详情）';
      return Promise.resolve(false);
    }
    if (!options.length && !fills.length) {
      if (root.querySelector('iframe, .edui-editor, .tox-tinymce, .cke')) {
        st.phase = 'retry'; state.lastAction = '等待填空/论述题编辑器就绪'; return Promise.resolve(false);
      }
      st.phase = 'done';
      state.lastAction = '未找到选项或输入框，已跳过';
      return Promise.resolve(false);
    }

    if (hasFontObfuscation(root)) {
      st.phase = 'manual';
      st.manualReason = '检测到字体加密混淆（font-cxsecret），避免乱码误答';
      state.lastError = st.manualReason;
      state.lastAction = st.manualReason;
      return Promise.resolve(false);
    }

    var manualReason = manualWorkReason(root, stem, options, fills);
    if (manualReason) {
      st.phase = 'manual';
      st.manualReason = manualReason;
      state.lastAction = '跳过自动填写（' + manualReason + '）：' + stem.slice(0, 20);
      return Promise.resolve(false);
    }

    var generation = chapterGeneration;
    return getAnswer(stem, options, st, mode, root).then(function (entry) {
      checkChapterChange();
      if (generation !== chapterGeneration || !root.isConnected) return false;
      if (!entry) {
        // 没有任何答案来源时不要进重试：aiCalls 不会增长，phase 会永远停在 retry，每 2s 白跑一次
        if (!hasAnswerSource()) {
          st.phase = 'done';
          state.lastAction = '未启用任何答案来源（AI 与题库都关闭），已跳过答题';
          return false;
        }
        st.phase = (st.aiCalls >= MAX_AI_PER_QUESTION) ? 'done' : 'retry';
        // 独立计数：不能复用 st.tries（那是"答错重试"的计数，会互相污染）
        st.noAnswerCount = (st.noAnswerCount || 0) + 1;
        // 兜底：AI 侧失败（后台无响应 / Key 未配）不会让 aiCalls 增长，靠总尝试次数封顶，避免无界重试
        if (st.noAnswerCount >= MAX_AI_PER_QUESTION + 2) st.phase = 'done';
        state.lastAction = '未取得答案：' + stem.slice(0, 20) +
          (st.phase === 'done' ? '（已达重试上限，停止重试）' : '');
        return false;
      }

      var selectedPromise;
      if (options.length) {
        var idx = indexesFromAnswer(entry.answer, options);
        idx = avoidWrongIndexes(idx, options, st);
        if (!idx.length) {
          var next = 0;
          for (var i = 0; i < options.length; i++) {
            if (st.wrongLetters.indexOf(options[i].letter) === -1) { next = i; break; }
          }
          idx = [next];
        }
        st.chosenLetters = idx.map(function (i) { return options[i] ? options[i].letter : ''; });
        clearSelections(options);
        selectedPromise = selectOptions(options, idx).then(function (ok) {
          if (!ok.length) {
            st.fails = (st.fails || 0) + 1;
            if (st.fails >= 2) {
              st.phase = 'cooldown';
              st.cooldownUntil = Date.now() + 20000;
              state.lastAction = '选项点击未生效，暂停 20 秒（第 ' + st.fails + ' 次失败）';
            } else {
              state.lastAction = '选项点击未生效：' + stem.slice(0, 16);
            }
            return false;
          }
          st.fails = 0;
          return true;
        });
      } else {
        var textAnswer = freeTextValues(entry.answer, mode);
        if (textAnswer.error) { st.answerFeedback = textAnswer.error; st.phase = 'retry'; state.lastError = textAnswer.error; return false; }
        try {
          fills.forEach(function (el, i) { setInputValue(el, textAnswer.values[i]); });
          syncEditorBacking(root, fills, textAnswer.values);
        } catch (e) {
          st.phase = 'cooldown'; st.cooldownUntil = Date.now() + 20000;
          state.lastError = '输入区写入失败：' + String(e.message || e); return false;
        }
        st.chosenLetters = textAnswer.values.slice();
        selectedPromise = sleep(250).then(function () {
          var fresh = collectFillInputs(root);
          var ok = fresh.length === textAnswer.values.length && fresh.every(function (el, i) {
            return writtenText(el).replace(/\s/g, '') === textAnswer.values[i].replace(/\s/g, '');
          });
          if (!ok) {
            st.writeFailed = true;
            st.fails += 1; st.phase = 'cooldown'; st.cooldownUntil = Date.now() + 20000;
            state.lastError = '填空/论述答案写入未确认，暂停 20 秒后重试';
          } else { st.writeFailed = false; st.fails = 0; }
          return ok;
        });
      }

      return selectedPromise.then(function (ok) {
        if (!ok) return false;
        return sleep(250).then(function () {
          checkChapterChange();
          if (generation !== chapterGeneration || !root.isConnected) return false;
          var localSubmit = findSubmitButton(root);
          state.answered += 1;
          var cacheAnswer = options.length && st.chosenLetters && st.chosenLetters.length
            ? st.chosenLetters.join(',')
            : entry.answer;
          rememberAnswer(stem, cacheAnswer, {
            options: options.map(function (o) { return o.text; }),
            type: inferQuestionType(stem, options, mode, st.chosenLetters)
          });
          if (mode.kind !== 'choice') st.textMode = mode;

          if (localSubmit) {
            var inlineQuiz = isInlineQuiz(root);
            var allowLocalSubmit = inlineQuiz
              ? settings.autoSubmitInlineQuiz !== false
              : !!settings.autoSubmitPage;
            if (allowLocalSubmit) {
              localSubmit.click();
              st.submitted = true;
              st.lastAt = Date.now();
              st.phase = 'submitted';
              state.lastAction = '已作答并提交（' + fromLabel(entry.from) + '）：' + stem.slice(0, 20);
            } else {
              st.phase = 'selected';
              state.lastAction = '已选好答案（' + fromLabel(entry.from) + '）：' + stem.slice(0, 20) +
                (inlineQuiz ? '，随堂弹题自动提交已关闭' : '，章节作业自动提交已关闭');
            }
          } else {
            st.phase = 'selected';
            state.lastAction = '已选好答案（' + fromLabel(entry.from) + '）：' + stem.slice(0, 20) +
              (settings.autoSubmitPage ? '，等待整页提交' : '，已保留供你检查后手动提交');
          }
          return true;
        });
      });
    });
  }

  function fromLabel(from) {
    return from === 'ai' ? 'AI' : from === 'cache' ? '缓存' : '题库';
  }

  function handleRoot(root) {
    var st = getRootState(root);
    if (st.phase === 'done' || st.phase === 'selected' || st.phase === 'manual') return Promise.resolve(false);
    if (st.phase === 'cooldown') {
      if (Date.now() < st.cooldownUntil) return Promise.resolve(false);
      st.phase = 'retry';
      st.fails = 0;
    }

    var verdict = verdictOf(root);
    if (verdict === 'right') {
      st.phase = 'done';
      markCacheVerified(getStem(root, collectOptions(root)));
      state.lastAction = '已确认回答正确';
      return Promise.resolve(true);
    }
    if (verdict === 'wrong') {
      st.wrongLetters = st.wrongLetters.concat(st.chosenLetters || []);
      st.tries += 1;
      rememberWrong(getStem(root, collectOptions(root)), st.chosenLetters || []);
      if (st.tries > (parseInt(settings.retry, 10) || 0)) {
        st.phase = 'done';
        state.lastAction = '答错且重试次数用尽';
        return Promise.resolve(false);
      }
      var rb = findRetryButton();
      if (!rb) {
        st.phase = 'done';
        state.lastAction = '答错但未找到重新作答入口';
        return Promise.resolve(false);
      }
      rb.click();
      st.submitted = false;
      st.phase = 'retry';
      return sleep(900).then(function () { return attemptRoot(root, st); });
    }
    if (st.phase === 'submitted') {
      if (Date.now() - st.lastAt < 5000) return Promise.resolve(false);
      st.submitted = false;
      st.phase = 'retry';
    }
    return attemptRoot(root, st);
  }

  /** 判断题目是否属于视频/音频随堂弹题（与章节作业/测验页区分） */
  function isInlineQuiz(root) {
    try {
      if (root && ((root.matches && root.matches('.ans-videoquiz, .videoquiz')) ||
          (root.closest && root.closest('.ans-videoquiz, .videoquiz')))) {
        return true;
      }
      if (/\/(?:video|audio)\//i.test(String(location.href || ''))) return true;
      return playbackMedia().some(function (v) { return visible(v); });
    } catch (e) {
      return false;
    }
  }

  function mediaProgressInfo() {
    var list = playbackMedia().filter(function (v) { return visible(v); });
    if (!list.length) return null;
    var v = list[0];
    var duration = isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : 0;
    var current = isFinite(v.currentTime) && v.currentTime >= 0 ? Math.round(v.currentTime) : 0;
    return {
      current: current,
      duration: duration,
      paused: !!v.paused,
      ended: videoComplete(v),
      isAudio: v.tagName === 'AUDIO'
    };
  }

  /** 整页提交：仅当每道题都已成功作答（或已判定正确）且开关打开 */
  function maybeSubmitPage() {
    if (!settings.autoSubmitPage || pageSubmitDone) return false;
    // 已点过提交、正等平台确认：不要重复点
    if (submitClickedAt && !submittedConfirmed()) {
      state.lastAction = '已提交，等待平台记录"已完成"…（' + submitGapMs() / 1000 + 's）';
      return false;
    }
    var groups = findQuestionGroups();
    if (!groups.length) return false;

    var blocked = false;
    var manualBlockedReason = '';
    if (hasFontObfuscation(document)) {
      state.lastError = '检测到页面包含字体加密混淆（font-cxsecret），已阻止自动提交';
      state.lastAction = state.lastError;
      return false;
    }
    if (hasFileUploadControl(document)) {
      state.lastAction = '检测到页面包含文件上传/附件提交，已阻止自动提交';
      return false;
    }
    groups.forEach(function (g) {
      var st = rootStates.get(g.root);
      if (!st) { blocked = true; return; }
      if (st.phase === 'manual') {
        blocked = true;
        manualBlockedReason = st.manualReason || '包含需人工完成的题目';
        return;
      }
      if (st.phase === 'selected' || st.phase === 'submitted') {
        if (st.textMode) {
          var fields = collectFillInputs(g.root), answers = st.chosenLetters;
          if (fields.length !== answers.length || fields.some(function (el, i) { return writtenText(el).replace(/\s/g, '') !== answers[i].replace(/\s/g, ''); })) {
            blocked = true; st.phase = 'retry'; st.writeFailed = true;
          }
        }
        return;
      }
      if (st.phase === 'done' && verdictOf(g.root) === 'right') return;
      blocked = true;
    });
    if (blocked) {
      state.lastAction = manualBlockedReason
        ? ('已阻止自动提交：' + manualBlockedReason)
        : '尚有题目未成功作答，暂不自动提交';
      return false;
    }

    var btn = findSubmitButton();
    if (!btn) {
      state.lastAction = '全部题目已作答，但未找到整页提交按钮';
      return false;
    }
    btn.click();
    submitClickedAt = Date.now();
    pageSubmitDone = false;   // 提交"是否被平台接受"需等结果页/超时确认，不能一点就算完成
    state.lastAction = '已点击整页提交，等待 ' + (submitGapMs() / 1000) + 's 让平台记录后再下一节';
    scheduleNextAfterSubmit();
    return true;
  }

  /** 本帧找不到下一节时，请其它帧（目录树通常在主 frame）代劳。
      后台按顺序查找并排除请求方自己，收到点击确认后停止。 */
  function askOtherFramesForNext(onAdvanced) {
    if (nextRequestPending || Date.now() - lastAskAt < 6000 || !advanceAllowed(4000)) return;
    lastAskAt = Date.now();
    nextRequestPending = true;
    var generation = chapterGeneration;
    state.lastAction = '本帧无下一节入口，正在请求其它帧';
    try {
      chrome.runtime.sendMessage({ type: 'GOTO_NEXT' }, function (resp) {
        checkChapterChange();
        if (generation !== chapterGeneration) return;
        nextRequestPending = false;
        if (!chrome.runtime.lastError && resp && resp.advanced) {
          markAdvance(true);
          state.lastAction = '已由 frame ' + resp.frameId + ' 触发下一节';
          if (onAdvanced) onAdvanced();
        } else {
          state.lastAction = '其它帧暂未找到可用下一节入口，将继续重试';
        }
      });
    } catch (e) {
      nextRequestPending = false;
      state.lastError = '跨帧翻页请求失败：' + String(e.message || e);
    }
  }

  /** 提交后自动去下一节：轮询调用 ensureAdvance，由它统一处理"等间隔 + 等确认 + 跨帧代点" */
  function scheduleNextAfterSubmit() {
    if (!settings.autoNext) return;
    if (nextWatchTimer) return;
    var tries = 0;
    nextWatchTimer = setInterval(function () {
      tries += 1;
      if (tries > 40) {
        clearInterval(nextWatchTimer);
        nextWatchTimer = null;
        if (!pageSubmitDone) state.lastAction = '提交后等待超时，仍未确认提交结果（可手动点下一节）';
        return;
      }
      if (ensureAdvance()) {
        clearInterval(nextWatchTimer);
        nextWatchTimer = null;
      }
    }, 1000);
  }

  /** 结果页判定：出现"我的答案/正确答案/得分/提交成功"等说明平台已受理提交 */
  function resultsDetected() {
    var t = '';
    try { t = (document.body && document.body.innerText) || ''; } catch (e) { t = ''; }
    return /我的答案|正确答案\s*[:：]|答案解析\s*[:：]|回答正确|回答错误|作答正确|作答错误|本次得分|得分[:：]|成绩[:：]|提交成功|答题结果/.test(t);
  }

  /** 提交后要求的"冷却间隔"（秒）：留足时间让平台把任务点记为"已完成" */
  function submitGapMs() {
    var s = parseInt(settings.submitGap, 10);
    if (isNaN(s) || s < 0) s = 3;
    return s * 1000;
  }

  /** 是否已过冷却间隔 */
  function submitSettled() {
    if (!submitClickedAt) return false;
    return Date.now() - submitClickedAt >= submitGapMs();
  }

  /** 提交是否已被平台确认（结果页出现即确认；超时兜底，避免永久卡死） */
  function submittedConfirmed() {
    if (pageSubmitDone) return true;
    if (resultsDetected()) { pageSubmitDone = true; return true; }
    if (submitClickedAt && Date.now() - submitClickedAt > 15000) {
      pageSubmitDone = true;
      state.lastAction = '提交后 15s 内未见结果页，按已提交继续';
      return true;
    }
    return false;
  }

  /** 若页面已出现结果（例如用户手动提交过），补记提交时刻，以便同样走冷却间隔 */
  function noteSubmitted() {
    if (!submitClickedAt && resultsDetected()) submitClickedAt = Date.now();
  }

  /** 提交确认 + 冷却间隔都满足后，才把流程推到下一节。
      本帧找不到"下一节"按钮时，请持有该按钮的其它 frame 代点（学习通按钮常在别的 frame）。 */
  function ensureAdvance(onAdvanced) {
    if (!settings.autoNext) return false;
    // 视频中途答完随堂题不代表整节视频已完成。
    var media = playbackMedia().filter(function (v) { return visible(v) && (v.duration > 0 || v.ended); });
    if (media.some(function (v) { return !videoComplete(v); })) return false;
    var records = media.map(videoState);
    if (media.length) {
      if (records.every(function (st) { return st.advanced; })) return false;
      records.forEach(function (st) { if (!st.endedAt) st.endedAt = Date.now(); });
      if (records.some(function (st) { return Date.now() - st.endedAt < 1200; })) return false;
    }
    var generation = chapterGeneration;
    function advanced() {
      if (generation !== chapterGeneration) return;
      media.forEach(function (v, i) {
        if (videoState(v) === records[i]) records[i].advanced = true;
      });
      if (onAdvanced) onAdvanced();
    }
    noteSubmitted();
    if (!submitClickedAt) return false;
    if (!submitSettled()) {
      state.lastAction = '提交后等待平台记录：还需 ' +
        Math.ceil((submitGapMs() - (Date.now() - submitClickedAt)) / 1000) + 's';
      return false;
    }
    if (!submittedConfirmed()) return false;
    if (!advanceAllowed(4000) || nextRequestPending) return false;
    var btn = findNextButton(true);
    if (btn) {
      btn.click();
      markAdvance(!isInTopDoc(btn));
      state.lastAction = '结果页自动进入下一节：' + textOf(btn);
      advanced();
      return true;
    }
    askOtherFramesForNext(advanced);
    return false;
  }

  /** 自动作答跑完后若都已完成，也在后台补一次提交（不依赖用户点按钮） */
  function autoSubmitTick() {
    if (!settings.autoSubmitPage || pageSubmitDone) return;
    maybeSubmitPage();
  }

  /** 同页多道未缓存客观选择题合并请求 AI，减少请求次数防 429 限流；缺漏或格式异常的题目自动回退单题请求 */
  function prefetchBatchAnswers(groups) {
    if (!settings.useAI || settings.batchAI === false) return Promise.resolve(0);
    var candidates = [];
    groups.forEach(function (g) {
      var st = getRootState(g.root);
      if (st.phase === 'done' || st.phase === 'selected' || st.prefetched) return;
      if (st.phase === 'cooldown' && Date.now() < st.cooldownUntil) return;
      if (st.phase === 'submitted' && Date.now() - st.lastAt < 5000) return;
      if ((st.aiCalls || 0) >= MAX_AI_PER_QUESTION) return;
      if (verdictOf(g.root)) return;
      var opts = collectOptions(g.root);
      if (opts.length < 2) return;
      var stem = getStem(g.root, opts);
      if (!validStem(stem)) return;
      // 否定陷阱、计算/公式、多选题绕过批量，走独立单题推理以提升准确率
      if (isHardQuestion(stem, opts)) return;
      var cached = lookupCache(stem);
      if (cached && !cached.stale) return;
      var bad = (st.wrongLetters || []).concat((cached && cached.bad) || []);
      candidates.push({ root: g.root, st: st, stem: stem, options: opts, bad: bad });
    });

    if (candidates.length < 2) return Promise.resolve(0);

    var chunks = [];
    for (var i = 0; i < candidates.length; i += BATCH_AI_SIZE) {
      var slice = candidates.slice(i, i + BATCH_AI_SIZE);
      if (slice.length >= 2) chunks.push(slice);
    }
    if (!chunks.length) return Promise.resolve(0);

    var generation = chapterGeneration;
    var seq = Promise.resolve(0);
    chunks.forEach(function (chunk) {
      seq = seq.then(function (totalHits) {
        checkChapterChange();
        if (generation !== chapterGeneration) return totalHits;
        var promptItems = chunk.map(function (c) {
          return {
            stem: c.stem,
            options: c.options.map(function (o) { return o.text; }),
            bad: c.bad
          };
        });
        return askAI([
          { role: 'system', content: '你是学习通课程答题助手，只输出 JSON，不输出任何解释。' },
          { role: 'user', content: buildBatchPrompt(promptItems) }
        ], Math.min(1800, 150 + chunk.length * 90)).then(function (resp) {
          checkChapterChange();
          if (generation !== chapterGeneration) return totalHits;
          if (!resp || !resp.ok || !resp.answer) {
            if (resp && resp.error) state.lastError = 'AI 批量调用失败，回退逐题请求：' + resp.error;
            return totalHits;
          }
          state.aiCalls += 1;
          var map = parseBatchAnswer(resp.answer, chunk.length);
          var hits = 0;
          chunk.forEach(function (item, idx) {
            var ans = map[idx];
            if (!ans) return;
            var mapped = avoidWrongIndexes(indexesFromAnswer(ans, item.options), item.options, item.st);
            if (!mapped.length) return;
            item.st.prefetched = { answer: ans, from: 'ai' };
            item.st.aiCalls = (item.st.aiCalls || 0) + 1;
            hits += 1;
          });
          if (hits > 0) {
            state.lastAction = 'AI 批量返回 ' + hits + '/' + chunk.length + ' 题答案';
          }
          return totalHits + hits;
        });
      });
    });
    return seq;
  }

  function answerQuiz(force) {
    if (answering) return Promise.resolve({ ok: false, busy: true });
    if (!force && userIsEditing()) {
      state.lastAction = '检测到你正在手动编辑，已暂缓自动答题';
      return Promise.resolve({ ok: false, userEditing: true });
    }
    var now = Date.now();
    if (!force && now - lastAnswerAt < 2500) return Promise.resolve({ ok: false, throttled: true });
    lastAnswerAt = now;
    answering = true;

    var groups = findQuestionGroups();
    var processed = 0;
    var seq = prefetchBatchAnswers(groups);
    groups.forEach(function (g) {
      seq = seq.then(function () {
        return handleRoot(g.root).then(function (did) {
          if (did) processed += 1;
          return sleep(250);
        });
      });
    });

    return seq.then(function () {
      saveCache();
      if (!needsWork()) {
        // 作答完成后先停 800ms，让平台记上最后一次选择，再点提交（避免"选了就交"被判未完成）
        return sleep(800).then(function () {
          if (!maybeSubmitPage()) {
            var resume = findResumeButton();
            if (resume) { resume.click(); state.lastAction = '答题结束，恢复播放'; }
          }
          reportState();
          return { ok: true, answered: processed };
        });
      }
      reportState();
      return { ok: true, answered: processed };
    }).catch(function (e) {
      state.lastError = '答题流程异常：' + String((e && e.message) || e);
      return { ok: false, error: state.lastError };
    }).finally(function () { answering = false; });
  }

  /* ================= 诊断输出 ================= */

  function dumpQuestions() {
    var groups = findQuestionGroups();
    var lines = [];
    var isTop = true;
    try { isTop = window.top === window; } catch (e) { isTop = false; }
    lines.push('页面：' + location.href);
    lines.push('页面脚本版本：' + SCRIPT_VERSION);
    if (blankChapter.status) lines.push('章节状态：' + blankChapter.status);
    if (blankChapter.details) lines.push('正文浏览：' + blankChapter.details);
    lines.push('顶层帧：' + (isTop ? '是' : '否（子 frame）') + '｜视频：' + document.querySelectorAll('video').length + ' 个');
    lines.push('视频播放状态：' + videoSummary());
    lines.push('跨帧翻页请求：' + (nextRequestPending ? '等待响应' : '空闲'));
    lines.push('识别到题目：' + groups.length);
    lines.push('候选节点：.TiMu=' + document.querySelectorAll('.TiMu').length +
      ' .Zy_TItle=' + document.querySelectorAll('.Zy_TItle').length +
      ' .Zy_ulTop=' + document.querySelectorAll('.Zy_ulTop').length +
      ' li=' + document.querySelectorAll('li').length +
      ' input=' + document.querySelectorAll('input').length +
      ' video=' + document.querySelectorAll('video').length);
    groups.forEach(function (g, i) {
      var opts = collectOptions(g.root);
      var stem = getStem(g.root, opts);
      lines.push('---------- 第 ' + (i + 1) + ' 题 ----------');
      lines.push('容器：' + (g.root.tagName || '') + '.' + String(g.root.className || '').slice(0, 60));
      lines.push('题干[' + (validStem(stem) ? '有效' : '无效') + ']：' + stem.slice(0, 150));
      if (opts.length) {
        opts.forEach(function (o) {
          lines.push('  ' + o.letter + '. ' + o.text.slice(0, 50) +
            '｜选择器命中：' + (o.input ? 'input' : 'node') +
            '｜当前选中：' + (selectedState(o) ? '是' : '否'));
        });
      } else {
        var fields = collectFillInputs(g.root), mode = questionMode(g.root, opts, fields);
        lines.push('  ' + (mode.kind === 'essay' ? '论述/简答题' : '填空题') + '输入区：' + fields.length + ' 个' + (mode.minLength ? '｜至少 ' + mode.minLength + ' 字' : ''));
        fields.forEach(function (el, idx) { lines.push('  输入区 ' + (idx + 1) + '：' + el.tagName + (el.ownerDocument !== document ? '（iframe 富文本）' : el.hasAttribute('contenteditable') ? '（富文本）' : '') + '｜已写入 ' + writtenText(el).length + ' 字'); });
      }
    });
    var submit = findSubmitButton();
    lines.push('页面级提交按钮：' + (submit ? textOf(submit) : '无'));
    var nb = findNextButton(true);
    lines.push('下一节按钮：' + (nb
      ? (nb.tagName + ' class="' + String(nb.className || '').slice(0, 40) + '" 文本「' + textOf(nb) + '」')
      : '未找到') + (nb && nb.ownerDocument !== document ? '｜入口位于同源父/子页面' : '') +
      '｜本帧：' + (isTopFrame() ? '顶层' : '子帧'));
    lines.push('已提交标记：' + pageSubmitDone + '｜检测到结果页：' + resultsDetected());
    if (blankChapter.status) lines.push('章节状态：' + blankChapter.status);
    lines.push('最近动作：' + state.lastAction);
    if (state.lastError) lines.push('最近错误：' + state.lastError);

    var iframes = Array.prototype.slice.call(document.querySelectorAll('iframe'));
    lines.push('本帧 iframe 数量：' + iframes.length);
    if (isTop) {
      iframes.slice(0, 6).forEach(function (f) {
        lines.push('  iframe src=' + String(f.src || '(空)').slice(0, 120));
      });
    }

    if (!groups.length) {
      var cands = Array.prototype.slice.call(
        document.querySelectorAll('.TiMu, .Zy_TItle, .question, .subject, .ans-videoquiz, ul.Zy_ulTop')
      ).slice(0, 12);
      lines.push('未形成题目分组，候选元素（前 12 个）：');
      if (!cands.length) lines.push('  （页面上没有 .TiMu / .Zy_TItle / .question 等候选容器）');
      cands.forEach(function (el) {
        lines.push('  <' + (el.tagName || '') + ' class="' + String(el.className || '').slice(0, 40) + '">' +
          ' 选项候选=' + collectOptions(el).length +
          ' 输入框=' + collectFillInputs(el).length +
          ' 文本=' + String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 50));
      });
    }
    return lines.join('\n');
  }

  /** 导出脱敏后的 DOM 结构快照：移除脚本/样式/输入值/敏感 URL 参数，便于定位新题型并构建本地测试 fixture */
  function exportDomSnapshot() {
    var groups = findQuestionGroups();
    var root = document.body || document.documentElement;
    if (!root) return '';
    var copy = root.cloneNode(true);
    var stripSel = 'script, style, noscript, svg, video, audio, canvas, iframe';
    if (copy.querySelectorAll) {
      Array.prototype.forEach.call(copy.querySelectorAll(stripSel), function (el) { el.remove(); });
      Array.prototype.forEach.call(copy.querySelectorAll('input, textarea'), function (el) {
        el.removeAttribute('value');
        if (el.tagName === 'TEXTAREA') el.textContent = '';
      });
      Array.prototype.forEach.call(copy.querySelectorAll('*'), function (el) {
        if (!el.attributes) return;
        Array.prototype.slice.call(el.attributes).forEach(function (attr) {
          var name = String(attr.name || '').toLowerCase();
          if (/^on|^data-user|^data-stu|^data-token|^data-enc/.test(name) || name === 'style') {
            el.removeAttribute(attr.name);
          } else if ((name === 'href' || name === 'src') && attr.value && !/^data:image/i.test(attr.value)) {
            el.setAttribute(attr.name, String(attr.value).split(/[?#]/)[0]);
          } else if (name === 'src' && /^data:/i.test(attr.value || '')) {
            el.setAttribute(attr.name, '[data-uri]');
          }
        });
      });
    }
    var urlSafe = '';
    try { urlSafe = String(location.href || '').split(/[?#]/)[0]; } catch (e) { urlSafe = ''; }
    var html = String(copy.outerHTML || copy.innerHTML || '');
    // 脱敏邮箱、手机号与长数字串
    html = html
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
      .replace(/\b1[3-9]\d{9}\b/g, '[phone]')
      .replace(/\b\d{10,}\b/g, '[id]');
    if (html.length > 24000) html = html.slice(0, 24000) + '\n<!-- truncated -->';
    return '<!-- snapshot url=' + urlSafe + ' version=' + SCRIPT_VERSION + ' questions=' + groups.length + ' -->\n' + html;
  }

  /* ================= 设置与消息 ================= */

  function loadSettings() {
    try {
      chrome.storage.local.get(SETTINGS_KEY, function (data) {
        var stored = (data && data[SETTINGS_KEY]) || null;
        settings = migrateSettings(stored);
        // 发生迁移时回写一次，避免每次加载都重新迁移（也让 popup 显示一致）
        if (stored && JSON.stringify(stored) !== JSON.stringify(settings)) {
          try { chrome.storage.local.set({ [SETTINGS_KEY]: settings }); } catch (e2) { /* ignore */ }
        }
        applySpeed();
      });
    } catch (e) { /* 非扩展环境 */ }
  }

  function loadBank() {
    if (bankTried) return;
    bankTried = true;
    try {
      fetch(chrome.runtime.getURL('question_bank.json'))
        .then(function (r) { return r.json(); })
        .then(function (data) { bank = Array.isArray(data) ? data : []; })
        .catch(function () { bank = []; });
    } catch (e) { bank = []; }
  }

  /** 题库按需加载：默认 useBank=false，启动时不必给每个 frame 都拉一次文件 */
  function ensureBankLoaded() {
    if (settings.useBank && !bankTried) loadBank();
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return;
    if (msg.type === 'SETTINGS_UPDATED') {
      settings = Object.assign({}, DEFAULTS, msg.settings || {});
      applySpeed();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'GET_STATE') {
      ensureBankLoaded();
      var currentGroups = findQuestionGroups();
      var manualCount = 0;
      var pendingCount = 0;
      currentGroups.forEach(function (g) {
        var rst = rootStates.get(g.root);
        if (rst && rst.phase === 'manual') { manualCount += 1; return; }
        if (!rst || (rst.phase !== 'selected' && rst.phase !== 'submitted' && rst.phase !== 'done')) {
          pendingCount += 1;
        }
      });
      sendResponse({
        ok: true,
        state: {
          answered: state.answered,
          lastAction: state.lastAction,
          lastError: state.lastError,
          speed: state.speed,
          videoStatus: videoSummary(),
          mediaProgress: mediaProgressInfo(),
          scriptVersion: SCRIPT_VERSION,
          chapterStatus: blankChapter.status,
          documentStatus: blankChapter.details || '',
          hasVideo: videos().length > 0,
          hasAudio: hasVisibleAudio(),
          url: location.href,
          bank: bank.length,
          aiCalls: state.aiCalls,
          cacheHits: state.cacheHits,
          questions: currentGroups.length,
          pendingQuestions: pendingCount,
          manualQuestions: manualCount,
          submitted: pageSubmitDone,
          results: resultsDetected(),
          nextBtn: (function () {
            var b = findNextButton(true);
            return b ? (b.tagName + '.' + String(b.className || '').slice(0, 20)) : '';
          })()
        }
      });
      return;
    }
    if (msg.type === 'ACTION') {
      if (msg.action === 'APPLY_SPEED') { applySpeed(); sendResponse({ ok: true }); }
      else if (msg.action === 'ANSWER_NOW') {
        answerQuiz(true).then(function (r) { sendResponse(Object.assign({ ok: true }, r)); });
        return true;
      }
      else if (msg.action === 'DUMP') { sendResponse({ ok: true, dump: dumpQuestions() }); }
      else if (msg.action === 'DUMP_SNAPSHOT') { sendResponse({ ok: true, snapshot: exportDomSnapshot(), questions: findQuestionGroups().length }); }
      else if (msg.action === 'INSPECT_CONTENT') { sendResponse({ ok: true, content: contentSnapshot() }); }
      else if (msg.action === 'NEXT_CHAPTER') { sendResponse({ ok: clickNextChapter(msg.byUser === true) }); }
      else if (msg.action === 'SKIP_DIALOG') { skipDialogs(); sendResponse({ ok: true }); }
    }
  });

  /* ================= 启动 ================= */

  loadSettings();
  loadCache();
  try {
    if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area && area !== 'local') return;
        if (changes && changes[CACHE_KEY]) {
          cache = changes[CACHE_KEY].newValue || {};
          cacheDirty = false;
        }
        if (changes && changes[SETTINGS_KEY] && changes[SETTINGS_KEY].newValue) {
          settings = migrateSettings(changes[SETTINGS_KEY].newValue);
          applySpeed();
        }
      });
    }
  } catch (e) { /* 非扩展环境 */ }
  setInterval(tick, 2000);
  tick();

  // 记录用户手动输入/按键，避免自动答题在用户编辑期间抢焦点或覆盖草稿
  try {
    ['input', 'keydown', 'change'].forEach(function (evName) {
      document.addEventListener(evName, function (e) {
        if (e && e.isTrusted && isEditableElement(e.target)) {
          lastUserEditAt = Date.now();
        }
      }, true);
    });
  } catch (e) { /* 无 DOM 环境 */ }

  var moTimer = null;
  try {
    new MutationObserver(function () {
      if (moTimer) return;
      moTimer = setTimeout(function () {
        moTimer = null;
        if (settings.autoAnswer && !userIsEditing() && needsWork()) answerQuiz(false);
      }, 600);
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* 无 DOM 环境 */ }

  /* 供自动化测试导出 */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      norm: norm,
      tokensOf: tokensOf,
      letterAt: letterAt,
      cleanStem: cleanStem,
      validStem: validStem,
      richText: richText,
      collectImageUrls: collectImageUrls,
      stripOptionPrefix: stripOptionPrefix,
      buildPrompt: buildPrompt,
      buildBatchPrompt: buildBatchPrompt,
      isHardQuestion: isHardQuestion,
      parseModelAnswer: parseModelAnswer,
      parseBatchAnswer: parseBatchAnswer,
      resolveIndexes: resolveIndexes,
      indexesFromAnswer: indexesFromAnswer,
      lookupBank: lookupBank,
      collectOptions: collectOptions,
      collectFillInputs: collectFillInputs,
      questionMode: questionMode,
      freeTextValues: freeTextValues,
      writtenText: writtenText,
      getStem: getStem,
      findQuestionGroups: findQuestionGroups,
      selectedState: selectedState,
      clickOption: clickOption,
      verdictOf: verdictOf,
      findSubmitButton: findSubmitButton,
      findClickableByText: findClickableByText,
      findNextButton: findNextButton,
      clickNextChapter: clickNextChapter,
      ensureAdvance: ensureAdvance,
      findDialogs: findDialogs,
      classifyDialog: classifyDialog,
      pickDialogButton: pickDialogButton,
      skipDialogs: skipDialogs,
      checkChapterChange: checkChapterChange,
      dumpQuestions: dumpQuestions,
      exportDomSnapshot: exportDomSnapshot,
      manualWorkReason: manualWorkReason,
      hasFileUploadControl: hasFileUploadControl,
      hasFontObfuscation: hasFontObfuscation,
      lookupCache: lookupCache,
      userIsEditing: userIsEditing,
      answerQuiz: answerQuiz,
      isInlineQuiz: isInlineQuiz,
      isIdleSubframe: isIdleSubframe,
      maybeSubmitPage: maybeSubmitPage,
      autoSubmitTick: autoSubmitTick,
      state: state,
      settings: settings,
      __flags: function () { return { pageSubmitDone: pageSubmitDone, submitClickedAt: submitClickedAt }; },
      resultsDetected: resultsDetected,
      __resetDialogThrottle: function () { lastDialogActionAt = 0; lastAdvanceAt = 0; lastAskAt = 0; crossFrameLockUntil = 0; },
      __advanceLock: function () { return { lastAdvanceAt: lastAdvanceAt, crossFrameLockUntil: crossFrameLockUntil, allowed: advanceAllowed(0) }; },
      __rootStateOf: function (root) { return rootStates.get(root) || null; },
      needsWork: needsWork,
      __setSubmitted: function (v) { pageSubmitDone = !!v; if (!v) submitClickedAt = 0; return pageSubmitDone; },
      __simulateSubmit: function (agoMs) { submitClickedAt = Date.now() - (agoMs || 0); pageSubmitDone = false; return submitClickedAt; },
      __setSubmitGap: function (sec) { settings.submitGap = sec; return settings.submitGap; },
      // 测试用：原样合并，不走迁移（测试需要精确控制 submitGap 等值）
      __setSettings: function (s) { settings = Object.assign({}, DEFAULTS, s || {}); return settings; },
      __getCache: function () { return cache; },
      __setCache: function (c) { cache = c || {}; cacheDirty = false; return cache; },
      __migrate: function (s) { return migrateSettings(s); }
    };
  }
})();
