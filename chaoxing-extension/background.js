'use strict';

/* ================= 大模型调用（后台代理，避免页面 CSP 限制） ================= */

var CFG_KEY = 'cx_llm';

/* 按 tab + frame 聚合内容脚本上报的状态，用于定位"有题目的那个 frame" */
var tabFrames = {};
var FRAME_TTL = 15000;

function handleFrameState(sender, st) {
  var tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || !st) return;
  var frameId = sender.frameId == null ? 0 : sender.frameId;
  tabFrames[tabId] = tabFrames[tabId] || {};
  tabFrames[tabId][frameId] = { state: st, ts: Date.now() };
}

function bestFrame(tabId) {
  var m = tabFrames[tabId] || {};
  var best = null;
  Object.keys(m).forEach(function (k) {
    var e = m[k];
    if (Date.now() - e.ts > FRAME_TTL) return;
    var score = scoreOfState(e.state);
    if (!best || score > best.score) {
      best = { frameId: parseInt(k, 10), state: e.state, score: score };
    }
  });
  return best;
}

/** 向 tab 内所有 frame 广播并收集全部响应（chrome.tabs.sendMessage 单响应拿不全） */
function collectFromFrames(tabId, message, maxFrames) {
  return new Promise(function (resolve) {
    var finished = false;
    function finish(list) {
      if (finished) return;
      finished = true;
      resolve(list);
    }

    function askAll(ids) {
      var results = [];
      var pending = ids.length;
      if (!pending) { finish(results); return; }
      ids.forEach(function (fid) {
        try {
          chrome.tabs.sendMessage(tabId, message, { frameId: fid }, function (resp) {
            if (!chrome.runtime.lastError && resp) results.push({ frameId: fid, resp: resp });
            pending -= 1;
            if (pending === 0) finish(results);
          });
        } catch (e) {
          pending -= 1;
          if (pending === 0) finish(results);
        }
      });
      setTimeout(function () { finish(results); }, 2500);
    }

    function fallbackIds() {
      var ids = [];
      for (var i = 0; i < (maxFrames || 8); i++) ids.push(i);
      return ids;
    }

    if (chrome.webNavigation && chrome.webNavigation.getAllFrames) {
      try {
        chrome.webNavigation.getAllFrames({ tabId: tabId }, function (frames) {
          if (chrome.runtime.lastError || !frames || !frames.length) {
            askAll(fallbackIds());
            return;
          }
          askAll(frames.map(function (f) { return f.frameId; }));
        });
      } catch (e) {
        askAll(fallbackIds());
      }
    } else {
      askAll(fallbackIds());
    }
  });
}

var nextByTab = {};

/** 定向检查课程下的资料帧。仅询问地址和父页都匹配的后代帧，不广播滚动操作。 */
function inspectContentFrame(tabId, fromFrame, url, parentUrl) {
  return new Promise(function (resolve) {
    var finished = false;
    var timer = setTimeout(function () { finish({ ok: false, error: '资料帧检查超时' }); }, 3000);
    function finish(value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(value);
    }
    if (!chrome.webNavigation || !chrome.webNavigation.getAllFrames) {
      finish({ ok: false, error: '资料帧枚举不可用' }); return;
    }
    try {
      chrome.webNavigation.getAllFrames({ tabId: tabId }, function (frames) {
        if (finished) return;
        if (chrome.runtime.lastError || !frames) { finish({ ok: false, error: '资料帧枚举失败' }); return; }
        var byId = {};
        frames.forEach(function (f) { byId[f.frameId] = f; });
        var targets = frames.filter(function (f) {
          if (f.frameId === fromFrame || f.url !== url) return false;
          var parent = byId[f.parentFrameId];
          if (!parent || parent.url !== parentUrl) return false;
          for (var p = parent, depth = 0; p && depth < 16; p = byId[p.parentFrameId], depth++) {
            if (p.frameId === fromFrame) return true;
          }
          return false;
        });
        if (!targets.length) { finish({ ok: false, error: '未找到对应资料帧' }); return; }
        var contents = [], pending = targets.length;
        targets.forEach(function (f) {
          try { chrome.tabs.sendMessage(tabId, { type: 'ACTION', action: 'INSPECT_CONTENT' }, { frameId: f.frameId }, function (resp) {
            if (finished) return;
            if (chrome.runtime.lastError || !resp || !resp.ok || !resp.content) {
              finish({ ok: false, error: '资料帧脚本未响应' }); return;
            }
            contents.push({ frameId: f.frameId, content: resp.content });
            pending -= 1;
            if (!pending) {
              contents.sort(function (a, b) { return a.frameId - b.frameId; });
              var blocked = contents.find(function (c) { return c.content.reason; });
              var kind = contents.some(function (c) { return c.content.kind === 'document'; }) ? 'document' :
                contents.some(function (c) { return c.content.kind === 'reading'; }) ? 'reading' : 'empty';
              finish({ ok: true, content: {
                reason: blocked ? blocked.content.reason : '', kind: kind,
                signature: contents.map(function (c) { return c.frameId + ':' + c.content.signature; }).join('|'),
                identity: contents.map(function (c) { return c.frameId + ':' + (c.content.identity || c.content.signature); }).join('|'),
                documentMode: contents.some(function (c) { return c.content.documentMode; }),
                ready: contents.every(function (c) { return c.content.ready === true; })
              } });
            }
          }); } catch (e) { finish({ ok: false, error: String(e.message || e) }); }
        });
      });
    } catch (e) { finish({ ok: false, error: String(e.message || e) }); }
  });
}

/** 按顺序询问其它帧，优先顶层；只有收到点击确认才报告成功。
    首个成功后停止，同一 tab 的并发请求共用一次查找，避免多帧同时翻页。 */
function forwardNextToOthers(tabId, excludeFrame) {
  var navigation = nextByTab[tabId] || (nextByTab[tabId] = { pending: null, until: 0 });
  if (navigation.pending) return navigation.pending;
  if (Date.now() < navigation.until) return Promise.resolve({ ok: true, advanced: false, cooldown: true });

  function frameIds() {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(fallback, 1500);
      function finish(ids) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ids.filter(function (id, i) { return id !== excludeFrame && ids.indexOf(id) === i; })
          .sort(function (a, b) { return a - b; }));
      }
      function fallback() {
        var ids = [];
        for (var i = 0; i < 8; i++) ids.push(i);
        finish(ids);
      }
      if (chrome.webNavigation && chrome.webNavigation.getAllFrames) {
        try {
          chrome.webNavigation.getAllFrames({ tabId: tabId }, function (frames) {
            if (chrome.runtime.lastError || !frames || !frames.length) { fallback(); return; }
            finish(frames.map(function (f) { return f.frameId; }));
          });
        } catch (e) { fallback(); }
      } else { fallback(); }
    });
  }

  function askFrame(fid) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { finish({ timedOut: true }); }, 1000);
      function finish(resp) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(resp);
      }
      try {
        chrome.tabs.sendMessage(tabId, { type: 'ACTION', action: 'NEXT_CHAPTER', byUser: false },
          { frameId: fid }, function (resp) {
            finish(chrome.runtime.lastError ? null : resp);
          });
      } catch (e) { finish(null); }
    });
  }

  navigation.pending = frameIds().then(function (ids) {
    function next(i) {
      if (i >= ids.length) return { ok: false, advanced: false, error: '未找到可用下一节入口' };
      return askFrame(ids[i]).then(function (resp) {
        if (resp && resp.ok) {
          navigation.until = Date.now() + 4000;
          return { ok: true, advanced: true, frameId: ids[i] };
        }
        // 未收到响应时先停止，避免该帧已点击但来不及确认，又去点击下一帧。
        if (resp && resp.timedOut) return { ok: false, advanced: false, error: '翻页响应超时' };
        return next(i + 1);
      });
    }
    return next(0);
  }).finally(function () { navigation.pending = null; });
  return navigation.pending;
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener(function (tabId) { delete tabFrames[tabId]; delete nextByTab[tabId]; });
}

function scoreOfState(st) {
  if (!st) return -1;
  return (st.questions || 0) * 100 + (st.hasVideo || st.hasAudio ? 10 : 0) + (st.chapterStatus ? 1 : 0);
}

function scoreOfDump(text) {
  if (!text) return -1;
  var m = String(text).match(/识别到题目：(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

var DEFAULTS = {
  baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  apiKey: '',
  model: 'glm-4-flash',
  fallbackBaseUrl: '',
  fallbackModel: '',
  fallbackApiKey: '',
  timeoutMs: 30000,
  maxRetries: 2,
  temperature: 0
};

function getConfig() {
  return new Promise(function (resolve) {
    chrome.storage.local.get(CFG_KEY, function (data) {
      resolve(Object.assign({}, DEFAULTS, (data && data[CFG_KEY]) || {}));
    });
  });
}

function isLocal(url) {
  return /localhost|127\.0\.0\.1|\[::1\]/.test(url || '');
}

function isVisionModel(model) {
  return /(?:^|[-_/:.])(vl|vision|4v|4o|omni|gemini|claude-3|claude-sonnet-4|claude-opus-4|pixtral|llava|minicpm-v|internvl|qvq)(?:$|[-_/:.0-9])/i.test(String(model || ''));
}

function attachImagesToMessages(messages, images) {
  if (!Array.isArray(messages) || !Array.isArray(images) || !images.length) return messages;
  var out = messages.map(function (m) { return Object.assign({}, m); });
  for (var i = out.length - 1; i >= 0; i--) {
    if (out[i] && out[i].role === 'user' && typeof out[i].content === 'string') {
      var parts = [{ type: 'text', text: out[i].content }];
      images.slice(0, 3).forEach(function (url) {
        if (url) parts.push({ type: 'image_url', image_url: { url: url } });
      });
      out[i].content = parts;
      return out;
    }
  }
  return messages;
}

function extractContent(data) {
  if (!data) return '';
  if (data.choices && data.choices.length) {
    var ch = data.choices[0];
    if (ch.message && typeof ch.message.content === 'string') return ch.message.content;
    if (ch.message && Array.isArray(ch.message.content)) {
      return ch.message.content.map(function (p) { return (p && p.text) || ''; }).join('');
    }
    if (typeof ch.text === 'string') return ch.text;
  }
  if (typeof data.output_text === 'string') return data.output_text;
  if (data.data && typeof data.data.answer === 'string') return data.data.answer;
  if (typeof data.result === 'string') return data.result;
  return '';
}

function chatOnce(cfg, messages, maxTokens) {
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, cfg.timeoutMs || 30000);
  var headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
  var body = {
    model: cfg.model,
    messages: messages,
    temperature: cfg.temperature == null ? 0 : cfg.temperature,
    max_tokens: maxTokens || 600,
    stream: false
  };
  return fetch(cfg.baseUrl, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(body),
    signal: controller.signal
  }).then(function (res) {
    return res.text().then(function (text) {
      if (!res.ok) {
        var err = new Error('HTTP ' + res.status + '：' + String(text).slice(0, 200));
        err.status = res.status;
        if (res.status === 429 && res.headers && typeof res.headers.get === 'function') {
          var ra = parseFloat(res.headers.get('retry-after'));
          if (isFinite(ra) && ra > 0) err.retryAfterMs = Math.min(8000, Math.max(800, Math.round(ra * 1000)));
        }
        throw err;
      }
      var data = JSON.parse(text);
      var content = extractContent(data);
      if (!content) throw new Error('响应中没有可用内容：' + String(text).slice(0, 120));
      return content;
    });
  }).finally(function () { clearTimeout(timer); });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function chat(cfg, messages, maxTokens, images) {
  var max = cfg.maxRetries == null ? 2 : parseInt(cfg.maxRetries, 10) || 0;
  var attempt = 0;
  var lastErr = null;
  var useVision = Array.isArray(images) && images.length > 0 && (cfg.enableVision === true || isVisionModel(cfg.model));
  var activeMessages = useVision ? attachImagesToMessages(messages, images) : messages;

  function run() {
    return chatOnce(cfg, activeMessages, maxTokens).then(function (content) {
      return { ok: true, answer: content, model: cfg.model };
    }).catch(function (e) {
      lastErr = e;
      var status = e && e.status;
      // 若多模态图文格式被接口拒绝（400/415/422），自动降级回纯文本提示词重试一次
      if (useVision && (status === 400 || status === 415 || status === 422)) {
        useVision = false;
        activeMessages = messages;
        return run();
      }
      // 鉴权、参数类错误不重试；429 与网络/超时可退避重试
      if (status && status >= 400 && status < 500 && status !== 429) {
        return { ok: false, error: (e && e.message) || '请求失败', status: status };
      }
      attempt += 1;
      if (attempt > max) return { ok: false, error: (lastErr && lastErr.message) || '请求失败' };
      var delay = (e && e.retryAfterMs) ? e.retryAfterMs : (800 * attempt);
      return sleep(delay).then(run);
    });
  }

  return run();
}

function buildFallbackConfig(cfg) {
  if (!cfg || !cfg.fallbackBaseUrl || !cfg.fallbackModel) return null;
  if (!cfg.fallbackApiKey && !isLocal(cfg.fallbackBaseUrl)) return null;
  return {
    baseUrl: cfg.fallbackBaseUrl,
    model: cfg.fallbackModel,
    apiKey: cfg.fallbackApiKey || '',
    timeoutMs: cfg.timeoutMs || 30000,
    maxRetries: 1,
    temperature: cfg.temperature == null ? 0 : cfg.temperature
  };
}

function extractChoiceKey(rawText) {
  var raw = String(rawText == null ? '' : rawText).normalize('NFKC').trim();
  if (!raw) return '';
  var m = raw.match(/\{[\s\S]*\}/);
  var val = raw;
  if (m) {
    try {
      var parsed = JSON.parse(m[0]);
      var v = parsed.answer != null ? parsed.answer : (parsed.answers != null ? parsed.answers : parsed.result);
      if (Array.isArray(v)) val = v.join(',');
      else if (v != null) val = String(v);
    } catch (e) { /* fallback to raw */ }
  }
  var letters = val.toUpperCase().match(/[A-Z]/g);
  if (letters && letters.length && /^[A-Za-z\s,，、;；]+$/.test(val.trim())) {
    return Array.from(new Set(letters)).sort().join(',');
  }
  return val.replace(/\s+/g, '').toLowerCase();
}

function chatWithFallback(cfg, messages, maxTokens, images) {
  return chat(cfg, messages, maxTokens, images).then(function (res) {
    if (res && res.ok) return res;
    var fb = buildFallbackConfig(cfg);
    if (!fb) return res;
    return chat(fb, messages, maxTokens, images).then(function (fbRes) {
      if (fbRes && fbRes.ok) {
        fbRes.usedFallback = true;
        return fbRes;
      }
      return fbRes || res;
    });
  });
}

function chatCrossCheck(cfg, messages, maxTokens, images) {
  var fb = buildFallbackConfig(cfg);
  if (!fb) return chatWithFallback(cfg, messages, maxTokens, images);
  return Promise.all([
    chat(cfg, messages, maxTokens, images),
    chat(fb, messages, maxTokens, images)
  ]).then(function (pair) {
    var p = pair[0], b = pair[1];
    if (p && p.ok && (!b || !b.ok)) return p;
    if ((!p || !p.ok) && b && b.ok) { b.usedFallback = true; return b; }
    if (!p || !p.ok) return p || b;
    var kp = extractChoiceKey(p.answer);
    var kb = extractChoiceKey(b.answer);
    if (kp && kb && kp === kb) {
      return { ok: true, answer: p.answer, model: cfg.model + '+' + fb.model, crossChecked: true, agreed: true };
    }
    var arbMessages = messages.concat([
      {
        role: 'user',
        content: '两位助手给出了不同答案，请逐项重新核对题干、否定词与选项，给出唯一最终答案。\n' +
          '模型A（' + cfg.model + '）：' + String(p.answer).slice(0, 400) + '\n' +
          '模型B（' + fb.model + '）：' + String(b.answer).slice(0, 400) + '\n' +
          '请只输出 JSON：{"reason":"核对依据","answer":"最终字母或答案"}'
      }
    ]);
    return chat(cfg, arbMessages, maxTokens || 600, images).then(function (arb) {
      if (arb && arb.ok) {
        return { ok: true, answer: arb.answer, model: cfg.model + '(仲裁)', crossChecked: true, agreed: false };
      }
      return p;
    });
  });
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !msg.type) return;

  if (msg.type === 'FRAME_STATE') {
    handleFrameState(sender, msg.state);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'GET_FRAME_CONTENT') {
    var contentTabId = sender && sender.tab && sender.tab.id;
    if (contentTabId == null) { sendResponse({ ok: false, error: '缺少 tabId' }); return; }
    inspectContentFrame(contentTabId, sender.frameId == null ? 0 : sender.frameId, msg.url, msg.parentUrl).then(sendResponse);
    return true;
  }

  /* 子 frame 提交完测验后，通知同 tab 的其它 frame 去点"下一节"（目录树多在主 frame）。
     必须排除请求方自己：否则本帧既发了请求、又收到广播，会连点两次导致跳两节。 */
  if (msg.type === 'GOTO_NEXT') {
    var gotoId = sender && sender.tab && sender.tab.id;
    if (gotoId == null) { sendResponse({ ok: false, error: '缺少 tabId' }); return; }
    var fromFrame = sender && sender.frameId != null ? sender.frameId : -1;
    forwardNextToOthers(gotoId, fromFrame).then(sendResponse).catch(function (e) {
      sendResponse({ ok: false, advanced: false, error: String(e.message || e) });
    });
    return true;
  }

  if (msg.type === 'GET_BEST_FRAME') {
    var tabId = msg.tabId != null ? msg.tabId : (sender && sender.tab && sender.tab.id);
    var best = tabId == null ? null : bestFrame(tabId);
    sendResponse({ ok: true, frameId: best ? best.frameId : null, state: best ? best.state : null });
    return;
  }

  /* 跨 frame 聚合状态：取"题目最多"的帧，避免读到没有题目的主 frame */
  if (msg.type === 'GET_BEST_STATE') {
    var tid = msg.tabId != null ? msg.tabId : (sender && sender.tab && sender.tab.id);
    if (tid == null) { sendResponse({ ok: false, error: '缺少 tabId' }); return; }
    collectFromFrames(tid, { type: 'GET_STATE' }, 24).then(function (list) {
      var bestState = null;
      var bestScore = -1;
      var bestFid = null;
      list.forEach(function (item) {
        var st = item.resp && item.resp.state;
        var sc = scoreOfState(st);
        if (sc > bestScore) { bestScore = sc; bestState = st; bestFid = item.frameId; }
      });
      if (!bestState && tabFrames[tid]) {
        var known = bestFrame(tid);
        if (known) { bestState = known.state; bestFid = known.frameId; }
      }
      sendResponse({ ok: true, state: bestState, frameId: bestFid, frames: list.length });
    });
    return true;
  }

  /* 跨 frame 定位题目帧并执行「一键答题」，汇总所有题目帧的实际作答结果，
     避免 chrome.tabs.sendMessage 只收到顶层空帧返回的 answered:0 */
  if (msg.type === 'ANSWER_TAB') {
    var answerTid = msg.tabId != null ? msg.tabId : (sender && sender.tab && sender.tab.id);
    if (answerTid == null) { sendResponse({ ok: false, answered: 0, error: '缺少 tabId' }); return; }
    collectFromFrames(answerTid, { type: 'GET_STATE' }, 24).then(function (list) {
      var targets = list.filter(function (item) {
        return item.resp && item.resp.state && (item.resp.state.questions | 0) > 0;
      });
      if (!targets.length) {
        var cachedBest = bestFrame(answerTid);
        if (cachedBest && cachedBest.state && (cachedBest.state.questions | 0) > 0) {
          targets = [{ frameId: cachedBest.frameId, resp: { state: cachedBest.state } }];
        }
      }
      if (!targets.length) {
        sendResponse({ ok: false, answered: 0, frames: list.length, error: '未在任何帧中检测到可作答题目' });
        return;
      }
      var answeredTotal = 0;
      var anyOk = false;
      var anyBusy = false;
      var anyThrottled = false;
      var errors = [];
      var pending = targets.length;
      var finished = false;
      var timer = setTimeout(function () {
        if (finished) return;
        finished = true;
        sendResponse({
          ok: anyOk,
          answered: answeredTotal,
          frames: targets.length,
          frameId: targets[0].frameId,
          error: anyOk ? '' : '答题等待超时'
        });
      }, 60000);

      function doneOne() {
        pending -= 1;
        if (pending > 0 || finished) return;
        finished = true;
        clearTimeout(timer);
        var errMsg = '';
        if (!anyOk) {
          if (errors.length) errMsg = errors[0];
          else if (anyBusy) errMsg = '当前正在答题中';
          else if (anyThrottled) errMsg = '已限流，稍后重试';
          else errMsg = '答题未执行';
        }
        sendResponse({
          ok: anyOk,
          answered: answeredTotal,
          busy: !anyOk && anyBusy,
          throttled: !anyOk && anyThrottled,
          frames: targets.length,
          frameId: targets[0].frameId,
          error: errMsg
        });
      }

      targets.forEach(function (target) {
        try {
          chrome.tabs.sendMessage(answerTid, { type: 'ACTION', action: 'ANSWER_NOW' }, { frameId: target.frameId }, function (resp) {
            if (!chrome.runtime.lastError && resp) {
              if (resp.ok) {
                anyOk = true;
                answeredTotal += (resp.answered | 0);
              } else {
                if (resp.busy) anyBusy = true;
                if (resp.throttled) anyThrottled = true;
                if (resp.error) errors.push(resp.error);
              }
            } else if (chrome.runtime.lastError) {
              errors.push(chrome.runtime.lastError.message || '帧通信失败');
            }
            doneOne();
          });
        } catch (e) {
          errors.push(String((e && e.message) || e));
          doneOne();
        }
      });
    });
    return true;
  }

  /* 跨 frame 收集诊断信息，返回题目最多的那份 */
  if (msg.type === 'SNAPSHOT_TAB') {
    var snapTid = msg.tabId != null ? msg.tabId : (sender && sender.tab && sender.tab.id);
    if (snapTid == null) { sendResponse({ ok: false, error: '缺少 tabId' }); return; }
    collectFromFrames(snapTid, { type: 'ACTION', action: 'DUMP_SNAPSHOT' }, 24).then(function (list) {
      var bestSnap = null;
      var bestScore = -1;
      list.forEach(function (item) {
        var s = item.resp && item.resp.snapshot;
        var sc = (item.resp && (item.resp.questions | 0)) || 0;
        if (s && sc > bestScore) { bestScore = sc; bestSnap = s; }
      });
      sendResponse({ ok: !!bestSnap, snapshot: bestSnap, frames: list.length, questions: bestScore < 0 ? 0 : bestScore });
    });
    return true;
  }

  /* 跨 frame 收集诊断信息，返回题目最多的那份 */
  if (msg.type === 'DUMP_TAB') {
    var tid2 = msg.tabId != null ? msg.tabId : (sender && sender.tab && sender.tab.id);
    if (tid2 == null) { sendResponse({ ok: false, error: '缺少 tabId' }); return; }
    collectFromFrames(tid2, { type: 'ACTION', action: 'DUMP' }, 24).then(function (list) {
      var bestDump = null;
      var bestScore = -1;
      list.forEach(function (item) {
        var d = item.resp && item.resp.dump;
        var sc = scoreOfDump(d);
        if (sc > bestScore) { bestScore = sc; bestDump = d; }
      });
      sendResponse({
        ok: true,
        dump: bestDump,
        frames: list.length,
        questions: bestScore < 0 ? 0 : bestScore
      });
    });
    return true;
  }

  if (msg.type === 'LLM_CHAT') {
    if (!msg.messages) { sendResponse({ ok: false, error: '缺少 messages' }); return; }
    getConfig().then(function (cfg) {
      if (!cfg.baseUrl) return { ok: false, error: '未配置接口地址' };
      if (!cfg.apiKey && !isLocal(cfg.baseUrl)) return { ok: false, error: '未配置 API Key' };
      if (msg.crossCheck) return chatCrossCheck(cfg, msg.messages, msg.maxTokens, msg.images);
      return chatWithFallback(cfg, msg.messages, msg.maxTokens, msg.images);
    }).then(function (r) {
      sendResponse(r || { ok: false, error: '未知错误' });
    }).catch(function (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    });
    return true;
  }

  if (msg.type === 'LLM_TEST') {
    getConfig().then(function (cfg) {
      if (!cfg.baseUrl) return { ok: false, error: '未配置接口地址' };
      if (!cfg.apiKey && !isLocal(cfg.baseUrl)) return { ok: false, error: '未配置 API Key' };
      return chat(cfg, [{ role: 'user', content: '只回复两个字符：OK' }], 16);
    }).then(function (r) {
      sendResponse(r || { ok: false, error: '未知错误' });
    }).catch(function (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    });
    return true;
  }
});
