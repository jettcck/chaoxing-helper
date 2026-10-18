/* 默认设置的唯一来源：content.js 与 popup.js 都从这里取，避免两份 DEFAULTS 各自漂移。
   普通脚本（非 ES module），通过 window.CX_DEFAULTS 暴露；在 content script 里先于 content.js 注入。
   兼容 Node 测试环境：无 window 时挂到 module.exports。 */
(function (root) {
  'use strict';

  var DEFAULTS = {
    autoPlay: true,
    mute: true,
    speed: 1,
    autoNext: true,
    autoAnswer: true,
    useAI: true,
    useBank: false,
    retry: 2,
    skipDialog: true,
    fillInputs: true,
    autoSubmitPage: true,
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
    return s;
  }

  var api = { DEFAULTS: DEFAULTS, MIGRATIONS: MIGRATIONS, migrate: migrate };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  try { if (root) root.CX_DEFAULTS = api; } catch (e) { /* ignore */ }
})(typeof window !== 'undefined' ? window : null);
