/* 纯文本清洗、LaTeX/图片语义提取、选项前缀剥离与题库检索模块。
   兼容浏览器 MV3 content_scripts（挂载 window.CX_TEXT_UTILS）与 Node.js（module.exports）。 */
(function (root) {
  'use strict';

  var RICH_NODE_SELECTOR = 'img, [data-latex], [latex], [data-formula], .katex, .MathJax, .MathJax_Display, .MathJax_Preview, mjx-container, script[type*="math/tex"], math';
  var DEFAULT_EXCLUDE_CHROME = '[role="toolbar"], .edui-editor-toolbarbox, .tox-toolbar, .tox-dialog, .mce-toolbar, .cke_top, .cke_dialog';

  function norm(s) {
    return String(s == null ? '' : s)
      .normalize('NFKC')
      .replace(/[\s!-\/:-@\[-`{-~]/g, '')
      .replace(/[\u3000-\u303f\uff00-\uffef\u2000-\u206f]/g, '')
      .toLowerCase();
  }

  function tokensOf(s) {
    return String(s || '').match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || [];
  }

  function letterAt(i) {
    return i >= 0 && i < 26 ? String.fromCharCode(65 + i) : '';
  }

  /** 去题干噪声：题号、分数行、多余空白 */
  function cleanStem(text) {
    return String(text == null ? '' : text)
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^\s*[（(【\[]?\s*\d{1,3}\s*[)）】\].、．,:：]?\s*/, '')
      .replace(/^\s*第\s*\d{1,3}\s*[题問问]\s*/, '')
      .replace(/[（(]\s*(分值|共\s*\d+\s*分|本题\s*\d+\s*分)[^）)]*[)）]/g, '')
      .trim();
  }

  /** 题干有效性判定：太短或纯数字/标点视为解析失败，不送模型；兼容含公式或图片的短题干 */
  function validStem(stem) {
    var s = String(stem == null ? '' : stem).trim();
    if (s.length < 4) return false;
    var cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjk >= 3) return true;
    if ((s.match(/[A-Za-z0-9]/g) || []).length >= 4) return true;
    if (/\$[^$]+\$|\[图片(?::[^\]]+)?\]/.test(s)) return true;
    return cjk >= 1 && /[+\-*/=<>^√∫∑π±×÷]/.test(s) && s.replace(/\s+/g, '').length >= 5;
  }

  function wrapLatex(tex) {
    var inner = String(tex == null ? '' : tex)
      .trim()
      .replace(/^\$+|\$+$/g, '')
      .replace(/^\\[([]|\\[)\]]$/g, '')
      .trim();
    return inner ? '$' + inner + '$' : '';
  }

  function extractTexFromUrl(url) {
    var raw = String(url || '').trim();
    if (!raw || /^data:/i.test(raw)) return '';
    var m = raw.match(/[?&](?:tex|latex|formula|chl)=([^&#]+)/i);
    if (m && m[1]) {
      try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim(); } catch (e) { return m[1].trim(); }
    }
    var c = raw.match(/codecogs\.com\/(?:gif|png|svg)\.(?:latex|json)\?([^#]+)/i);
    if (c && c[1]) {
      try { return decodeURIComponent(c[1]).trim(); } catch (e2) { return c[1].trim(); }
    }
    return '';
  }

  function replaceWithText(node, text) {
    var doc = node.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || !node.parentNode) return;
    node.parentNode.replaceChild(doc.createTextNode(text), node);
  }

  function domTextOf(node, keepNewlines) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    var tag = String(node.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return '';
    if (tag === 'BR') return keepNewlines ? '\n' : ' ';
    var out = '';
    var children = node.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      out += domTextOf(children[i], keepNewlines);
    }
    var isBlock = /^(DIV|P|LI|UL|OL|H[1-6]|TR|TABLE|SECTION|ARTICLE|BLOCKQUOTE)$/.test(tag);
    if (isBlock && out) return (keepNewlines ? '\n' : ' ') + out + (keepNewlines ? '\n' : ' ');
    return out;
  }

  /** 提取包含 KaTeX / MathJax / 公式图片 / 题图节点的富文本语义；纯文本节点直接走快速路径 */
  function richText(el, removeSelector, keepNewlines) {
    if (!el) return '';
    if (!removeSelector && (!el.querySelector || !el.querySelector(RICH_NODE_SELECTOR))) {
      var selfTex = el.getAttribute && (el.getAttribute('data-latex') || el.getAttribute('latex') || el.getAttribute('data-formula'));
      if (selfTex) return wrapLatex(selfTex);
      return String(el.innerText || el.textContent || '');
    }
    var copy = el.cloneNode(true);
    if (removeSelector && copy.querySelectorAll) {
      Array.prototype.forEach.call(copy.querySelectorAll(removeSelector), function (n) { n.remove(); });
    }
    var rootTex = copy.getAttribute && (copy.getAttribute('data-latex') || copy.getAttribute('latex') || copy.getAttribute('data-formula'));
    if (rootTex) return wrapLatex(rootTex);

    // 1. KaTeX：优先取 annotation/data-latex，避免 .katex-html 视觉字符与 MathML 重复拼接
    Array.prototype.slice.call(copy.querySelectorAll('.katex')).forEach(function (node) {
      if (!node.parentNode) return;
      var tex = node.getAttribute('data-latex') || '';
      if (!tex) {
        var ann = node.querySelector('annotation[encoding*="tex"], annotation');
        if (ann) tex = ann.textContent || '';
      }
      if (tex.trim()) replaceWithText(node, ' ' + wrapLatex(tex) + ' ');
      else Array.prototype.forEach.call(node.querySelectorAll('.katex-html'), function (h) { h.remove(); });
    });

    // 2. MathJax v3：mjx-container
    Array.prototype.slice.call(copy.querySelectorAll('mjx-container')).forEach(function (node) {
      if (!node.parentNode) return;
      var tex = node.getAttribute('data-latex') || node.getAttribute('latex') || node.getAttribute('data-formula') || '';
      if (!tex) {
        var ann = node.querySelector('annotation[encoding*="tex"]');
        if (ann) tex = ann.textContent || '';
      }
      if (tex.trim()) replaceWithText(node, ' ' + wrapLatex(tex) + ' ');
      else if (node.getAttribute('aria-label')) replaceWithText(node, ' ' + node.getAttribute('aria-label').trim() + ' ');
      else Array.prototype.forEach.call(node.querySelectorAll('mjx-assistive-mml'), function (m) { m.remove(); });
    });

    // 3. MathJax v2：script[type*="math/tex"]，清理相邻的视觉预览节点
    Array.prototype.slice.call(copy.querySelectorAll('script[type*="math/tex"]')).forEach(function (node) {
      if (!node.parentNode) return;
      var prev = node.previousElementSibling;
      while (prev && /\bMathJax/i.test(prev.className || '')) {
        var toRemove = prev;
        prev = prev.previousElementSibling;
        toRemove.remove();
      }
      var tex = (node.textContent || '').trim();
      replaceWithText(node, tex ? (' ' + wrapLatex(tex) + ' ') : '');
    });

    // 4. 原生 MathML 含 TeX annotation
    Array.prototype.slice.call(copy.querySelectorAll('math')).forEach(function (node) {
      if (!node.parentNode) return;
      var ann = node.querySelector('annotation[encoding*="tex"]');
      if (ann && (ann.textContent || '').trim()) {
        replaceWithText(node, ' ' + wrapLatex(ann.textContent) + ' ');
      }
    });

    // 5. 显式带 data-latex / latex / data-formula 属性的节点（含公式 img）
    Array.prototype.slice.call(copy.querySelectorAll('[data-latex], [latex], [data-formula]')).forEach(function (node) {
      if (!node.parentNode) return;
      var tex = node.getAttribute('data-latex') || node.getAttribute('latex') || node.getAttribute('data-formula') || '';
      if (tex.trim()) replaceWithText(node, ' ' + wrapLatex(tex) + ' ');
    });

    // 6. 剩余图片节点：URL 公式参数 -> 有意义的 alt/title -> [图片:文件名] 占位
    Array.prototype.slice.call(copy.querySelectorAll('img')).forEach(function (img) {
      if (!img.parentNode) return;
      if (img.getAttribute('aria-hidden') === 'true' || img.getAttribute('role') === 'presentation') {
        img.remove(); return;
      }
      var w = parseInt(img.getAttribute('width'), 10);
      var h = parseInt(img.getAttribute('height'), 10);
      if ((w > 0 && w <= 14) || (h > 0 && h <= 14)) { img.remove(); return; }
      var src = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-original') || '';
      var urlTex = extractTexFromUrl(src);
      if (urlTex) { replaceWithText(img, ' ' + wrapLatex(urlTex) + ' '); return; }
      var alt = String(img.getAttribute('alt') || img.getAttribute('aria-label') || img.getAttribute('title') || '').trim();
      if (alt && !/^(图片|图像|公式|插图|image|img|pic|picture|formula|icon)$/i.test(alt)) {
        var formatted = /\\[a-zA-Z]+|[_^]\{/.test(alt) ? wrapLatex(alt) : alt;
        replaceWithText(img, ' ' + formatted + ' ');
        return;
      }
      if (src) {
        var label = '[图片]';
        if (!/^data:/i.test(src)) {
          var base = src.split(/[?#]/)[0].split('/').pop() || '';
          base = base.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '').slice(0, 24);
          if (base) label = '[图片:' + base + ']';
        }
        replaceWithText(img, ' ' + label + ' ');
      } else {
        img.remove();
      }
    });

    var raw = domTextOf(copy, keepNewlines);
    if (keepNewlines) {
      return raw.replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    }
    return raw.replace(/\s+/g, ' ').trim();
  }

  /** 提取题目中未能还原为 LaTeX 的真实图片地址，供多模态视觉模型可选识图 */
  function collectImageUrls(el, excludeSelector) {
    if (!el || !el.querySelectorAll) return [];
    var chromeSel = excludeSelector || DEFAULT_EXCLUDE_CHROME;
    var urls = [];
    Array.prototype.forEach.call(el.querySelectorAll('img'), function (img) {
      if (img.closest && img.closest(chromeSel)) return;
      if (img.getAttribute('aria-hidden') === 'true' || img.getAttribute('role') === 'presentation') return;
      var w = parseInt(img.getAttribute('width'), 10);
      var h = parseInt(img.getAttribute('height'), 10);
      if ((w > 0 && w <= 14) || (h > 0 && h <= 14)) return;
      if (img.getAttribute('data-latex') || img.getAttribute('latex') || img.getAttribute('data-formula')) return;
      var src = (img.currentSrc || img.src || img.getAttribute('src') || img.getAttribute('data-src') || '').trim();
      if (!src || extractTexFromUrl(src)) return;
      if (/^(https?:\/\/|data:image\/)/i.test(src) && urls.indexOf(src) === -1 && urls.length < 3) {
        urls.push(src);
      }
    });
    return urls;
  }

  /** 剥离选项前缀：A. / A、 / （A） / "A 文本" */
  function stripOptionPrefix(text) {
    var t = String(text == null ? '' : text).replace(/\u00a0/g, ' ').trim();
    var m = t.match(/^[（(【\[]?\s*([A-Za-z])\s*[)）】\].、．,，:：]+\s*([\s\S]*)$/);
    if (m && String(m[2] || '').trim()) return { letter: m[1].toUpperCase(), text: String(m[2]).trim() };
    var m2 = t.match(/^[（(【\[]?\s*([A-Za-z])\s*[)）】\]]?\s+([\s\S]+)$/);
    if (m2) return { letter: m2[1].toUpperCase(), text: String(m2[2] || '').trim() };
    return { letter: '', text: t };
  }

  function lettersOf(value) {
    return String(value == null ? '' : value).toUpperCase().match(/[A-Z]/g) || [];
  }

  function sameLetters(a, b) {
    var x = lettersOf(a);
    var y = lettersOf(b);
    if (!x.length || x.length !== y.length) return false;
    return x.every(function (l) { return y.indexOf(l) !== -1; });
  }

  /** 本地题库检索（兜底） */
  function lookupBank(stem, bankData) {
    if (!Array.isArray(bankData) || !bankData.length || !stem) return null;
    var key = norm(stem);
    if (!key) return null;
    var best = null;
    var bestScore = 0;
    for (var i = 0; i < bankData.length; i++) {
      var q = bankData[i] || {};
      var qk = norm(q.question || q['题目'] || q.title || '');
      if (!qk) continue;
      var score = 0;
      if (qk === key) {
        score = 100;
      } else if (key.length >= 6 && (key.indexOf(qk) !== -1 || qk.indexOf(key) !== -1)) {
        score = 85;
      } else {
        var all = tokensOf(qk);
        var hit = all.filter(function (t) { return t.length >= 2 && key.indexOf(t) !== -1; });
        score = all.length ? (hit.length / all.length) * 75 : 0;
      }
      if (score > bestScore) { bestScore = score; best = q; }
    }
    return bestScore >= 60 ? best : null;
  }

  var api = {
    norm: norm,
    tokensOf: tokensOf,
    letterAt: letterAt,
    cleanStem: cleanStem,
    validStem: validStem,
    wrapLatex: wrapLatex,
    extractTexFromUrl: extractTexFromUrl,
    richText: richText,
    collectImageUrls: collectImageUrls,
    stripOptionPrefix: stripOptionPrefix,
    lettersOf: lettersOf,
    sameLetters: sameLetters,
    lookupBank: lookupBank
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  try { if (root) root.CX_TEXT_UTILS = api; } catch (e) { /* ignore */ }
})(typeof window !== 'undefined' ? window : null);
