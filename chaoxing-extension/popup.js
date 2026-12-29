(function () {
  'use strict';

  var SETTINGS_KEY = 'cx_settings';
  var LLM_KEY = 'cx_llm';
  var CACHE_KEY = 'cx_answer_cache';

  // 默认值与迁移统一来自 shared.js（popup.html 里先于本脚本加载）
  var SHARED = (typeof window !== 'undefined' && window.CX_DEFAULTS) || null;
  var DEFAULTS = SHARED ? SHARED.DEFAULTS : {
    schemaVersion: 2,
    autoPlay: true, mute: true, speed: 1, autoNext: true, autoAnswer: true,
    useAI: true, batchAI: true, useBank: false, retry: 2, skipDialog: true, fillInputs: true,
    autoSubmitInlineQuiz: true, autoSubmitPage: false, submitGap: 3
  };
  var migrateSettings = SHARED ? SHARED.migrate : function (s) { return Object.assign({}, DEFAULTS, s || {}); };
  var exportBank = SHARED && SHARED.exportBank ? SHARED.exportBank : function () { return []; };
  var cacheStatsOf = SHARED && SHARED.cacheStats ? SHARED.cacheStats : function () { return { total: 0, exportable: 0 }; };

  var PRESETS = {
    zhipu: {
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      model: 'glm-4-flash',
      hint: '智谱 GLM-4-Flash 免费，国内直连，速率约 5 次/分钟。Key 在 open.bigmodel.cn 控制台创建。'
    },
    openrouter: {
      baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      hint: 'OpenRouter 免费额度：约 20 次/分钟、每日 50 次。模型名需带 :free，例如 openai/gpt-oss-120b:free；也可直接填 openrouter/free 由平台自动选免费模型。'
    },
    siliconflow: {
      baseUrl: 'https://api.siliconflow.cn/v1/chat/completions',
      model: 'Qwen/Qwen3-8B',
      hint: '硅基流动部分模型免费，模型名请在官网模型广场复制完整 ID。'
    },
    deepseek: {
      baseUrl: 'https://api.deepseek.com/chat/completions',
      model: 'deepseek-chat',
      hint: 'DeepSeek 为付费接口，价格低，答题准确率高。'
    },
    ollama: {
      baseUrl: 'http://127.0.0.1:11434/v1/chat/completions',
      model: 'qwen2.5:7b',
      hint: '本地 Ollama 免费，需先 `ollama pull qwen2.5:7b` 并保持 ollama serve 运行，API Key 留空。'
    },
    custom: null
  };

  function $(id) { return document.getElementById(id); }

  function setStatus(text) { $('status').textContent = text; }
  function setHint(text) { $('llmHint').textContent = text; }

  function setConn(on) {
    var dot = $('conn');
    dot.classList.toggle('on', !!on);
    dot.title = on ? '已连接当前页面' : '未连接（请刷新学习通页面）';
  }

  function activeTab() {
    return new Promise(function (resolve) {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        resolve(tabs && tabs[0]);
      });
    });
  }

  function sendToTab(msg) {
    return activeTab().then(function (tab) {
      return new Promise(function (resolve) {
        if (!tab) { setStatus('没有可用标签页'); setConn(false); resolve({}); return; }
        chrome.tabs.sendMessage(tab.id, msg, function (resp) {
          if (chrome.runtime.lastError) {
            setStatus('页面脚本未加载：请打开学习通课程页并刷新一次。');
            setConn(false);
            resolve({});
            return;
          }
          setConn(true);
          resolve(resp || {});
        });
      });
    });
  }

  function loadSettings() {
    chrome.storage.local.get(SETTINGS_KEY, function (data) {
      var stored = (data && data[SETTINGS_KEY]) || null;
      var s = migrateSettings(stored);
      $('autoPlay').checked = !!s.autoPlay;
      $('mute').checked = !!s.mute;
      $('autoNext').checked = !!s.autoNext;
      $('autoAnswer').checked = !!s.autoAnswer;
      $('useAI').checked = s.useAI !== false;
      if ($('batchAI')) $('batchAI').checked = s.batchAI !== false;
      $('useBank').checked = !!s.useBank;
      $('fillInputs').checked = s.fillInputs !== false;
      $('skipDialog').checked = !!s.skipDialog;
      if ($('autoSubmitInlineQuiz')) $('autoSubmitInlineQuiz').checked = s.autoSubmitInlineQuiz !== false;
      $('autoSubmitPage').checked = !!s.autoSubmitPage;
      $('submitGap').value = String(s.submitGap != null ? s.submitGap : 3);
      $('retry').value = String(s.retry | 0);
      markSpeed(s.speed);
    });
  }

  function loadLLM() {
    chrome.storage.local.get(LLM_KEY, function (data) {
      var c = (data && data[LLM_KEY]) || {};
      var provider = c.provider || 'zhipu';
      $('provider').value = provider;
      var preset = PRESETS[provider];
      $('baseUrl').value = c.baseUrl || (preset ? preset.baseUrl : '');
      $('model').value = c.model || (preset ? preset.model : '');
      $('apiKey').value = c.apiKey || '';
      if ($('fallbackBaseUrl')) $('fallbackBaseUrl').value = c.fallbackBaseUrl || '';
      if ($('fallbackModel')) $('fallbackModel').value = c.fallbackModel || '';
      if ($('fallbackApiKey')) $('fallbackApiKey').value = c.fallbackApiKey || '';
      if ($('fallbackBox') && c.fallbackBaseUrl && c.fallbackModel) $('fallbackBox').open = false;
      if (preset && preset.hint) setHint(preset.hint);
      // 还没配置 Key → 自动展开新手教程；已配置 → 收起，避免干扰
      var g = $('guide');
      if (g) g.open = !c.apiKey;
    });
  }

  function markSpeed(speed) {
    var btns = document.querySelectorAll('#speedGrid button');
    var num = parseFloat(speed);
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', parseFloat(btns[i].getAttribute('data-speed')) === num);
    }
    var hint = $('speedHint');
    if (hint) {
      if (num > 2) {
        hint.textContent = '⚠ 注意：' + num + 'x 高倍速可能触发学习通服务端风控（播完黄点不变绿），正式计分课程建议使用 1x–2x。';
        hint.style.color = '#ffd085';
      } else {
        hint.textContent = '点击即对当前页视频立即生效，并被持续维持。正式计分课程建议使用 1x–2x。';
        hint.style.color = '';
      }
    }
  }

  function currentSpeed() {
    var active = document.querySelector('#speedGrid button.active');
    return active ? parseFloat(active.getAttribute('data-speed')) : 1;
  }

  /** 安全取整数：空/非法时回落，不用 `|| 0`（否则合法值 0 会被误判） */
  function intOf(raw, fallback) {
    var n = parseInt(raw, 10);
    return isNaN(n) ? fallback : n;
  }

  function collectSettings() {
    return {
      schemaVersion: DEFAULTS.schemaVersion || 2,
      autoPlay: $('autoPlay').checked,
      mute: $('mute').checked,
      speed: currentSpeed(),
      autoNext: $('autoNext').checked,
      autoAnswer: $('autoAnswer').checked,
      useAI: $('useAI').checked,
      batchAI: $('batchAI') ? $('batchAI').checked : true,
      useBank: $('useBank').checked,
      fillInputs: $('fillInputs').checked,
      skipDialog: $('skipDialog').checked,
      autoSubmitInlineQuiz: $('autoSubmitInlineQuiz') ? $('autoSubmitInlineQuiz').checked : true,
      autoSubmitPage: $('autoSubmitPage').checked,
      submitGap: Math.max(0, intOf($('submitGap').value, DEFAULTS.submitGap)),
      retry: Math.max(0, intOf($('retry').value, DEFAULTS.retry))
    };
  }

  function saveSettings() {
    var s = collectSettings();
    return new Promise(function (resolve) {
      chrome.storage.local.set({ [SETTINGS_KEY]: s }, function () { resolve(s); });
    });
  }

  function saveLLM() {
    var cfg = {
      provider: $('provider').value,
      baseUrl: $('baseUrl').value.trim(),
      model: $('model').value.trim(),
      apiKey: $('apiKey').value.trim(),
      fallbackBaseUrl: $('fallbackBaseUrl') ? $('fallbackBaseUrl').value.trim() : '',
      fallbackModel: $('fallbackModel') ? $('fallbackModel').value.trim() : '',
      fallbackApiKey: $('fallbackApiKey') ? $('fallbackApiKey').value.trim() : ''
    };
    return new Promise(function (resolve) {
      chrome.storage.local.set({ [LLM_KEY]: cfg }, function () { resolve(cfg); });
    });
  }

  /** 跨 frame 聚合状态：由后台收集所有 frame 后取题目最多的那份 */
  function bestState() {
    return activeTab().then(function (tab) {
      if (!tab) return null;
      return new Promise(function (resolve) {
        chrome.runtime.sendMessage({ type: 'GET_BEST_STATE', tabId: tab.id }, function (resp) {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve((resp && resp.state) || null);
        });
      });
    });
  }

  function dumpAllFrames() {
    return activeTab().then(function (tab) {
      if (!tab) return {};
      return new Promise(function (resolve) {
        chrome.runtime.sendMessage({ type: 'DUMP_TAB', tabId: tab.id }, function (resp) {
          if (chrome.runtime.lastError) { resolve({}); return; }
          resolve(resp || {});
        });
      });
    });
  }

  function refreshCacheStats() {
    var el = $('cacheInfo');
    if (!el) return;
    chrome.storage.local.get(CACHE_KEY, function (data) {
      var raw = (data && data[CACHE_KEY]) || {};
      var st = cacheStatsOf(raw);
      el.textContent = '已缓存题目：' + st.total + ' 题（可导出有效题库 ' + st.exportable + ' 题）';
    });
  }

  function refreshState() {
    refreshCacheStats();
    bestState().then(function (st) {
      if (st) { renderState(st); return; }
      sendToTab({ type: 'GET_STATE' }).then(function (resp) { renderState((resp && resp.state) || {}); });
    });
  }

  var actionBusyUntil = 0;

  function formatSec(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + String(r).padStart(2, '0');
  }

  function renderVisualState(st) {
    st = st || {};
    var extVer = '';
    try { extVer = chrome.runtime.getManifest().version; } catch (e) { extVer = ''; }
    var verBadge = $('verBadge');
    if (verBadge) {
      var matched = !!st.scriptVersion && st.scriptVersion === extVer;
      verBadge.textContent = '脚本：' + (st.scriptVersion || '旧版');
      verBadge.className = 'badge ' + (matched ? 'ok' : 'warn');
    }
    var speedBadge = $('speedBadge');
    if (speedBadge) {
      speedBadge.textContent = '倍速：' + (st.speed != null && st.speed > 0 ? st.speed + 'x' : '-');
    }
    var totalQ = st.questions | 0;
    var manualQ = st.manualQuestions | 0;
    var quizBadge = $('quizBadge');
    if (quizBadge) {
      quizBadge.textContent = totalQ > 0
        ? ('题目：' + totalQ + (manualQ > 0 ? '（人工 ' + manualQ + '）' : ''))
        : '题目：0';
      quizBadge.className = 'badge ' + (manualQ > 0 ? 'warn' : (totalQ > 0 ? 'ok' : ''));
    }

    var videoWrap = $('videoBarWrap');
    var mp = st.mediaProgress;
    if (videoWrap) {
      if (mp && mp.duration > 0) {
        var vPct = Math.min(100, Math.max(0, Math.round((mp.current / mp.duration) * 100)));
        videoWrap.hidden = false;
        if ($('videoBarFill')) $('videoBarFill').style.width = vPct + '%';
        if ($('videoBarLabel')) {
          $('videoBarLabel').textContent = (mp.isAudio ? '音频 ' : '') + formatSec(mp.current) + ' / ' + formatSec(mp.duration) + ' (' + vPct + '%)';
        }
      } else {
        videoWrap.hidden = true;
      }
    }

    var quizWrap = $('quizBarWrap');
    if (quizWrap) {
      if (totalQ > 0) {
        var pendingQ = st.pendingQuestions != null ? Math.min(totalQ, Math.max(0, st.pendingQuestions | 0)) : Math.max(0, totalQ - (st.answered | 0));
        var doneQ = Math.max(0, totalQ - pendingQ - manualQ);
        var autoTotal = Math.max(0, totalQ - manualQ);
        var qPct = autoTotal > 0 ? Math.min(100, Math.round((doneQ / autoTotal) * 100)) : 100;
        quizWrap.hidden = false;
        if ($('quizBarFill')) $('quizBarFill').style.width = qPct + '%';
        if ($('quizBarLabel')) {
          $('quizBarLabel').textContent = doneQ + '/' + autoTotal + ' (' + qPct + '%)' + (manualQ > 0 ? ' · 人工 ' + manualQ : '');
        }
      } else {
        quizWrap.hidden = true;
      }
    }

    var errBanner = $('errorBanner');
    if (errBanner) {
      if (st.lastError) {
        errBanner.hidden = false;
        errBanner.textContent = '⚠ ' + st.lastError;
      } else {
        errBanner.hidden = true;
        errBanner.textContent = '';
      }
    }
  }

  function renderState(st) {
    st = st || {};
    renderVisualState(st);
    setStatus(
      '页面：' + (st.url || '-') +
      '\n检测到视频：' + (st.hasVideo ? '是' : '否') +
      (st.hasAudio ? '｜音频：是' : '') +
      '\n播放进度：' + (st.videoStatus || '-') +
      (st.chapterStatus ? '\n章节状态：' + st.chapterStatus : '') +
      (st.documentStatus ? '\n正文浏览：' + st.documentStatus : '') +
      '\n扩展版本：' + chrome.runtime.getManifest().version +
      '｜页面脚本：' + (st.scriptVersion || '旧版/未上报') +
      ((!st.scriptVersion || st.scriptVersion !== chrome.runtime.getManifest().version)
        ? '\n页面脚本需要更新：在扩展管理页重新加载本扩展，再点「更新页面脚本」。' : '') +
      '\n识别到题目：' + (st.questions | 0) +
      ((st.manualQuestions | 0) > 0 ? '（已保护需人工 ' + (st.manualQuestions | 0) + ' 题）' : '') +
      '\n当前倍速：' + (st.speed != null ? st.speed + 'x' : '-') +
      '\n已作答：' + (st.answered | 0) + ' 次（AI ' + (st.aiCalls | 0) + '，缓存 ' + (st.cacheHits | 0) + '）' +
      '\n已提交标记：' + (st.submitted ? '是' : '否') +
      '｜结果页：' + (st.results ? '是' : '否') +
      '｜下一节按钮：' + (st.nextBtn || '未找到') +
      '\n最近动作：' + (st.lastAction || '-') +
      (st.lastError ? '\n最近错误：' + st.lastError : '')
    );
  }

  document.querySelectorAll('#speedGrid button').forEach(function (btn) {
    btn.addEventListener('click', function () {
      markSpeed(btn.getAttribute('data-speed'));
      saveSettings().then(function (s) {
        return sendToTab({ type: 'SETTINGS_UPDATED', settings: s });
      }).then(function () {
        return sendToTab({ type: 'ACTION', action: 'APPLY_SPEED' });
      }).then(function () {
        setStatus('已应用倍速 ' + currentSpeed() + 'x');
      });
    });
  });

  $('provider').addEventListener('change', function () {
    var preset = PRESETS[$('provider').value];
    if (!preset) { setHint('自定义：填写任意 OpenAI 兼容的 /chat/completions 地址。'); return; }
    $('baseUrl').value = preset.baseUrl;
    $('model').value = preset.model;
    setHint(preset.hint);
  });

  var BUILTIN_ORIGINS = [
    'https://open.bigmodel.cn',
    'https://openrouter.ai',
    'https://api.siliconflow.cn',
    'https://api.deepseek.com',
    'http://localhost',
    'http://127.0.0.1'
  ];

  function ensureOriginPermission(baseUrl) {
    return new Promise(function (resolve) {
      if (!baseUrl || !chrome.permissions || !chrome.permissions.contains || !chrome.permissions.request) {
        resolve({ ok: true });
        return;
      }
      var parsed;
      try { parsed = new URL(baseUrl); } catch (e) { resolve({ ok: true }); return; }
      var origin = parsed.origin;
      var matchPattern = origin + '/*';
      var isBuiltin = BUILTIN_ORIGINS.some(function (b) { return origin === b || origin.indexOf(b + ':') === 0; });
      if (isBuiltin) { resolve({ ok: true }); return; }
      try {
        chrome.permissions.contains({ origins: [matchPattern] }, function (has) {
          if (chrome.runtime.lastError || has) { resolve({ ok: true }); return; }
          chrome.permissions.request({ origins: [matchPattern] }, function (granted) {
            if (chrome.runtime.lastError || !granted) {
              resolve({ ok: false, error: '未授予自定义接口域名权限：' + origin });
              return;
            }
            resolve({ ok: true });
          });
        });
      } catch (e) { resolve({ ok: true }); }
    });
  }

  $('btnSaveLLM').addEventListener('click', function () {
    saveLLM().then(function (cfg) {
      return ensureOriginPermission(cfg.baseUrl).then(function (perm) {
        if (!perm.ok) return perm;
        if (cfg.fallbackBaseUrl) return ensureOriginPermission(cfg.fallbackBaseUrl);
        return { ok: true };
      }).then(function (perm) {
        if (!perm.ok) setStatus('模型设置已保存，但' + perm.error);
        else setStatus('模型设置已保存：' + cfg.model + (cfg.fallbackModel ? '（备用：' + cfg.fallbackModel + '）' : ''));
      });
    });
  });

  $('btnTest').addEventListener('click', function () {
    setStatus('正在测试模型连接…');
    saveLLM().then(function (cfg) {
      return ensureOriginPermission(cfg.baseUrl);
    }).then(function (perm) {
      if (!perm.ok) { setStatus('测试失败：' + perm.error); return; }
      chrome.runtime.sendMessage({ type: 'LLM_TEST' }, function (resp) {
        if (chrome.runtime.lastError) { setStatus('测试失败：' + chrome.runtime.lastError.message); return; }
        if (resp && resp.ok) {
          setStatus('连接成功：' + (resp.model || '') + ' 返回「' + String(resp.answer).trim().slice(0, 40) + '」');
          var g = $('guide');
          if (g) g.open = false;   // 配好了就收起教程
        } else {
          setStatus('连接失败：' + ((resp && resp.error) || '未知错误') +
            '\n（不会配？点上方「📖 新手教程」按步骤来）');
        }
      });
    });
  });

  $('btnSave').addEventListener('click', function () {
    saveSettings().then(function (s) {
      return sendToTab({ type: 'SETTINGS_UPDATED', settings: s });
    }).then(function () {
      setStatus('设置已保存');
    });
  });

  $('btnRefresh').addEventListener('click', refreshState);

  $('btnRefreshPage').addEventListener('click', function () {
    activeTab().then(function (tab) {
      if (!tab || !/^https?:\/\/([^/]+\.)?chaoxing\.com(?:\/|$)/i.test(tab.url || '')) {
        setStatus('请先切换到学习通课程页');
        return;
      }
      chrome.tabs.reload(tab.id, { bypassCache: true }, function () {
        if (chrome.runtime.lastError) {
          setStatus('页面刷新失败：' + chrome.runtime.lastError.message);
          return;
        }
        setStatus('课程页已刷新。请重新打开弹窗，确认页面脚本版本与扩展版本一致。');
      });
    });
  });

  $('btnSpeedNow').addEventListener('click', function () {
    sendToTab({ type: 'ACTION', action: 'APPLY_SPEED' }).then(function () {
      setStatus('倍速已应用：' + currentSpeed() + 'x');
    });
  });

  $('btnAnswer').addEventListener('click', function () {
    actionBusyUntil = Date.now() + 60000;
    setStatus('正在跨帧定位题目并作答…');
    activeTab().then(function (tab) {
      if (!tab) {
        actionBusyUntil = 0;
        setStatus('没有可用标签页');
        return;
      }
      chrome.runtime.sendMessage({ type: 'ANSWER_TAB', tabId: tab.id }, function (resp) {
        actionBusyUntil = 0;
        if (chrome.runtime.lastError || !resp) {
          sendToTab({ type: 'ACTION', action: 'ANSWER_NOW' }).then(function (r) {
            if (r && r.ok) setStatus('本次已处理题目数：' + (r.answered | 0));
            else setStatus('答题未执行：' + ((r && (r.error || (r.busy ? '当前正在答题中' : '已限流，稍后重试'))) || '未知原因'));
            refreshState();
          });
          return;
        }
        if (resp.ok) {
          setStatus('本次已处理题目数：' + (resp.answered | 0) +
            (resp.frames > 1 ? '（覆盖 ' + resp.frames + ' 个题目帧）' :
              (resp.frameId != null && resp.frameId > 0 ? '（来自子帧 ' + resp.frameId + '）' : '')));
        } else {
          setStatus('答题未执行：' + ((resp.error || (resp.busy ? '当前正在答题中' : '已限流，稍后重试')) || '未知原因'));
        }
        refreshState();
      });
    });
  });

  $('btnNext').addEventListener('click', function () {
    sendToTab({ type: 'ACTION', action: 'NEXT_CHAPTER', byUser: true }).then(function (resp) {
      setStatus(resp.ok ? '已触发下一节' : '未找到下一节入口');
    });
  });

  if ($('btnExportCache')) {
    $('btnExportCache').addEventListener('click', function () {
      chrome.storage.local.get(CACHE_KEY, function (data) {
        var raw = (data && data[CACHE_KEY]) || {};
        var list = exportBank(raw);
        if (!list.length) {
          setStatus('暂无可导出的缓存题目（请先用扩展作答生成带题干的缓存记录）');
          return;
        }
        var json = JSON.stringify(list, null, 2);
        try { window.__lastExportedBank = list; } catch (e0) { /* ignore */ }
        var downloaded = false;
        try {
          var urlApi = (window.URL && window.URL.createObjectURL) ? window.URL : (typeof URL !== 'undefined' ? URL : null);
          var BlobCtor = window.Blob || (typeof Blob !== 'undefined' ? Blob : null);
          if (urlApi && urlApi.createObjectURL && BlobCtor) {
            var blob = new BlobCtor([json], { type: 'application/json;charset=utf-8' });
            var href = urlApi.createObjectURL(blob);
            var a = document.createElement('a');
            var d = new Date();
            var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
            a.href = href;
            a.download = 'chaoxing_question_bank_' + stamp + '.json';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { try { urlApi.revokeObjectURL(href); } catch (e2) { /* ignore */ } }, 1000);
            downloaded = true;
          }
        } catch (e) { downloaded = false; }
        if (!downloaded && $('dumpBox')) {
          $('dumpBox').value = json;
        }
        setStatus('已导出题库 JSON：共 ' + list.length + ' 题' +
          (downloaded ? '（可直接用于 study_helper.py）' : '（已输出到下方文本框）'));
      });
    });
  }

  if ($('btnClearCache')) {
    $('btnClearCache').addEventListener('click', function () {
      chrome.storage.local.set({ [CACHE_KEY]: {} }, function () {
        refreshCacheStats();
        setStatus('已清空本地答题缓存');
      });
    });
  }

  if ($('btnSnapshot')) {
    $('btnSnapshot').addEventListener('click', function () {
      $('dumpBox').value = '正在生成脱敏快照…';
      activeTab().then(function (tab) {
        if (!tab) { setStatus('没有可用标签页'); return; }
        chrome.runtime.sendMessage({ type: 'SNAPSHOT_TAB', tabId: tab.id }, function (resp) {
          if (chrome.runtime.lastError || !resp || !resp.snapshot) {
            setStatus('快照导出失败：未收到页面脚本响应');
            return;
          }
          $('dumpBox').value = resp.snapshot;
          setStatus('脱敏 DOM 快照已生成：扫描 ' + (resp.frames | 0) + ' 个 frame，识别 ' + (resp.questions | 0) + ' 道题');
        });
      });
    });
  }

  $('btnDump').addEventListener('click', function () {
    $('dumpBox').value = '正在解析…';
    dumpAllFrames().then(function (resp) {
      if (resp && resp.dump) {
        $('dumpBox').value = resp.dump;
        setStatus('诊断完成：扫描 ' + (resp.frames | 0) + ' 个 frame，最多识别到 ' + (resp.questions | 0) + ' 道题');
      } else {
        $('dumpBox').value = '未获取到任何 frame 的解析结果。\n' +
          '1) 确认已在 edge://extensions 点了「重新加载」\n' +
          '2) 然后 Ctrl+F5 刷新当前学习通页面（旧页面不会自动换脚本）\n' +
          '3) 再点一次「诊断题目」';
        setStatus('诊断失败：未收到页面脚本响应');
      }
    });
  });

  try {
    var ver = chrome.runtime.getManifest().version;
    if ($('ver')) $('ver').textContent = 'v' + ver;
  } catch (e) { /* 非扩展环境 */ }

  loadSettings();
  loadLLM();
  refreshState();

  var liveTimer = null;
  if (typeof setInterval === 'function') {
    liveTimer = setInterval(function () {
      if (Date.now() < actionBusyUntil) return;
      refreshState();
    }, 1500);
    window.addEventListener('pagehide', function () { if (liveTimer) { clearInterval(liveTimer); liveTimer = null; } });
    window.addEventListener('unload', function () { if (liveTimer) { clearInterval(liveTimer); liveTimer = null; } });
  }
})();
