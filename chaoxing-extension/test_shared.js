/* 设置默认值与迁移测试：验证 shared.js 是唯一默认来源，且旧存储值不会盖掉新默认 */
'use strict';

const shared = require('./shared.js');
const { DEFAULTS, migrate, MIGRATIONS, exportBank, cacheStats } = shared;

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log('PASS', name); }
  else { fail += 1; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
}

/* 1. 默认值本身 */
check('默认 submitGap 为 3', DEFAULTS.submitGap === 3, DEFAULTS.submitGap);
check('默认 autoSubmitPage 关闭（留出检查时间）', DEFAULTS.autoSubmitPage === false);
check('默认 autoNext 开启', DEFAULTS.autoNext === true);
check('默认 useAI 开启', DEFAULTS.useAI === true);
check('默认 batchAI 开启', DEFAULTS.batchAI === true);
check('默认 autoSubmitInlineQuiz 开启', DEFAULTS.autoSubmitInlineQuiz === true);

/* 2. 迁移：旧默认 6 → 新默认 3 */
check('迁移表里记录了 submitGap 6→3',
  Array.isArray(MIGRATIONS.submitGap) && MIGRATIONS.submitGap[0].from === 6 && MIGRATIONS.submitGap[0].to === 3,
  MIGRATIONS.submitGap);

const oldStore = { submitGap: 6, autoPlay: true };
const m1 = migrate(oldStore);
check('老用户存的 6 被迁移成 3', m1.submitGap === 3, m1.submitGap);
check('迁移不修改入参', oldStore.submitGap === 6, oldStore.submitGap);

/* 3. 用户主动选的其它值不应被动 */
check('用户选 10 保持 10', migrate({ submitGap: 10 }).submitGap === 10);
check('用户选 0 保持 0', migrate({ submitGap: 0 }).submitGap === 0);
check('旧版本存储的 autoSubmitPage=true 一次性迁移为 false', migrate({ autoSubmitPage: true }).autoSubmitPage === false);
check('schemaVersion=2 后用户手动开启 autoSubmitPage 会被保留',
  migrate({ schemaVersion: 2, autoSubmitPage: true }).autoSubmitPage === true);
check('字符串 "6" 也能识别为旧默认并迁移', migrate({ submitGap: '6' }).submitGap === 3);

/* 4. 空 / 缺键 */
check('null 回落默认', migrate(null).submitGap === 3);
check('空对象回落默认', migrate({}).submitGap === 3);
check('缺 submitGap 键时用新默认', migrate({ autoPlay: false }).submitGap === 3);
check('其它用户设置被保留', migrate({ autoPlay: false, speed: 2 }).speed === 2);

/* 5. 未知键不污染 */
const m2 = migrate({ whatever: 1 });
check('未知键不进入结果', !('whatever' in m2));

/* 6. 回归：content.js / popup.js 里不能各自再写一份 DEFAULTS（否则又会漂移） */
const fs = require('fs');
const path = require('path');
function localDefaultsIn(file) {
  const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
  // 找形如 "var DEFAULTS = {" 的硬编码对象字面量
  return /var\s+DEFAULTS\s*=\s*\{/.test(src);
}
check('content.js 不再硬编码 DEFAULTS', !localDefaultsIn('content.js'));
check('popup.js 不再硬编码 DEFAULTS', !localDefaultsIn('popup.js'));

const mf = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
const cs = (mf.content_scripts && mf.content_scripts[0] && mf.content_scripts[0].js) || [];
check('manifest 先注入 shared.js 再注入 content.js',
  cs[0] === 'shared.js' && cs.indexOf('content.js') === cs.length - 1, cs);
check('manifest host_permissions 不再声明全网 https://*/*',
  Array.isArray(mf.host_permissions) && mf.host_permissions.indexOf('https://*/*') === -1, mf.host_permissions);
check('manifest 通过 optional_host_permissions 按需请求自定义接口域名',
  Array.isArray(mf.optional_host_permissions) && mf.optional_host_permissions.indexOf('https://*/*') !== -1,
  mf.optional_host_permissions);

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const contentSrc = fs.readFileSync(path.join(__dirname, 'content.js'), 'utf8');
const verMatch = contentSrc.match(/var\s+SCRIPT_VERSION\s*=\s*'([^']+)'/);
const scriptVer = verMatch ? verMatch[1] : '';
check('manifest.json、package.json 与 content.js 版本号严格一致',
  !!mf.version && mf.version === pkg.version && mf.version === scriptVer,
  { manifest: mf.version, package: pkg.version, script: scriptVer });

const html = fs.readFileSync(path.join(__dirname, 'popup.html'), 'utf8');
const iShared = html.indexOf('shared.js');
const iPopup = html.indexOf('popup.js');
check('popup.html 先加载 shared.js', iShared !== -1 && iPopup !== -1 && iShared < iPopup, [iShared, iPopup]);

/* 7. v1.10.0：缓存转标准题库（兼容 study_helper.py） */
const sampleCache = {
  q1: { question: '【单选题】HTTP 默认端口？', answer: 'B', options: ['21', '80'], type: '单选题', verified: false, updatedAt: 100, bad: [] },
  q2: { question: '【填空题】依次填写两项。', answer: ['甲', '乙'], type: '填空题', verified: true, updatedAt: 50, bad: [] },
  qStale: { question: '【单选题】已判错的旧缓存', answer: 'A', options: ['错', '对'], type: '单选题', bad: ['A'], updatedAt: 200 },
  qLegacy: { answer: 'C', bad: [] }
};
const exported = exportBank(sampleCache);
const stats = cacheStats(sampleCache);
check('cacheStats 统计总缓存与可导出有效题数', stats.total === 4 && stats.exportable === 2, stats);
check('exportBank 过滤无题干旧缓存与已判错记录', exported.length === 2, exported);
check('已验证正确题目排在前面且多空用分号拼接',
  exported[0].answer === '甲；乙' && exported[0].source === 'chaoxing-cache-verified', exported[0]);
check('选择题保留 options 与 type 字段',
  exported[1].answer === 'B' && Array.isArray(exported[1].options) && exported[1].options[1] === '80', exported[1]);

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
