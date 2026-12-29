/* 默认设置的唯一来源：content.js 与 popup.js 都从这里取，避免两份 DEFAULTS 各自漂移。
   普通脚本（非 ES module），通过 window.CX_DEFAULTS 暴露；在 content script 里先于 content.js 注入。
   兼容 Node 测试环境：无 window 时挂到 module.exports。 */
(function (root) {
  'use strict';

  var DEFAULTS = {
    schemaVersion: 2,
    autoPlay: true,
    mute: true,
    speed: 1,
    autoNext: true,
    autoAnswer: true,
    useAI: true,
    batchAI: true,
    useBank: false,
    retry: 2,
    skipDialog: true,
    fillInputs: true,
    autoSubmitInlineQuiz: true,
    autoSubmitPage: false,   // 默认做完题不自动交卷，方便检查后再手动提交
    submitGap: 3   // 点"提交"后至少等 N 秒再点"下一节"，避免平台还没记上"已完成"就翻页
  };

  /* 旧版本存过、后来默认值变了的字段。读取设置时若仍是"旧默认"，升级到新默认。
     目前只有 submitGap：v1.5.0 默认 6，v1.5.1 起改 3，老用户 storage 里的 6 会盖掉新默认。 */
  var MIGRATIONS = {
    submitGap: [{ from: 6, to: 3 }]
  };

  /** 把存储里读出的设置迁移到最新默认值；不修改入参，返回新对象。
      只保留 DEFAULTS 里认识的键，避免旧版本残留字段一直带进 storage。 */
  function migrate(stored) {
    var src = stored || {};
    var s = {};
    Object.keys(DEFAULTS).forEach(function (k) {
      s[k] = (k in src && src[k] != null) ? src[k] : DEFAULTS[k];
    });
    Object.keys(MIGRATIONS).forEach(function (k) {
      if (!src || !(k in src)) return;               // 用户没存过该键 → 直接用新默认
      MIGRATIONS[k].forEach(function (m) {
        if (Number(src[k]) === m.from) s[k] = m.to;  // 存的是旧默认值 → 自动跟进
      });
    });
    // v1.15.2：老版本默认 autoSubmitPage=true，一次性迁移为 false（留出检查时间）；
    // 迁移后 schemaVersion=2，用户若后续手动重新勾选则会尊重用户选择。
    if (!src.schemaVersion || Number(src.schemaVersion) < 2) {
      s.autoSubmitPage = false;
      s.schemaVersion = 2;
    }
    return s;
  }

  function sameAnswerLetters(a, b) {
    var x = String(a == null ? '' : a).toUpperCase().match(/[A-Z]/g) || [];
    var y = String(b == null ? '' : b).toUpperCase().match(/[A-Z]/g) || [];
    if (!x.length || x.length !== y.length) return false;
    return x.every(function (l) { return y.indexOf(l) !== -1; });
  }

  /** 将扩展本地答题缓存转换为 study_helper.py / question_bank.json 标准题库数组。
      自动过滤无原始题干、空答案或已被判错（stale）的记录。 */
  function exportBank(cacheObj) {
    var src = cacheObj || {};
    var entries = [];
    Object.keys(src).forEach(function (k) {
      var e = src[k];
      if (!e || e.answer == null) return;
      var question = String(e.question || '').trim();
      if (!question) return;
      var ansText = Array.isArray(e.answer)
        ? e.answer.map(function (x) { return String(x == null ? '' : x).trim(); }).filter(Boolean).join('；')
        : String(e.answer).trim();
      if (!ansText) return;
      var bad = Array.isArray(e.bad) ? e.bad : [];
      if (bad.some(function (b) { return sameAnswerLetters(b, ansText) || String(b).trim() === ansText; })) return;
      var item = {
        question: question,
        answer: ansText
      };
      if (Array.isArray(e.options) && e.options.length) {
        item.options = e.options.map(function (o) { return String(o == null ? '' : o).trim(); }).filter(Boolean);
      }
      if (e.type) item.type = String(e.type).trim();
      item.source = e.verified ? 'chaoxing-cache-verified' : 'chaoxing-cache';
      entries.push({ item: item, ts: Number(e.updatedAt) || 0, verified: !!e.verified });
    });
    entries.sort(function (a, b) {
      if (a.verified !== b.verified) return a.verified ? -1 : 1;
      return b.ts - a.ts;
    });
    return entries.map(function (x) { return x.item; });
  }

  function cacheStats(cacheObj) {
    var src = cacheObj || {};
    var total = Object.keys(src).filter(function (k) { return src[k] && src[k].answer != null && String(src[k].answer).trim() !== ''; }).length;
    var exportable = exportBank(src).length;
    return { total: total, exportable: exportable };
  }

  var api = { DEFAULTS: DEFAULTS, MIGRATIONS: MIGRATIONS, migrate: migrate, exportBank: exportBank, cacheStats: cacheStats };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  try { if (root) root.CX_DEFAULTS = api; } catch (e) { /* ignore */ }
})(typeof window !== 'undefined' ? window : null);
