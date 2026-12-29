/* 播放、阅读和资料页回归：真实 DOM/事件 + 可控时钟，不连接学习通或模型接口。 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert/strict');
const { createRequire } = require('module');
let JSDOM;
try { ({ JSDOM } = require('jsdom')); }
catch (_) {
  ({ JSDOM } = createRequire('C:/Users/王锦楠/.workbuddy/binaries/node/workspace/package.json')('jsdom'));
}
const source = fs.readFileSync(path.join(__dirname, 'content.js'), 'utf8');
const shared = fs.readFileSync(path.join(__dirname, 'shared.js'), 'utf8');
const textUtilsMod = fs.readFileSync(path.join(__dirname, 'modules', 'text_utils.js'), 'utf8');
const promptMod = fs.readFileSync(path.join(__dirname, 'modules', 'prompt.js'), 'utf8');

function page(html, relay, parentHTML, contentRelay, frameURL) {
  const dom = new JSDOM(html || '<video></video>', {
    url: 'https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1'
  });
  const outer = dom.window;
  let win = outer;
  if (parentHTML !== undefined) {
    outer.document.body.innerHTML = parentHTML;
    const frame = outer.document.createElement('iframe');
    frame.src = frameURL || 'https://mooc1.chaoxing.com/ananas/modules/video/index.html';
    outer.document.body.appendChild(frame);
    win = frame.contentWindow;
    win.document.open(); win.document.write(html || '<video></video>'); win.document.close();
  }
  let now = 100000, nextId = 0, listener;
  const timers = new Map(), messages = [];
  const schedule = (fn, ms, repeat) => {
    const id = ++nextId;
    timers.set(id, { fn, at: now + ms, repeat });
    return id;
  };
  for (const surface of [...new Set([outer, win])]) {
    surface.Element.prototype.getBoundingClientRect = function () {
      return { width: this.style.display === 'none' ? 0 : 120, height: 24 };
    };
    Object.defineProperty(surface.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
    Object.defineProperty(surface.document, 'readyState', { configurable: true, value: 'complete' });
  }
  const sandbox = {
    window: win, document: win.document, location: win.location, console,
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms) => schedule(fn, ms || 0, 0),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, ms),
    clearInterval: (id) => timers.delete(id),
    MutationObserver: class { observe() {} },
    module: { exports: {} },
    chrome: {
      runtime: {
        lastError: null, getURL: (p) => p,
        onMessage: { addListener(fn) { listener = fn; } },
        sendMessage(msg, cb) {
          messages.push(msg);
          if (msg.type === 'GOTO_NEXT') {
            if (relay) relay(msg, cb);
            else if (cb) cb({ ok: false, advanced: false });
          } else if (msg.type === 'GET_FRAME_CONTENT' && contentRelay) contentRelay(msg, cb);
          else if (cb) cb({ ok: true });
        }
      },
      storage: { local: {
        get(key, cb) { cb({ cx_settings: { autoPlay: false, autoAnswer: false, autoSubmitPage: false } }); },
        set(data, cb) { if (cb) cb(); }
      } }
    }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(shared, context);
  vm.runInContext(textUtilsMod, context);
  vm.runInContext(promptMod, context);
  vm.runInContext(source, context);
  function advance(ms) {
    const until = now + ms;
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      now = timer.at;
      if (timer.repeat) timer.at += timer.repeat;
      else timers.delete(id);
      timer.fn();
    }
    now = until;
  }
  function video(index, values) {
    const el = win.document.querySelectorAll('video, audio')[index || 0];
    const media = Object.assign({ duration: 100, currentTime: 0, ended: false, paused: false, currentSrc: 'lesson.mp4' }, values);
    for (const key of Object.keys(media)) Object.defineProperty(el, key, { configurable: true, get: () => media[key] });
    el.play = () => { media.paused = false; return Promise.resolve(); };
    el.dispatchEvent(new win.Event('loadedmetadata'));
    return { el, media, end() {
      media.currentTime = media.duration;
      media.ended = true;
      media.paused = true;
      el.dispatchEvent(new win.Event('ended'));
    } };
  }
  function nav() {
    const el = win.document.createElement('div');
    el.className = 'jb_btn'; el.textContent = '下一节';
    let clicks = 0;
    el.addEventListener('click', () => { clicks++; });
    win.document.body.appendChild(el);
    return { el, clicks: () => clicks };
  }
  return { win, outer, advance, video, nav, messages, mod: sandbox.module.exports,
    action(msg) { let response; listener(msg, {}, (r) => { response = r; }); return response; } };
}

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, e.message); }
}

test('视频子帧结束后委托其它帧，成功后不重复请求', () => {
  const p = page('', (_, cb) => cb({ ok: true, advanced: true, frameId: 0 }));
  p.video().end(); p.advance(2000);
  assert.equal(p.messages.filter((m) => m.type === 'GOTO_NEXT').length, 1);
  p.advance(20000);
  assert.equal(p.messages.filter((m) => m.type === 'GOTO_NEXT').length, 1);
});
test('剩余 1.2 秒且仍播放时不提前翻页', () => {
  const p = page(); const n = p.nav();
  p.video(0, { currentTime: 98.8 }); p.advance(4000);
  assert.equal(n.clicks(), 0);
});
test('未派发 ended 且 ended=false，进度真正到尾仍可翻页一次', () => {
  const p = page(); const n = p.nav();
  p.video(0, { currentTime: 100, paused: true }); p.advance(6000);
  assert.equal(n.clicks(), 1);
  p.advance(20000); assert.equal(n.clicks(), 1);
});
test('隐藏占位视频在前，第二个视频结束仍触发翻页', () => {
  const p = page('<video style="display:none"></video><video></video>'); const n = p.nav();
  p.video(0); p.video(1, { currentTime: 100, paused: true }); p.advance(4000);
  assert.equal(n.clicks(), 1);
});
test('同页还有可见视频未结束时等待全部视频', () => {
  const p = page('<video></video><video></video>'); const n = p.nav();
  p.video(0).end(); const second = p.video(1); p.advance(4000);
  assert.equal(n.clicks(), 0);
  second.end(); p.advance(4000); assert.equal(n.clicks(), 1);
});
test('结束时入口尚未出现，随后出现可重试成功', () => {
  const p = page(); p.video().end(); p.advance(2000);
  const n = p.nav(); p.advance(6000); assert.equal(n.clicks(), 1);
});
test('旧章节的 ended 延时任务不点击新章节', () => {
  const p = page(); const n = p.nav(); const v = p.video();
  v.end();
  p.win.history.pushState({}, '', '?chapterId=2');
  v.media.currentTime = 0; v.media.ended = false; v.media.paused = false;
  p.advance(2000); assert.equal(n.clicks(), 0);
});
test('同一个 video 换源后，新视频结束可再次翻页', () => {
  const p = page(); const n = p.nav(); const v = p.video();
  v.end(); p.advance(2000); assert.equal(n.clicks(), 1);
  v.media.currentSrc = 'lesson2.mp4'; v.media.currentTime = 0; v.media.ended = false;
  v.el.dispatchEvent(new p.win.Event('loadedmetadata')); p.advance(20000);
  v.end(); p.advance(4000); assert.equal(n.clicks(), 2);
});
test('存在未提交题目时，视频结束不越过题目', () => {
  const p = page('<video></video><div class="TiMu"><div class="Zy_TItle">请选择正确答案</div>' +
    '<ul class="Zy_ulTop"><li>A. 第一项</li><li>B. 第二项</li></ul></div>');
  const n = p.nav(); p.video().end(); p.advance(10000); assert.equal(n.clicks(), 0);
});
test('关闭自动下一节时，ended 和轮询均不翻页', () => {
  const p = page(); const n = p.nav();
  p.mod.__setSettings({ autoNext: false, autoPlay: false, autoAnswer: false });
  p.video().end(); p.advance(20000); assert.equal(n.clicks(), 0);
  assert.equal(p.messages.filter((m) => m.type === 'GOTO_NEXT').length, 0);
});
test('视频中途提交随堂题后继续播放，直到视频结束才翻页', () => {
  const p = page(); const n = p.nav(); const v = p.video(0, { currentTime: 50 });
  p.mod.__simulateSubmit(20000); p.mod.__setSubmitted(true);
  p.advance(4000); assert.equal(n.clicks(), 0);
  v.end(); p.advance(4000); assert.equal(n.clicks(), 1);
  p.advance(20000); assert.equal(n.clicks(), 1);
});
test('题干中的“正确答案”不被当作提交结果', () => {
  const p = page('<video></video><div class="Zy_TItle">请选择正确答案</div>');
  assert.equal(p.mod.resultsDetected(), false);
  p.win.document.body.insertAdjacentHTML('beforeend', '<div>正确答案：A</div>');
  assert.equal(p.mod.resultsDetected(), true);
});
test('切换章节后旧的已结束播放器暂留 DOM，不会再次跳节', () => {
  const p = page(); const n = p.nav();
  p.video().end(); p.advance(2000); assert.equal(n.clicks(), 1);
  p.win.history.pushState({}, '', '?chapterId=2');
  p.advance(20000); assert.equal(n.clicks(), 1);
});
test('异步翻页请求期间暂停本地重试，旧章节响应不锁住新章节', () => {
  let respond;
  const p = page('', (_, cb) => { respond = cb; });
  const v = p.video(); v.end(); p.advance(10000);
  assert.equal(p.messages.filter((m) => m.type === 'GOTO_NEXT').length, 1);
  p.win.history.pushState({}, '', '?chapterId=2');
  v.media.currentSrc = 'lesson2.mp4'; v.media.currentTime = 0; v.media.ended = false;
  p.advance(2000); respond({ ok: true, advanced: true, frameId: 0 });
  const n = p.nav(); v.end(); p.advance(2000); assert.equal(n.clicks(), 1);
});
test('手动下一节通过真实消息入口，关闭自动下一节也可使用', () => {
  const p = page(); const n = p.nav();
  p.mod.__setSettings({ autoNext: false, autoPlay: false, autoAnswer: false });
  const r = p.action({ type: 'ACTION', action: 'NEXT_CHAPTER', byUser: true });
  assert.equal(r.ok, true); assert.equal(n.clicks(), 1);
});
test('禁用下一节按钮不被当作成功翻页', () => {
  const p = page('<video></video><button disabled>下一节</button>');
  let clicks = 0; p.win.document.querySelector('button').addEventListener('click', () => clicks++);
  assert.equal(p.mod.clickNextChapter(), false); assert.equal(clicks, 0);
});
test('播放器 next 控件不被当作课程下一节', () => {
  const p = page('<video></video><div class="vjs-control-bar"><button class="next">下一节</button></div>');
  assert.equal(p.mod.findNextButton(), null);
});
test('目录没有 active 类时，按当前 chapterId 定位下一章节', () => {
  const p = page('<video></video><ul><li><a href="?chapterId=1">第一节</a></li>' +
    '<li><a id="chapter2" href="?chapterId=2">第二节</a></li></ul>');
  let clicks = 0; p.win.document.getElementById('chapter2').addEventListener('click', (e) => { e.preventDefault(); clicks++; });
  assert.equal(p.mod.clickNextChapter(), true); assert.equal(clicks, 1);
});
test('时长未知但 native ended=true，仍按结束事件翻页', () => {
  const p = page(); const n = p.nav();
  p.video(0, { duration: Infinity }).end(); p.advance(2000); assert.equal(n.clicks(), 1);
});
test('单个播放器 play() 同步抛错不打断其它视频的结束检测', () => {
  const p = page('<video style="display:none"></video><video></video>'); const n = p.nav();
  const broken = p.video(0, { paused: true });
  broken.el.play = () => { throw new Error('模拟播放器尚未就绪'); };
  p.video(1, { currentTime: 100, paused: true });
  p.mod.__setSettings({ autoPlay: true, autoAnswer: false, autoSubmitPage: false });
  p.advance(6000); assert.equal(n.clicks(), 1);
  assert.match(p.mod.state.lastError, /模拟播放器尚未就绪/);
});
test('带 aria-label 的无文本下一节按钮可识别', () => {
  const p = page('<video></video><button aria-label="下一节"></button>');
  assert.equal(p.mod.findNextButton(), p.win.document.querySelector('button'));
});
test('祖先 aria-disabled 阻止点击，解除禁用后可继续翻页', () => {
  const p = page('<video></video><div aria-disabled="true"><div class="jb_btn">下一节</div></div>');
  let clicks = 0; const button = p.win.document.querySelector('.jb_btn');
  button.addEventListener('click', () => clicks++);
  p.video().end(); p.advance(4000); assert.equal(clicks, 0);
  button.parentElement.removeAttribute('aria-disabled');
  p.advance(4000); assert.equal(clicks, 1);
});
test('截图场景：video 子 iframe 可点击同源外层页面的下一节', () => {
  const p = page('', undefined, '<div id="courseNext" class="jb_btn">下一节</div>');
  let clicks = 0; p.outer.document.getElementById('courseNext').addEventListener('click', () => clicks++);
  p.video(0, { duration: 294 }).end(); p.advance(4000);
  assert.equal(clicks, 1);
  assert.equal(p.messages.filter(m => m.type === 'GOTO_NEXT').length, 0);
  p.advance(20000); assert.equal(clicks, 1);
});
test('同源父帧没有下一节按钮时可通过父帧目录定位下一章', () => {
  const p = page('', undefined, '<ul><li class="active"><a href="?chapterId=1">第一节</a></li>' +
    '<li><a id="chapterNext" href="?chapterId=2">第二节</a></li></ul>');
  let clicks = 0; p.outer.document.getElementById('chapterNext').addEventListener('click', e => { e.preventDefault(); clicks++; });
  p.video().end(); p.advance(4000); assert.equal(clicks, 1);
});
test('跨 iframe 的诊断能够报告外层下一节入口', () => {
  const p = page('', undefined, '<div id="courseNext" class="jb_btn">下一节</div>');
  p.video();
  const state = p.action({ type: 'GET_STATE' }).state;
  assert.match(state.nextBtn, /jb_btn/);
  assert.equal(state.scriptVersion, require('./manifest.json').version);
});
test('截图中的标题加空正文，稳定等待后自动下一节且不重复点击', () => {
  const p = page('<h1>“两弹一星”精神解读</h1>'); const n = p.nav();
  p.advance(6000); assert.equal(n.clicks(), 0);
  p.advance(6000); assert.equal(n.clicks(), 1);
  p.advance(20000); assert.equal(n.clicks(), 1);
});
test('目录、搜索和目录完成图标不被计入章节正文', () => {
  const p = page('<div><span>“两弹一星”精神解读</span></div>' +
    '<div><div>目录 讨论 笔记 标注</div><input placeholder="搜索">' +
    '<ul><li>3.2 “两弹一星”精神解读<img src="check.png"></li><li>3.3 核工业精神解读</li></ul></div>');
  const n = p.nav(); p.advance(12000); assert.equal(n.clicks(), 1);
});
test('空白期间正文延迟出现，取消空章节跳转并重新等待阅读', () => {
  const p = page('<h1>章节标题</h1>'); const n = p.nav(); p.advance(4000);
  p.win.document.body.insertAdjacentHTML('afterbegin', '<p>这是一段需要阅读的课程正文。</p>');
  p.advance(20000); assert.equal(n.clicks(), 0);
});
test('已完成加载的空 iframe 章节可以自动翻页', () => {
  const p = page('<h1>章节标题</h1><iframe></iframe>'); const n = p.nav();
  const doc = p.win.document.querySelector('iframe').contentDocument;
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  p.advance(12000); assert.equal(n.clicks(), 1);
});
test('课程 iframe 仍在加载时不把空白当成空章节', () => {
  const p = page('<h1>章节标题</h1><iframe src="https://mooc1.chaoxing.com/pending"></iframe>'); const n = p.nav();
  Object.defineProperty(p.win.document.querySelector('iframe').contentDocument, 'readyState', { configurable: true, value: 'loading' });
  p.advance(20000); assert.equal(n.clicks(), 0);
});
test('不可读取的课程 iframe 不自动跳过', () => {
  const p = page('<h1>章节标题</h1><iframe src="https://example.com/content"></iframe>'); const n = p.nav();
  Object.defineProperty(p.win.document.querySelector('iframe'), 'contentDocument', { get: () => null });
  p.advance(20000); assert.equal(n.clicks(), 0);
});
test('题目容器尚未填充内容时仍等待题目加载', () => {
  const p = page('<h1>章节标题</h1><div class="TiMu"></div>'); const n = p.nav();
  p.advance(20000); assert.equal(n.clicks(), 0);
});
test('图片和文档课程不会被当作空章节', () => {
  for (const content of ['<img src="lesson.png">', '<object data="lesson.pdf"></object>']) {
    const p = page('<h1>章节标题</h1>' + content); const n = p.nav();
    p.advance(20000); assert.equal(n.clicks(), 0);
  }
});
test('显式加载提示未消失时不自动跳过', () => {
  const p = page('<h1>章节标题</h1><div aria-busy="true">加载中</div>'); const n = p.nav();
  p.advance(20000); assert.equal(n.clicks(), 0);
});
test('空章节关闭自动下一节时不翻页，重新开启后重新等待', () => {
  const p = page('<h1>章节标题</h1>'); const n = p.nav();
  p.mod.__setSettings({ autoNext: false, autoPlay: false, autoAnswer: false });
  p.advance(20000); assert.equal(n.clicks(), 0);
  p.mod.__setSettings({ autoNext: true, autoPlay: false, autoAnswer: false });
  p.advance(4000); assert.equal(n.clicks(), 0);
  p.advance(10000); assert.equal(n.clicks(), 1);
});
test('连续两个空章节切换后，各自等待并翻页一次', () => {
  const p = page('<h1>章节标题</h1>'); const n = p.nav();
  p.advance(12000); assert.equal(n.clicks(), 1);
  p.win.history.pushState({}, '', '?chapterId=2');
  p.advance(4000); assert.equal(n.clicks(), 1);
  p.advance(10000); assert.equal(n.clicks(), 2);
});
test('非课程首页及视频子帧空白时不触发空章节翻页', () => {
  const p = page('<h1>普通页面</h1>'); const n = p.nav();
  p.win.history.pushState({}, '', '/mycourse/studentwork?workId=1');
  p.advance(20000); assert.equal(n.clicks(), 0);
  const child = page('<h1>空子页面</h1>', undefined, '<button id="outerNext">下一节</button>');
  let clicks = 0; child.outer.document.getElementById('outerNext').addEventListener('click', () => clicks++);
  child.advance(20000); assert.equal(clicks, 0);
});
test('课程主页面加载完成后才开始空章节等待', () => {
  const p = page('<h1>章节标题</h1>'); const n = p.nav();
  Object.defineProperty(p.win.document, 'readyState', { configurable: true, value: 'loading' });
  p.advance(20000); assert.equal(n.clicks(), 0);
  Object.defineProperty(p.win.document, 'readyState', { configurable: true, value: 'complete' });
  p.advance(4000); assert.equal(n.clicks(), 0);
  p.advance(10000); assert.equal(n.clicks(), 1);
});
test('iframe 内含有阅读正文时，不按空章节的短等待跳过', () => {
  const p = page('<h1>章节标题</h1><iframe></iframe>'); const n = p.nav();
  const doc = p.win.document.querySelector('iframe').contentDocument;
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  doc.body.innerHTML = '<p>需要阅读的章节正文</p>';
  p.advance(20000); assert.equal(n.clicks(), 0);
});

test('短阅读正文停留 30 秒后下一节，成功后持续幂等', () => {
  const p = page('<h1>阅读章节</h1><p>需要阅读的正文内容。</p>'); const n = p.nav();
  p.advance(28000); assert.equal(n.clicks(), 0);
  p.advance(6000); assert.equal(n.clicks(), 1);
  p.advance(60000); assert.equal(n.clicks(), 1);
});

function scrollable(el, height, viewport) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => viewport });
}

test('长阅读正文逐屏滚动，到达底部后等待 8 秒才下一节', () => {
  const p = page('<article>很长的课程阅读正文。</article>'); const n = p.nav();
  const scroller = p.win.document.documentElement;
  scrollable(scroller, 12000, 600);
  p.advance(6000); assert.equal(scroller.scrollTop, 0);
  p.advance(4000); assert.ok(scroller.scrollTop > 0 && scroller.scrollTop < 12000);
  p.advance(26000); assert.equal(n.clicks(), 0);
  while (scroller.scrollTop < 11400) p.advance(2000);
  assert.equal(n.clicks(), 0);
  p.advance(6000); assert.equal(n.clicks(), 0);
  p.advance(2000); assert.equal(n.clicks(), 1);
});

test('嵌套同源 iframe 内的阅读容器滚动，底部不是课程外壳底部', () => {
  const p = page('<h1>课程</h1><iframe></iframe>'); const n = p.nav();
  const doc = p.win.document.querySelector('iframe').contentDocument;
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  doc.body.innerHTML = '<div style="overflow-y:auto">正文内容</div>';
  const scroller = doc.body.firstChild; scrollable(scroller, 3000, 300);
  p.advance(18000); assert.ok(scroller.scrollTop > 0); assert.equal(n.clicks(), 0);
  p.advance(16000); assert.equal(scroller.scrollTop, 2700); assert.equal(n.clicks(), 1);
});

test('图片资料加载中或失败保持等待，完成后到底稳定 8 秒再下一节', () => {
  const p = page('<h1>图文</h1><img src="lesson.png">'); const n = p.nav();
  const img = p.win.document.querySelector('img');
  p.advance(40000); assert.equal(n.clicks(), 0);
  Object.defineProperty(img, 'complete', { configurable: true, value: true });
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 0 });
  p.advance(40000); assert.equal(n.clicks(), 0);
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1200 });
  p.advance(6000); assert.equal(n.clicks(), 0);
  p.advance(6000); assert.equal(n.clicks(), 1);
});

test('canvas、object、embed 文档按资料浏览等待，随后下一节', () => {
  for (const html of ['<canvas></canvas>', '<object data="lesson.pdf"></object>', '<embed src="lesson.pdf">']) {
    const p = page('<h1>资料</h1>' + html); const n = p.nav();
    p.advance(28000); assert.equal(n.clicks(), 0);
    p.advance(6000); assert.equal(n.clicks(), 1);
  }
});

test('阅读确认按钮在浏览结束后点击一次，再等待记录后下一节', () => {
  const p = page('<article>课程正文</article><button id="done">完成阅读</button>'); const n = p.nav();
  let done = 0;
  p.win.document.getElementById('done').addEventListener('click', () => done++);
  p.advance(28000); assert.equal(done, 0);
  p.advance(4000); assert.equal(done, 1); assert.equal(n.clicks(), 0);
  p.advance(10000); assert.equal(done, 1); assert.equal(n.clicks(), 1);
});

test('正文等待期间出现题目，取消阅读续进', () => {
  const p = page('<p>阅读正文</p>'); const n = p.nav(); p.advance(20000);
  p.win.document.body.insertAdjacentHTML('afterbegin', '<div class="TiMu"><input type="radio"></div>');
  p.advance(60000); assert.equal(n.clicks(), 0);
});

test('阅读与视频混合页不会由阅读计时跳过视频', () => {
  const p = page('<p>阅读正文</p><video></video>'); const n = p.nav(); const v = p.video();
  p.advance(60000); assert.equal(n.clicks(), 0);
  v.end(); p.advance(2000); assert.equal(n.clicks(), 1);
});

test('阅读过程中新增正文，加载稳定等待重新计时', () => {
  const p = page('<p>第一段正文</p>'); const n = p.nav(); p.advance(24000);
  p.win.document.body.insertAdjacentHTML('afterbegin', '<p>刚加载出来的第二段正文</p>');
  p.advance(10000); assert.equal(n.clicks(), 0);
  p.advance(24000); assert.equal(n.clicks(), 1);
});

test('下一节按钮重建不重置阅读进度，点击后正文和按钮变化不重复跳节', () => {
  const p = page('<p>阅读正文</p>'); const old = p.nav(); p.advance(20000);
  old.el.remove(); const n = p.nav();
  p.advance(14000); assert.equal(n.clicks(), 1);
  n.el.remove(); const fresh = p.nav();
  p.win.document.body.insertAdjacentHTML('afterbegin', '<p>补充正文</p>');
  p.advance(60000); assert.equal(fresh.clicks(), 0);
});

test('阅读关闭自动下一节不滚动不点击，开启后重新计时', () => {
  const p = page('<p>阅读正文</p>'); const n = p.nav(); const scroller = p.win.document.documentElement;
  scrollable(scroller, 3000, 600);
  p.mod.__setSettings({ autoNext: false, autoPlay: false, autoAnswer: false });
  p.advance(60000); assert.equal(scroller.scrollTop, 0); assert.equal(n.clicks(), 0);
  p.mod.__setSettings({ autoNext: true, autoPlay: false, autoAnswer: false });
  p.advance(6000); assert.equal(scroller.scrollTop, 0);
  p.advance(28000); assert.equal(n.clicks(), 1);
});

test('连续阅读章节切换，各自重新浏览和跳节', () => {
  const p = page('<p>阅读正文</p>'); const n = p.nav(); p.advance(34000);
  assert.equal(n.clicks(), 1);
  p.win.history.pushState({}, '', '?chapterId=2');
  p.advance(28000); assert.equal(n.clicks(), 1);
  p.advance(6000); assert.equal(n.clicks(), 2);
});

test('只有顶层目录入口时，阅读后通过目录下一章跳转', () => {
  const p = page('<p>阅读正文</p><aside><ul><li><a href="?chapterId=1">第一章</a></li>' +
    '<li><a id="chapterNext" href="?chapterId=2">第二章</a></li></ul></aside>');
  let clicks = 0; p.win.document.getElementById('chapterNext').addEventListener('click', e => { e.preventDefault(); clicks++; });
  p.advance(34000); assert.equal(clicks, 1);
});

test('资料 iframe 的下一页控件不会替代课程下一节', () => {
  const p = page('<h1>阅读</h1><iframe></iframe>'); const n = p.nav();
  const doc = p.win.document.querySelector('iframe').contentDocument;
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  doc.body.innerHTML = '<p>文档正文</p><button class="next">下一页</button>';
  let pages = 0; doc.querySelector('button').addEventListener('click', () => pages++);
  p.advance(34000); assert.equal(n.clicks(), 1); assert.equal(pages, 0);
});

test('阅读输入、讨论编辑器和问卷仍等待交互，页码命名不绕过限制', () => {
  for (const html of ['<textarea></textarea>', '<div contenteditable="true"></div>', '<input id="pageAnswer">', '<select><option>请选择</option></select>']) {
    const p = page('<p>阅读正文</p>' + html); const n = p.nav();
    p.advance(60000); assert.equal(n.clicks(), 0);
  }
});

test('文档工具栏的页码和缩放输入不阻止资料浏览', () => {
  const p = page('<p>文档正文</p><div role="toolbar"><input id="pageNumber"><select id="zoom"><option>100%</option></select></div>');
  const n = p.nav(); p.advance(34000); assert.equal(n.clicks(), 1);
});

test('资料子帧响应只浏览内容，始终不点击父页面下一节', () => {
  const p = page('<p>子帧阅读正文</p>', undefined, '<button id="parentNext">下一节</button>', undefined,
    'https://mooc1.chaoxing.com/ananas/modules/read/index.html');
  let clicks = 0; p.outer.document.getElementById('parentNext').addEventListener('click', () => clicks++);
  let state = p.action({ type: 'ACTION', action: 'INSPECT_CONTENT' });
  assert.equal(state.content.kind, 'reading'); assert.equal(state.content.ready, false);
  p.advance(34000); state = p.action({ type: 'ACTION', action: 'INSPECT_CONTENT' });
  assert.equal(state.content.ready, true); assert.equal(clicks, 0);
});

function opaqueReading(reply) {
  const p = page('<p>课程阅读资料</p><iframe src="https://mooc2.chaoxing.com/ananas/modules/read/index.html"></iframe>',
    undefined, undefined, reply);
  Object.defineProperty(p.win.document.querySelector('iframe'), 'contentDocument', { get: () => null });
  return p;
}

test('跨域资料帧确认已浏览后，顶层自动下一节且请求地址准确', () => {
  const p = opaqueReading((msg, cb) => cb({ ok: true, content: { reason: '', kind: 'reading', signature: 'reader-1', ready: true } }));
  const n = p.nav(); p.advance(34000); assert.equal(n.clicks(), 1);
  const requests = p.messages.filter(m => m.type === 'GET_FRAME_CONTENT');
  assert.ok(requests.length > 0); assert.equal(requests[0].url, p.win.document.querySelector('iframe').src);
  assert.equal(requests[0].parentUrl, p.win.document.URL);
});

test('跨域资料尚未浏览到底时，顶层保持等待而不按 30 秒强行跳节', () => {
  let ready = false;
  const p = opaqueReading((msg, cb) => cb({ ok: true, content: { reason: '', kind: 'reading', signature: 'reader-1', ready } }));
  const n = p.nav(); p.advance(60000); assert.equal(n.clicks(), 0);
  ready = true; p.advance(6000); assert.equal(n.clicks(), 0);
  p.advance(6000); assert.equal(n.clicks(), 1);
});

test('跨域帧含视频/题目时，阅读链路保持等待', () => {
  const p = opaqueReading((msg, cb) => cb({ ok: true, content: { reason: '等待题目完成', ready: false } }));
  const n = p.nav(); p.advance(60000); assert.equal(n.clicks(), 0);
});

test('跨域资料检查无响应会重试，失败不冒充空章节', () => {
  const p = opaqueReading(() => {}); const n = p.nav();
  p.advance(60000); assert.equal(n.clicks(), 0);
  assert.ok(p.messages.filter(m => m.type === 'GET_FRAME_CONTENT').length > 2);
});

test('跨域资料旧章节响应被丢弃，新章节重新检查并等待', () => {
  const callbacks = [];
  const p = opaqueReading((msg, cb) => callbacks.push(cb)); const n = p.nav(); p.advance(2000);
  p.win.history.pushState({}, '', '?chapterId=2'); p.advance(2000);
  callbacks[0]({ ok: true, content: { reason: '', kind: 'reading', signature: 'old', ready: true } });
  p.advance(60000); assert.equal(n.clicks(), 0);
});

test('正文 iframe 重建即使地址相同也重新等待，防旧内容状态误放行', () => {
  const p = page('<p>课程正文</p><iframe></iframe>'); const n = p.nav();
  function ready(frame) {
    Object.defineProperty(frame.contentDocument, 'readyState', { configurable: true, value: 'complete' });
    frame.contentDocument.body.innerHTML = '<p>相同正文</p>';
  }
  const old = p.win.document.querySelector('iframe'); ready(old); p.advance(24000);
  old.remove(); const fresh = p.win.document.createElement('iframe'); p.win.document.body.prepend(fresh); ready(fresh);
  p.advance(10000); assert.equal(n.clicks(), 0);
  p.advance(24000); assert.equal(n.clicks(), 1);
});

test('阅读状态和诊断输出浏览倒计时与版本', () => {
  const p = page('<p>阅读正文</p>'); p.nav(); p.advance(10000);
  const st = p.action({ type: 'GET_STATE' }).state;
  assert.match(st.chapterStatus, /阅读正文浏览.*秒/);
  assert.equal(st.scriptVersion, require('./manifest.json').version);
  assert.match(p.action({ type: 'ACTION', action: 'DUMP' }).dump, /章节状态：阅读正文浏览/);
});

test('原生音频复用播放和结束链路，阅读计时不提前跳过音频', () => {
  const p = page('<p>音频课程简介</p><audio loop></audio>'); const n = p.nav(); const a = p.video();
  p.mod.__setSettings({ autoPlay: true, autoAnswer: false, autoSubmitPage: false, mute: true, speed: 1.5 });
  a.media.paused = true;
  p.advance(4000); assert.equal(a.media.paused, false); assert.equal(a.el.loop, false);
  assert.equal(a.el.muted, true); assert.equal(a.el.playbackRate, 1.5);
  p.advance(40000); assert.equal(n.clicks(), 0);
  a.end(); p.advance(2000); assert.equal(n.clicks(), 1);
  p.advance(40000); assert.equal(n.clicks(), 1);
});

test('音频和视频同页，全部播放结束后才下一节', () => {
  const p = page('<video></video><audio></audio>'); const n = p.nav();
  const v = p.video(0), a = p.video(1);
  v.end(); p.advance(4000); assert.equal(n.clicks(), 0);
  a.end(); p.advance(2000); assert.equal(n.clicks(), 1);
});

test('音频子帧结束后能够点击同源父页下一节', () => {
  const p = page('<audio></audio>', undefined, '<button id="parentNext">下一节</button>', undefined,
    'https://mooc1.chaoxing.com/ananas/modules/audio/index.html');
  let clicks = 0; p.outer.document.getElementById('parentNext').addEventListener('click', () => clicks++);
  p.video().end(); p.advance(2000); assert.equal(clicks, 1);
  const state = p.action({ type: 'GET_STATE' }).state;
  assert.equal(state.hasAudio, true); assert.equal(state.hasVideo, false); assert.match(state.videoStatus, /音频/);
});

test('跨域资料 iframe 重新加载后清除缓存，迟到响应不能放行新文档', () => {
  let loading = false, oldCallback;
  const p = opaqueReading((msg, cb) => {
    if (!oldCallback) oldCallback = cb;
    cb({ ok: true, content: { reason: loading ? '等待课程内容加载' : '', kind: 'reading', signature: 'reader', ready: !loading } });
  });
  const n = p.nav(); p.advance(20000); assert.equal(n.clicks(), 0);
  loading = true;
  p.win.document.querySelector('iframe').dispatchEvent(new p.win.Event('load'));
  oldCallback({ ok: true, content: { reason: '', kind: 'reading', signature: 'old-reader', ready: true } });
  p.advance(60000); assert.equal(n.clicks(), 0);
});

test('顶层只有文档下一页时不冒充章节入口，目录入口仍可翻章', () => {
  const p = page('<p>阅读正文</p><button class="next" id="nextPage">下一页</button>');
  let pages = 0; p.win.document.querySelector('button').addEventListener('click', () => pages++);
  p.advance(60000); assert.equal(pages, 0);
  p.win.document.body.insertAdjacentHTML('beforeend', '<aside><a href="?chapterId=1">第一章</a><a id="chapter2" href="?chapterId=2">第二章</a></aside>');
  let chapters = 0; p.win.document.getElementById('chapter2').addEventListener('click', e => { e.preventDefault(); chapters++; });
  p.advance(34000); assert.equal(chapters, 1); assert.equal(pages, 0);
});

test('文档工具栏内的选择题输入仍不能按页码控件忽略', () => {
  const p = page('<p>正文</p><div role="toolbar"><input type="radio" id="pageChoice"></div>');
  const n = p.nav(); p.advance(60000); assert.equal(n.clicks(), 0);
});

test('阅读确认按钮在多层同名包装中仍点击实际按钮', () => {
  const p = page('<p>正文</p><div><div><button id="done">完成阅读</button></div></div>'); const n = p.nav();
  let done = 0; p.win.document.getElementById('done').addEventListener('click', () => done++);
  p.advance(42000); assert.equal(done, 1); assert.equal(n.clicks(), 1);
});

test('文档 iframe 已完成网页加载但尚无正文时等待渲染，之后重新浏览', () => {
  const p = page('<p>资料章节</p><iframe src="https://mooc1.chaoxing.com/ananas/modules/pdf/index.html"></iframe>'); const n = p.nav();
  const doc = p.win.document.querySelector('iframe').contentDocument;
  doc.open(); doc.write('<body></body>'); doc.close();
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  p.advance(40000); assert.equal(n.clicks(), 0);
  doc.body.innerHTML = '<canvas></canvas>';
  p.advance(28000); assert.equal(n.clicks(), 0);
  p.advance(6000); assert.equal(n.clicks(), 1);
});

test('下一节禁用时仍滚动阅读，浏览完成解除禁用后立即续进', () => {
  const p = page('<p>长篇阅读正文</p>'); const n = p.nav();
  n.el.setAttribute('aria-disabled', 'true');
  const scroller = p.win.document.documentElement; scrollable(scroller, 3000, 600);
  p.advance(34000); assert.equal(scroller.scrollTop, 2400); assert.equal(n.clicks(), 0);
  n.el.removeAttribute('aria-disabled');
  p.advance(2000); assert.equal(n.clicks(), 1);
});

function docFixture(html) {
  const p = page('<h1>文档课程</h1><iframe src="https://mooc1.chaoxing.com/ananas/modules/pdf/index.html"></iframe>');
  const n = p.nav(), frame = p.win.document.querySelector('iframe'), doc = frame.contentDocument;
  doc.open(); doc.write('<!doctype html><html><body>' + html + '</body></html>'); doc.close();
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  return { p, n, doc };
}

test('文档后续页面懒加载图片不会阻止开始滚动，到底且加载完成后才跳节', () => {
  const { p, n, doc } = docFixture('<div id="viewer" style="overflow-y:auto"><img loading="lazy" src="page1.png"><img loading="lazy" src="page2.png"></div>');
  const viewer = doc.getElementById('viewer'); scrollable(viewer, 3000, 600);
  const loaded = new Set();
  doc.querySelectorAll('img').forEach((img, i) => {
    Object.defineProperty(img, 'complete', { configurable: true, get: () => loaded.has(i) });
    Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => loaded.has(i) ? 1200 : 0 });
  });
  viewer.addEventListener('scroll', () => {
    loaded.add(0); if (viewer.scrollTop >= 1800) loaded.add(1);
  });
  p.advance(12000); assert.ok(viewer.scrollTop > 0, '懒加载时必须先滚动才能触发加载'); assert.equal(n.clicks(), 0);
  p.advance(24000); assert.equal(viewer.scrollTop, 2400); assert.equal(loaded.size, 2); assert.equal(n.clicks(), 1);
});

test('文档每次滚动新增一页时，不反复重置 8 秒启动等待', () => {
  const { p, n, doc } = docFixture('<div id="viewer" style="overflow-y:auto"><canvas width="600" height="800"></canvas></div>');
  const viewer = doc.getElementById('viewer'); let height = 2000, pageCount = 1;
  Object.defineProperty(viewer, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(viewer, 'clientHeight', { configurable: true, value: 600 });
  viewer.addEventListener('scroll', () => {
    if (pageCount++ < 5) { height += 600; viewer.insertAdjacentHTML('beforeend', '<canvas width="600" height="800"></canvas>'); }
  });
  p.advance(30000); assert.ok(viewer.scrollTop >= 3800, '新增页不能让滚动每次停 8 秒');
  p.advance(20000); assert.equal(n.clicks(), 1);
});

test('文档使用 body 作为滚动根节点时，识别 body 并到末尾', () => {
  const { p, n, doc } = docFixture('<p>文档正文</p><canvas></canvas>');
  Object.defineProperty(doc, 'scrollingElement', { configurable: true, value: null });
  scrollable(doc.body, 4000, 600);
  p.advance(38000); assert.equal(doc.body.scrollTop, 3400); assert.equal(n.clicks(), 1);
});

test('文档阅读器 overflow hidden 但可编程滚动的容器仍逐屏浏览', () => {
  const { p, n, doc } = docFixture('<div id="viewerContainer" style="overflow:hidden"><canvas></canvas></div>');
  const viewer = doc.getElementById('viewerContainer'); scrollable(viewer, 4000, 600);
  p.advance(38000); assert.equal(viewer.scrollTop, 3400); assert.equal(n.clicks(), 1);
});

test('文档工具栏搜索和缩放按钮及损坏的装饰图标不阻止正文滚动', () => {
  const { p, n, doc } = docFixture('<div role="toolbar"><input type="search" placeholder="搜索文档"><img src="icon.png"></div>' +
    '<div id="viewer" style="overflow:auto"><canvas></canvas></div>');
  const viewer = doc.getElementById('viewer'); scrollable(viewer, 3000, 600);
  p.advance(34000); assert.equal(viewer.scrollTop, 2400); assert.equal(n.clicks(), 1);
});

test('用户诊断场景：只检查当前 knowledge/cards 正文，外壳输入和隐藏音频不阻塞', () => {
  const p = page('<h1>文档课程</h1><input type="text" placeholder="搜索">' +
    '<textarea>笔记编辑器</textarea><iframe id="cards" src="https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?knowledgeid=1"></iframe>' +
    '<iframe hidden src="javascript:void(0)"></iframe><iframe hidden src="https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1"></iframe>');
  const n = p.nav(); const doc = p.win.document.getElementById('cards').contentDocument;
  doc.open(); doc.write('<body><audio style="display:none"></audio><div style="display:none"><textarea></textarea></div>' +
    '<div id="viewer" style="overflow:auto"><canvas></canvas></div></body>'); doc.close();
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
  const viewer = doc.getElementById('viewer'); scrollable(viewer, 4000, 600);
  p.advance(38000); assert.equal(viewer.scrollTop, 3400); assert.equal(n.clicks(), 1);
});

test('顶层隐藏的通用输入不阻止独立文档，真正显示的作答输入仍阻塞', () => {
  const p = page('<p>正文</p><input style="display:none" name="shell"><audio hidden></audio><canvas></canvas>'); const n = p.nav();
  p.advance(34000); assert.equal(n.clicks(), 1);
  p.win.history.pushState({}, '', '?chapterId=2');
  p.win.document.body.insertAdjacentHTML('afterbegin', '<input type="text" placeholder="请输入答案">');
  p.advance(60000); assert.equal(n.clicks(), 1);
});

test('cards 帧隐藏音频不抢占阅读状态，真实可见音频仍上报', () => {
  const p = page('<p>文档正文</p><audio style="display:none"></audio>', undefined, '<button>下一节</button>', undefined,
    'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?knowledgeid=1');
  assert.equal(p.action({ type: 'GET_STATE' }).state.hasAudio, false);
  p.win.document.querySelector('audio').style.display = '';
  assert.equal(p.action({ type: 'GET_STATE' }).state.hasAudio, true);
});

test('跨域文档逐页更新指纹时，稳定身份不重置浏览计时', () => {
  let pageNumber = 0;
  const p = opaqueReading((msg, cb) => cb({ ok: true, content: {
    reason: '', kind: 'document', documentMode: true, identity: 'document-1', signature: 'page-' + Math.min(pageNumber++, 10), ready: true
  } }));
  const n = p.nav(); p.advance(40000); assert.equal(n.clicks(), 1);
});

test('同一文档加载结束后未加载资源不再阻止滚动，但失败正文图片仍不放行', () => {
  const { p, n, doc } = docFixture('<div id="viewerContainer" style="height:400px;overflow:auto"><img src="broken.png" style="height:800px"></div>');
  const viewer = doc.getElementById('viewerContainer'); scrollable(viewer, 3000, 600);
  const img = doc.querySelector('img');
  Object.defineProperty(img, 'complete', { configurable: true, value: true });
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 0 });
  p.advance(40000); assert.equal(viewer.scrollTop, 2400); assert.equal(n.clicks(), 0);
  assert.match(p.action({ type: 'GET_STATE' }).state.documentStatus, /失败图片 1/);
});

test('辅助空子帧识别为休眠降频，课程视频/题目子帧保持活跃', () => {
  const idle = page('<div>辅助工具栏</div>', null, '<div>course</div>', null, 'https://mooc1.chaoxing.com/common/stats');
  assert.equal(idle.mod.isIdleSubframe(), true);
  const active = page('<video></video>', null, '<div>course</div>', null, 'https://mooc1.chaoxing.com/ananas/modules/video/index.html');
  assert.equal(active.mod.isIdleSubframe(), false);
});
console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exitCode = fail ? 1 : 0;
