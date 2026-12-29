/* 大模型提示词构造、单题/批量答案解析与选项下标映射模块。
   依赖 modules/text_utils.js；兼容浏览器 MV3 content_scripts（window.CX_PROMPT）与 Node.js。 */
(function (root) {
  'use strict';

  var textUtils = (root && root.CX_TEXT_UTILS) ||
    (typeof require === 'function' ? require('./text_utils.js') : null);
  var norm = textUtils.norm;
  var letterAt = textUtils.letterAt;

  /** 判断是否为高易错/需精答题目（否定陷阱、计算/公式、多选题），避免打包进批量提示词导致准确率下降 */
  function isHardQuestion(stem, options) {
    var s = String(stem || '');
    if (/(?:不正确|错误的是|不包括|不属于|不是|除外|违背|不符合|不可能|无关|有误)/.test(s)) return true;
    if (/\$[^$]+\$|[∫∑√π±×÷=<>^]|计算|求解|方程|积分|导数|概率|矩阵/.test(s)) return true;
    if (/多选题|下列哪些|以上哪些|有哪些|说法正确的有/.test(s)) return true;
    if (Array.isArray(options) && options.some(function (o) {
      var t = typeof o === 'string' ? o : (o && o.text) || '';
      return /\$[^$]+\$|[∫∑√π±×÷]|以上都|以上均|全选|都不正确/.test(t);
    })) return true;
    return false;
  }

  /** 构造给大模型的提示词 */
  function buildPrompt(stem, optionTexts, feedback, mode) {
    optionTexts = optionTexts || [];
    mode = mode || { kind: 'blank', count: 1 };
    var lines = [];
    lines.push('你是严谨的考试答题助手，请先核对考点和选项，再给出最准确的答案。');
    lines.push('题目：' + stem);
    if (optionTexts && optionTexts.length) {
      lines.push('选项：');
      optionTexts.forEach(function (t, i) { lines.push(letterAt(i) + '. ' + t); });
      lines.push('作答要求：先用一句话简要核对依据、排除干扰项（特别注意“不正确/不属于/除外”等否定词及多选完整性）。单选题只输出一个字母；多选题输出多个字母并用英文逗号分隔；判断题按选项顺序输出对应字母。');
    } else if (mode.kind === 'essay') {
      lines.push('这是论述/简答题，请直接撰写有条理的完整答案，包含理由和必要解释。');
      if (mode.minLength) lines.push('答案正文至少 ' + mode.minLength + ' 字，建议写到 ' + (mode.minLength + Math.max(30, Math.ceil(mode.minLength * 0.2))) + ' 字以上。');
      lines.push('涉及个人经历时不要虚构用户经历，以一般性实例和可由用户调整的表述作答。');
    } else if (mode.count > 1) {
      lines.push('这是填空题，共 ' + mode.count + ' 空。按第1空到第' + mode.count + '空的顺序输出 answer 数组，每个元素只包含对应空的答案，保留答案自身的标点。');
    } else {
      lines.push('这是填空题，作答要求：直接输出答案文本，不要任何前后缀。');
    }
    if (!optionTexts.length && mode.kind === 'essay') lines.push('只输出 JSON：{"answer":"完整答案正文"}，论证写在 answer 字段内，不要输出 JSON 外的说明。');
    else if (!optionTexts.length && mode.count > 1) lines.push('只输出 JSON，形如 {"answer":["第1空答案","第2空答案"]}，数组长度必须等于空数，不要输出解释。');
    else if (optionTexts && optionTexts.length) lines.push('只输出 JSON，形如 {"reason":"简要推理","answer":"A"} 或 {"reason":"简要推理","answer":"A,C"}，不要输出 JSON 外的文字。');
    else lines.push('只输出 JSON，形如 {"answer":"答案文本"}，不要输出解释。');
    if (feedback) {
      lines.push('上次作答反馈：' + feedback + '。若已被系统判定为错误，请重新核对并排除错误项；其它情况按反馈修正答案。');
    }
    return lines.join('\n');
  }

  /** 从模型输出中抽出答案，容忍多余文字与代码块 */
  function parseModelAnswer(text, mode) {
    var raw = String(text == null ? '' : text).trim();
    if (!mode || mode.kind === 'choice') raw = raw.normalize('NFKC');
    if (!raw) return '';
    var json = null;
    var m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      try { json = JSON.parse(m[0]); } catch (e) { json = null; }
    }
    if (json) {
      var v = json.answer != null ? json.answer : json.answers != null ? json.answers
        : (json.Answer != null ? json.Answer
          : (json.result != null ? json.result : json.content));
      if (Array.isArray(v)) {
        if (mode && mode.kind === 'blank') return v.map(function (x) { return String(x == null ? '' : x).trim(); });
        v = v.join(mode && mode.kind === 'essay' ? '\n' : ',');
      }
      if (v != null && String(v).trim()) return String(v).trim();
    }
    var cleaned = raw.replace(/```[a-z]*|```/gi, '').trim();
    if (mode && mode.kind !== 'choice') {
      if (mode.kind === 'blank' && mode.count > 1) {
        try { var array = JSON.parse(cleaned); if (Array.isArray(array)) return array.map(function (x) { return String(x == null ? '' : x).trim(); }); } catch (e) { /* 非数组文本交给校验 */ }
      }
      return cleaned;
    }
    if (/^[A-Za-z](\s*[,，、]\s*[A-Za-z])*$/.test(cleaned)) return cleaned.replace(/\s+/g, '');
    var picked = cleaned.match(/\b([A-Z](?:\s*[,，、]\s*[A-Z]){0,5})\b/);
    if (picked) return picked[1].replace(/\s+/g, '');
    return cleaned;
  }

  /** 构造多道客观选择题的批量请求提示词（减少请求次数，防 429 限流） */
  function buildBatchPrompt(items) {
    var lines = [];
    lines.push('你是考试答题助手，请依次回答以下 ' + items.length + ' 道选择题，并只输出一个 JSON 对象。');
    items.forEach(function (item, idx) {
      var qid = 'Q' + (idx + 1);
      lines.push('');
      lines.push('[' + qid + '] 题目：' + item.stem);
      lines.push('选项：');
      (item.options || []).forEach(function (t, i) { lines.push(letterAt(i) + '. ' + t); });
      if (item.bad && item.bad.length) {
        lines.push('已排除的错误答案：' + item.bad.join(',') + '（请勿再选）');
      }
    });
    lines.push('');
    lines.push('作答要求：');
    lines.push('1. 单选题填单个字母（如 "A"）；多选题填多个字母并用英文逗号分隔（如 "A,C"）；判断题按选项顺序填对应字母。');
    var example = {};
    items.slice(0, Math.min(2, items.length)).forEach(function (_, idx) {
      example['Q' + (idx + 1)] = idx === 1 ? 'A,C' : 'A';
    });
    lines.push('2. 只输出 JSON，格式严格为 {"answers":' + JSON.stringify(example) + '}，包含 Q1 到 Q' + items.length + '，不要输出任何解释。');
    return lines.join('\n');
  }

  /** 解析批量客观题模型输出，返回 { 0: "A", 1: "A,C", ... } 下标映射；单题响应不会误判为批量 */
  function parseBatchAnswer(text, count) {
    var out = {};
    var raw = String(text == null ? '' : text).trim();
    if (!raw || !count) return out;
    var cleaned = raw.replace(/```[a-z]*|```/gi, '').trim();
    var parsed = null;
    var objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try { parsed = JSON.parse(objMatch[0]); } catch (e) { parsed = null; }
    }
    if (!parsed) {
      var arrMatch = cleaned.match(/\[[\s\S]*\]/);
      if (arrMatch) {
        try { parsed = JSON.parse(arrMatch[0]); } catch (e2) { parsed = null; }
      }
    }
    if (!parsed) return out;

    function normVal(v) {
      if (Array.isArray(v)) v = v.join(',');
      if (v && typeof v === 'object') v = v.answer != null ? v.answer : v.value;
      if (Array.isArray(v)) v = v.join(',');
      var s = String(v == null ? '' : v).normalize('NFKC').replace(/\s+/g, '').trim();
      return s;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === count) {
        parsed.forEach(function (v, idx) {
          var s = normVal(v);
          if (s) out[idx] = s;
        });
      }
      return out;
    }

    var map = (parsed.answers && typeof parsed.answers === 'object' && !Array.isArray(parsed.answers)) ? parsed.answers
      : (parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)) ? parsed.result
      : (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) ? parsed.data
      : parsed;

    if (Array.isArray(parsed.answers) && parsed.answers.length === count) {
      parsed.answers.forEach(function (v, idx) {
        var s = normVal(v);
        if (s) out[idx] = s;
      });
      return out;
    }

    Object.keys(map).forEach(function (k) {
      var km = String(k).trim().match(/^(?:q|question|第)?\s*(\d{1,3})\s*(?:题)?$/i);
      if (!km) return;
      var idx = parseInt(km[1], 10) - 1;
      if (idx >= 0 && idx < count) {
        var s = normVal(map[k]);
        if (s) out[idx] = s;
      }
    });
    return out;
  }

  /** 把答案（字母 / 判断题文字 / 选项文本）映射为选项下标 */
  function resolveIndexes(answer, optionTexts) {
    var result = [];
    if (!optionTexts || !optionTexts.length) return result;
    var n = optionTexts.length;
    var raw = String(answer == null ? '' : answer).normalize('NFKC').replace(/\s+/g, '');
    if (!raw) return result;

    var yes = /^(正确|对|是|true|t|√|y)$/i.test(raw);
    var no = /^(错误|错|否|false|f|×|x|n)$/i.test(raw);
    var upper = raw.toUpperCase();
    var allLetters = upper.match(/[A-Z]/g) || [];
    var valid = allLetters.filter(function (l) { return l.charCodeAt(0) - 65 < n; });

    if (valid.length && valid.length === allLetters.length) {
      valid.forEach(function (l) {
        var i = l.charCodeAt(0) - 65;
        if (result.indexOf(i) === -1) result.push(i);
      });
      return result;
    }

    if (n === 2 && (yes || no)) {
      var truthy = /^(对|正确|是|true|t|√|y)$/i;
      var idxTrue = -1;
      for (var k = 0; k < 2; k++) {
        if (truthy.test(String(optionTexts[k]).trim())) { idxTrue = k; break; }
      }
      if (idxTrue >= 0) return [yes ? idxTrue : 1 - idxTrue];
    }

    var parts = raw.split(/[,;，；、|]+/).map(norm).filter(Boolean);
    var pureLetterList = /^[A-Za-z](?:[,;，；、|]+[A-Za-z])*$/.test(raw);
    if (pureLetterList) return result;
    parts.forEach(function (p) {
      for (var i = 0; i < n; i++) {
        var ot = norm(optionTexts[i]);
        if (!ot) continue;
        if (ot === p || (p.length >= 2 && (ot.indexOf(p) !== -1 || p.indexOf(ot) !== -1))) {
          if (result.indexOf(i) === -1) result.push(i);
          break;
        }
      }
    });
    return result;
  }

  /** 结合选项自身字母前缀，把答案映射为选项下标 */
  function indexesFromAnswer(answer, options) {
    var texts = options.map(function (o) { return o.text; });
    var raw = String(answer == null ? '' : answer).normalize('NFKC').replace(/\s+/g, '');
    var upper = raw.toUpperCase();
    var allLetters = upper.match(/[A-Z]/g) || [];
    var n = options.length;
    var valid = allLetters.filter(function (l) { return l.charCodeAt(0) - 65 < n; });

    if (valid.length && valid.length === allLetters.length) {
      var out = [];
      valid.forEach(function (l) {
        var target = -1;
        for (var i = 0; i < n; i++) {
          if (options[i].letter === l) { target = i; break; }
        }
        if (target === -1) target = l.charCodeAt(0) - 65;
        if (target >= 0 && target < n && out.indexOf(target) === -1) out.push(target);
      });
      return out;
    }
    return resolveIndexes(answer, texts);
  }

  var api = {
    isHardQuestion: isHardQuestion,
    buildPrompt: buildPrompt,
    parseModelAnswer: parseModelAnswer,
    buildBatchPrompt: buildBatchPrompt,
    parseBatchAnswer: parseBatchAnswer,
    resolveIndexes: resolveIndexes,
    indexesFromAnswer: indexesFromAnswer
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  try { if (root) root.CX_PROMPT = api; } catch (e) { /* ignore */ }
})(typeof window !== 'undefined' ? window : null);
