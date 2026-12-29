/* 弹窗回归：旧页面脚本检测及课程页刷新入口。 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert/strict');
const { createRequire } = require('module');
let JSDOM;
try { ({ JSDOM } = require('jsdom')); }
catch (_) { ({ JSDOM } = createRequire('C:/Users/王锦楠/.workbuddy/binaries/node/workspace/package.json')('jsdom')); }
const manifest = require('./manifest.json');
const html = fs.readFileSync(path.join(__dirname, 'popup.html'), 'utf8');

async function popup(st, url, reloadError, initialCache, runtimeHandler) {
  const dom = new JSDOM(html);
  const reloads = [];
  const runtimeMessages = [];
  const store = { cx_answer_cache: initialCache || {} };
  const runtime = {
    lastError: null,
    getManifest: () => manifest,
    sendMessage(msg, cb) {
      runtimeMessages.push(msg);
      if (runtimeHandler) {
        const res = runtimeHandler(msg);
        if (res !== undefined) { cb(res); return; }
      }
      cb({ ok: true, state: st });
    }
  };
  const ctx = vm.createContext({ window: dom.window, document: dom.window.document, console,
    setInterval: () => 1, clearInterval() {},
    chrome: { runtime,
      tabs: {
        query(opts, cb) { cb([{ id: 7, url: url || 'https://mooc1.chaoxing.com/mycourse/studentstudy' }]); },
        sendMessage(id, msg, cb) { cb({ ok: true, state: st }); },
        reload(id, opts, cb) { reloads.push({ id, opts }); runtime.lastError = reloadError ? { message: reloadError } : null; cb(); runtime.lastError = null; }
      },
      storage: { local: {
        get(key, cb) { cb(typeof key === 'string' ? { [key]: store[key] } : store); },
        set(data, cb) { Object.assign(store, data); if (cb) cb(); }
      } }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'shared.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'popup.js'), 'utf8'), ctx);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  return { win: dom.window, doc: dom.window.document, reloads, runtimeMessages, store, flush };
}
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, e.message); }
}
(async () => {
  await test('截图中缺少播放进度的旧脚本明确显示更新提示', async () => {
    const p = await popup({ hasVideo: true, questions: 0 });
    assert.match(p.doc.getElementById('status').textContent, /页面脚本需要更新/);
    assert.equal(p.reloads.length, 0);
  });
  await test('版本一致时显示具体页面版本并消除旧版提示', async () => {
    const p = await popup({ scriptVersion: manifest.version, videoStatus: '#1 294/294秒 已结束' });
    const text = p.doc.getElementById('status').textContent;
    assert.match(text, /294\/294秒/);
    assert.ok(text.includes('页面脚本：' + manifest.version));
    assert.doesNotMatch(text, /页面脚本需要更新/);
  });
  await test('页面版本落后于扩展版本时提示重新加载', async () => {
    const p = await popup({ scriptVersion: '1.7.1' });
    assert.match(p.doc.getElementById('status').textContent, /页面脚本需要更新/);
  });
  await test('文档状态显示实际滚动位置和待加载图片数', async () => {
    const p = await popup({ scriptVersion: manifest.version, chapterStatus: '图文/文档浏览', documentStatus: '滚动容器 1 个：div#viewer 900/2000｜待加载图片 1' });
    const text = p.doc.getElementById('status').textContent;
    assert.match(text, /900\/2000/); assert.match(text, /待加载图片 1/);
  });
  await test('更新页面脚本按钮强制刷新当前课程页', async () => {
    const p = await popup({});
    p.doc.getElementById('btnRefreshPage').click(); await p.flush();
    assert.equal(p.reloads.length, 1); assert.equal(p.reloads[0].id, 7);
    assert.equal(p.reloads[0].opts.bypassCache, true);
    assert.match(p.doc.getElementById('status').textContent, /课程页已刷新/);
  });
  await test('不刷新非学习通标签页', async () => {
    const p = await popup({}, 'https://example.com');
    p.doc.getElementById('btnRefreshPage').click(); await p.flush();
    assert.equal(p.reloads.length, 0);
    assert.match(p.doc.getElementById('status').textContent, /请先切换到学习通课程页/);
  });
  await test('页面刷新失败时显示实际错误', async () => {
    const p = await popup({}, undefined, 'test reload failure');
    p.doc.getElementById('btnRefreshPage').click(); await p.flush();
    assert.match(p.doc.getElementById('status').textContent, /test reload failure/);
  });
  await test('显示答题缓存统计，支持导出有效题库并清空缓存', async () => {
    const p = await popup({ scriptVersion: manifest.version }, undefined, undefined, {
      k1: { question: '【单选题】HTTP默认端口？', answer: 'B', options: ['21', '80'], type: '单选题', bad: [], updatedAt: 10 },
      k2: { question: '【单选题】已答错缓存', answer: 'A', options: ['错', '对'], bad: ['A'], updatedAt: 20 }
    });
    assert.match(p.doc.getElementById('cacheInfo').textContent, /已缓存题目：2 题（可导出有效题库 1 题）/);
    p.doc.getElementById('btnExportCache').click(); await p.flush();
    assert.equal(p.win.__lastExportedBank.length, 1);
    assert.equal(p.win.__lastExportedBank[0].answer, 'B');
    assert.match(p.doc.getElementById('status').textContent, /已导出题库 JSON：共 1 题/);
    p.doc.getElementById('btnClearCache').click(); await p.flush();
    assert.match(p.doc.getElementById('cacheInfo').textContent, /已缓存题目：0 题（可导出有效题库 0 题）/);
    assert.match(p.doc.getElementById('status').textContent, /已清空本地答题缓存/);
  });
  await test('弹窗一键答题走后台 ANSWER_TAB 并展示子帧汇总结果', async () => {
    const p = await popup({ scriptVersion: manifest.version, questions: 3 }, undefined, undefined, {}, (msg) => {
      if (msg.type === 'ANSWER_TAB') return { ok: true, answered: 3, frames: 2, frameId: 5 };
    });
    p.doc.getElementById('btnAnswer').click(); await p.flush();
    assert.ok(p.runtimeMessages.some(m => m.type === 'ANSWER_TAB' && m.tabId === 7));
    assert.match(p.doc.getElementById('status').textContent, /本次已处理题目数：3|识别到题目：3/);
  });
  await test('可视化状态面板渲染版本徽标、播放进度条、答题进度条与错误横幅', async () => {
    const p = await popup({
      scriptVersion: manifest.version,
      speed: 2,
      mediaProgress: { current: 60, duration: 120, paused: false, ended: false, isAudio: false },
      questions: 4,
      pendingQuestions: 1,
      lastError: 'HTTP 429 限流'
    });
    assert.match(p.doc.getElementById('verBadge').className, /\bok\b/);
    assert.equal(p.doc.getElementById('speedBadge').textContent, '倍速：2x');
    assert.equal(p.doc.getElementById('videoBarWrap').hidden, false);
    assert.equal(p.doc.getElementById('videoBarFill').style.width, '50%');
    assert.equal(p.doc.getElementById('quizBarWrap').hidden, false);
    assert.equal(p.doc.getElementById('quizBarFill').style.width, '75%');
    assert.equal(p.doc.getElementById('errorBanner').hidden, false);
    assert.match(p.doc.getElementById('errorBanner').textContent, /429/);
  });
  await test('需人工处理的题目在徽标、进度条和状态中明确区分', async () => {
    const p = await popup({
      scriptVersion: manifest.version,
      questions: 4,
      pendingQuestions: 0,
      manualQuestions: 1
    });
    assert.match(p.doc.getElementById('quizBadge').textContent, /人工 1/);
    assert.match(p.doc.getElementById('quizBadge').className, /\bwarn\b/);
    assert.equal(p.doc.getElementById('quizBarFill').style.width, '100%');
    assert.match(p.doc.getElementById('quizBarLabel').textContent, /3\/3.*人工 1/);
    assert.match(p.doc.getElementById('status').textContent, /已保护需人工 1 题/);
  });
  await test('选择 4x 以上高倍速时显示服务端风控提示', async () => {
    const p = await popup({ scriptVersion: manifest.version, speed: 4 });
    p.doc.querySelector('#speedGrid button[data-speed="4"]').click(); await p.flush();
    assert.match(p.doc.getElementById('speedHint').textContent, /风控|1x–2x/);
  });
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 3; });
