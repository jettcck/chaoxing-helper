/* 真实 Edge 布局回归：仅访问本机测试页面，使用独立无头浏览器。 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert/strict');
const { createRequire } = require('module');
let chromium;
try { ({ chromium } = require('playwright')); }
catch (_) {
  ({ chromium } = createRequire('C:/Users/王锦楠/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/package.json')('playwright'));
}

const bootstrap = `<script>
  window.testClicks = 0;
  window.chrome = {
    runtime: { lastError: null, getURL: p => p,
      onMessage: { addListener(fn) { window.testListener = fn; } },
      sendMessage(msg, cb) {
        if (msg.type === 'LLM_CHAT' && window.testQuiz) {
          const prompt = msg.messages[1].content;
          cb({ ok: true, answer: JSON.stringify({ answer: prompt.includes('共 2 空') ? ['甲，乙', '丙'] : window.testEssay }) });
        } else if (cb) cb({ ok: false });
      } },
    storage: { local: { get(key, cb) { cb({ cx_settings: {
      autoPlay: false, autoAnswer: false, autoSubmitPage: false, useAI: !!window.testQuiz
    } }); }, set(data, cb) { if (cb) cb(); } } }
  };
</script><script src="/shared.js"></script><script src="/modules/text_utils.js"></script><script src="/modules/prompt.js"></script><script src="/content.js"></script>`;
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
function html(body, scripts = '') {
  return '<!doctype html><html><head><style>body{margin:0}canvas{display:block;width:600px;height:700px}iframe{width:650px;height:480px}</style></head><body>' + body + scripts + bootstrap + '</body></html>';
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (['/shared.js', '/modules/text_utils.js', '/modules/prompt.js', '/content.js'].includes(url.pathname)) {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.end(fs.readFileSync(path.join(__dirname, url.pathname.slice(1)))); return;
  }
  const mode = url.searchParams.get('mode');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (url.pathname === '/editor') {
    res.end('<!doctype html><body contenteditable="true"><script>document.body.addEventListener("input",()=>{parent.testEditorEvents++});</script></body>'); return;
  }
  if (url.pathname === '/mycourse/studentwork') {
    const essay = '核技术在能源、医疗、农业和工业领域具有多种用途。核医学检查能够帮助医生判断病情，放射治疗可用于部分肿瘤治疗。工业无损检测能够发现材料内部缺陷，农业领域可开展育种和食品处理研究。未来的发展方向包括提高能源利用效率、拓展精准医疗、改进环境监测，并通过更可靠的工程管理支持技术应用。';
    const editor = mode === 'inline' ? '<div contenteditable="true" id="editor" style="min-height:120px"></div>' : '<textarea name="answer" hidden></textarea><iframe id="editor" src="/editor"></iframe>';
    res.end(html('<div class="questionLi" id="blank"><div class="mark_name">【填空题】依次填写两个名称（）（）。</div><input id="blank1"><textarea id="blank2"></textarea></div>' +
      '<div class="questionLi"><div class="mark_name">【论述题】请讨论核技术的用途。</div><div role="toolbar"><label>段落</label><label>字体</label></div>' + editor + '<span>最少 100 字</span></div>' +
      '<button id="submit" onclick="testClicks++">提交</button>', '<script>window.testQuiz=true;window.testEditorEvents=0;window.testEssay=' + JSON.stringify(essay) + ';</script>')); return;
  }
  if (url.pathname === '/mycourse/studentstudy') {
    res.end(html('<h1>文档章节</h1><input placeholder="搜索课程"><textarea>笔记编辑器</textarea>' +
      '<iframe src="/mooc-ans/knowledge/cards?knowledgeid=1&mode=' + mode + '"></iframe>' +
      '<button onclick="testClicks++">下一节</button>')); return;
  }
  if (url.pathname === '/mooc-ans/knowledge/cards') {
    res.end(html('<audio hidden></audio><iframe src="/ananas/modules/pdf/index.html?mode=' + mode + '"></iframe>')); return;
  }
  let body = '<div role="toolbar"><input type="search" placeholder="搜索文档"><img src="missing-icon.png"></div>';
  const canvases = '<canvas></canvas>'.repeat(5);
  let scripts = '';
  if (mode === 'body') body += canvases;
  else if (mode === 'lazy') {
    body += '<div id="viewerContainer" style="height:400px;overflow:auto"><canvas></canvas>' +
      '<img id="lazy" loading="lazy" data-src="' + png + '" style="display:block;width:600px;height:700px"></div>';
    scripts = `<script>
      const viewer = document.getElementById('viewerContainer'); let pages = 0;
      viewer.addEventListener('scroll', () => {
        if (pages++ < 4) viewer.insertAdjacentHTML('beforeend', '<canvas></canvas>');
        const img = document.getElementById('lazy'); if (!img.src) img.src = img.dataset.src;
      });
    </script>`;
  } else body += '<div id="viewerContainer" style="height:400px;overflow:hidden">' + canvases + '</div>';
  if (mode === 'quiz') body += '<div class="TiMu"><input type="radio">尚未作答的题目</div>';
  res.end(html(body, scripts));
});

async function state(page) {
  return page.evaluate(() => {
    let response;
    testListener({ type: 'GET_STATE' }, {}, r => response = r);
    return { clicks: testClicks, ...response.state };
  });
}

(async () => {
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const edge = process.env.CX_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    browser = await chromium.launch({ executablePath: edge, headless: true });
    let passed = 0;
    for (const mode of ['hidden', 'body', 'lazy', 'quiz']) {
      const page = await browser.newPage();
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.clock.install({ time: new Date(100000) });
      await page.goto('http://127.0.0.1:' + server.address().port + '/mycourse/studentstudy?chapterId=1&mode=' + mode);
      const reader = page.frames().find(frame => frame.url().includes('/ananas/modules/pdf/'));
      assert.ok(reader, '文档帧已加载');
      await page.clock.runFor(16000);
      const position = await reader.evaluate(() => {
        const el = document.getElementById('viewerContainer') || document.scrollingElement;
        return { top: el.scrollTop, end: el.scrollHeight - el.clientHeight };
      });
      if (mode !== 'quiz') assert.ok(position.top > 0 && position.top < position.end, '实际布局中逐屏滚动');
      else assert.equal(position.top, 0, '未完成题目保持等待');
      assert.equal((await state(page)).clicks, 0, '浏览中不提前翻页');
      await page.clock.runFor(40000);
      const result = await state(page);
      assert.equal(result.clicks, mode === 'quiz' ? 0 : 1, '正文到末尾后跳节一次');
      assert.equal(errors.length, 0, errors.join('\n'));
      await page.clock.runFor(20000);
      assert.equal((await state(page)).clicks, result.clicks, '不重复翻页');
      console.log('PASS 真实 Edge 文档布局：' + mode + '｜' + (result.documentStatus || result.chapterStatus));
      passed += 1;
      await page.close();
    }
    for (const mode of ['inline', 'iframe']) {
      const page = await browser.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.clock.install({ time: new Date(100000) });
      await page.goto('http://127.0.0.1:' + server.address().port + '/mycourse/studentwork?workId=1&mode=' + mode);
      await page.evaluate(() => testListener({ type: 'ACTION', action: 'ANSWER_NOW' }, {}, result => window.testResult = result));
      await page.clock.runFor(10000);
      const result = await page.evaluate(() => {
        const editor = document.getElementById('editor');
        let state; testListener({ type: 'GET_STATE' }, {}, r => state = r.state);
        return { answer: editor.tagName === 'IFRAME' ? editor.contentDocument.body.textContent : editor.textContent,
          saved: document.querySelector('textarea[name=answer]')?.value, expected: testEssay,
          blanks: [document.getElementById('blank1').value, document.getElementById('blank2').value], state, result: testResult, clicks: testClicks, events: testEditorEvents };
      });
      assert.equal(result.result?.ok, true); assert.equal(result.state.questions, 2); assert.equal(result.state.answered, 2);
      assert.deepEqual(result.blanks, ['甲，乙', '丙']); assert.equal(result.answer, result.expected); assert.equal(result.clicks, 0);
      if (mode === 'iframe') { assert.equal(result.saved, result.expected); assert.equal(result.events, 1); }
      assert.equal(errors.length, 0, errors.join('\n'));
      await page.evaluate(() => testListener({ type: 'SETTINGS_UPDATED', settings: { autoAnswer: false, autoPlay: false, autoSubmitPage: true, useAI: true } }, {}, () => {}));
      await page.clock.runFor(2000); assert.equal((await state(page)).clicks, 1);
      console.log('PASS 真实 Edge 填空/论述：' + mode + '｜多空分别写入，论述 ' + result.answer.length + ' 字，全部确认后提交');
      passed++; await page.close();
    }
    console.log('\n结果：' + passed + ' 通过，0 失败');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(e => { console.error('FAIL', e); process.exitCode = 1; });
