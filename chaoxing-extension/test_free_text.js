/* 填空和论述回归：真正的内容脚本、同源富文本 iframe 与模型响应桩。 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert/strict');
const { createRequire } = require('module');
let JSDOM;
try { ({ JSDOM } = require('jsdom')); }
catch (_) { ({ JSDOM } = createRequire('C:/Users/王锦楠/.workbuddy/binaries/node/workspace/package.json')('jsdom')); }

const essay = '核技术在能源、医疗、农业和工业领域具有多种用途。例如，核医学检查能够辅助诊断疾病，放射治疗能够用于治疗部分肿瘤；工业无损检测能够发现材料内部缺陷。未来核技术的发展方向包括更高效的核能利用、更精准的医疗应用，以及材料科学和环境监测技术的进步。个人接触情况应根据真实经历补充，不能仅凭一般资料推断。';
const q = (id, stem, inputs, cls = 'questionLi') => `<div class="${cls}" id="${id}"><div class="mark_name">${stem}</div>${inputs}</div>`;
const source = fs.readFileSync(path.join(__dirname, 'content.js'), 'utf8');
function page(html, answer, cached = {}) {
  const dom = new JSDOM(html + '<button id="submit">提交</button>', { url: 'https://mooc1.chaoxing.com/mycourse/studentwork?workId=1' });
  const win = dom.window, requests = [];
  let listener, submits = 0;
  const prepare = w => {
    w.Element.prototype.getBoundingClientRect = function () { return { width: this.style.display === 'none' ? 0 : 120, height: 30 }; };
    Object.defineProperty(w.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
    Object.defineProperty(w.document, 'readyState', { configurable: true, value: 'complete' });
  };
  prepare(win);
  win.document.querySelectorAll('iframe').forEach(frame => {
    frame.contentDocument.open(); frame.contentDocument.write('<body contenteditable="true"></body>'); frame.contentDocument.close(); prepare(frame.contentWindow);
  });
  win.document.getElementById('submit').addEventListener('click', () => submits++);
  const sandbox = {
    window: win, document: win.document, location: win.location, console,
    module: { exports: {} }, MutationObserver: class { observe() {} },
    setInterval: () => 0, clearInterval() {},
    setTimeout: fn => setImmediate(fn), clearTimeout: id => clearImmediate(id),
    chrome: {
      runtime: { lastError: null, getURL: x => x, onMessage: { addListener(fn) { listener = fn; } },
        sendMessage(msg, cb) {
          if (msg.type === 'LLM_CHAT') { requests.push(msg); const result = typeof answer === 'function' ? answer(msg, requests.length) : answer; if (cb && result !== undefined) cb({ ok: true, answer: result }); }
          else if (cb) cb({ ok: false });
        } },
      storage: { local: { get(key, cb) {
        cb(key === 'cx_settings' ? { cx_settings: { autoAnswer: false, autoPlay: false, autoSubmitPage: false, useAI: true, useBank: false } } : { cx_answer_cache: cached });
      }, set() {} } }
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'shared.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'modules', 'text_utils.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'modules', 'prompt.js'), 'utf8'), ctx);
  vm.runInContext(source, ctx);
  const mod = sandbox.module.exports;
  return { win, doc: win.document, mod, requests, submits: () => submits, action(msg) { let r; listener(msg, {}, x => r = x); return r; } };
}
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, e.stack); }
}
(async () => {
  await test('现代章节题型识别 textarea 填空，input/change 事件触发一次', async () => {
    const p = page(q('q', '1【填空题】HTTP默认端口是（）。', '<textarea></textarea>'), '{"answer":"80"}');
    let inputs = 0, changes = 0; p.doc.querySelector('textarea').addEventListener('input', () => inputs++); p.doc.querySelector('textarea').addEventListener('change', () => changes++);
    assert.equal(p.mod.findQuestionGroups().length, 1); await p.mod.answerQuiz(true);
    assert.equal(p.doc.querySelector('textarea').value, '80'); assert.equal(inputs, 1); assert.equal(changes, 1); assert.equal(p.submits(), 0);
  });
  await test('多空数组按空顺序逐个写入，答案内的逗号不拆分', async () => {
    const p = page(q('q', '【填空题】请填写两个字段（）（）。', '<input><textarea></textarea>'), '{"answer":["甲，乙","丙"]}');
    await p.mod.answerQuiz(true); assert.equal(p.doc.querySelector('input').value, '甲，乙'); assert.equal(p.doc.querySelector('textarea').value, '丙');
    assert.match(p.requests[0].messages[1].content, /共 2 空/);
  });
  await test('多空返回不足不会复制同一答案或自动提交，反馈用于重问', async () => {
    const p = page(q('q', '【填空题】填写两个答案（）（）。', '<input><input>'), (msg, n) => n === 1 ? '{"answer":"单个答案"}' : '{"answer":["甲","乙"]}');
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true });
    await p.mod.answerQuiz(true); assert.equal(p.doc.querySelector('input').value, ''); assert.equal(p.submits(), 0);
    await p.mod.answerQuiz(true); assert.deepEqual([...p.doc.querySelectorAll('input')].map(el => el.value), ['甲', '乙']); assert.equal(p.submits(), 1);
    assert.match(p.requests[1].messages[1].content, /需要 2 个非空答案/);
  });
  await test('旧的多空重复缓存不复用，重新取得完整数组', async () => {
    const stem = '【填空题】请依次填写两项答案。';
    const p = page(q('q', stem, '<input><input>'), '{"answer":["甲","乙"]}', { '填空题请依次填写两项答案': { answer: '旧答案', bad: [] } });
    await p.mod.answerQuiz(true); assert.equal(p.requests.length, 1); assert.equal(p.doc.querySelectorAll('input')[1].value, '乙');
  });
  await test('相邻填空题分别调用，不合并不同题目的输入', async () => {
    const p = page('<div class="subject">' + q('q1', '【填空题】HTTP端口是多少？', '<input>') + q('q2', '【填空题】HTTPS端口是多少？', '<input>') + '</div>', msg => msg.messages[1].content.includes('HTTPS') ? '{"answer":"443"}' : '{"answer":"80"}');
    assert.equal(p.mod.findQuestionGroups().length, 2); await p.mod.answerQuiz(true); assert.equal(p.doc.querySelector('#q1 input').value, '80'); assert.equal(p.doc.querySelector('#q2 input').value, '443');
  });
  await test('论述题 contenteditable 按最少100字生成并写入，工具栏不被当选项', async () => {
    const p = page(q('q', '7【论述题】核技术有哪些用途？', '<div role="toolbar"><label>段落</label><label>字体</label><input type="text" value="16"></div><div contenteditable="true"></div><span>最少 100 字</span>'), JSON.stringify({ answer: essay }));
    assert.equal(p.mod.collectOptions(p.doc.getElementById('q')).length, 0); await p.mod.answerQuiz(true);
    assert.equal(p.mod.writtenText(p.doc.querySelector('[contenteditable]')), essay); assert.match(p.requests[0].messages[1].content, /至少 100 字/); assert.ok(p.requests[0].maxTokens >= 1000);
    assert.match(p.mod.dumpQuestions(), /论述\/简答题输入区.*至少 100 字/);
  });
  await test('论述太短不填不提交，第二次带字数反馈补全', async () => {
    const p = page(q('q', '【论述题】请讨论核技术应用。', '<textarea></textarea><span>最少 100 字</span>'), (msg, n) => n === 1 ? '{"answer":"太短"}' : JSON.stringify({ answer: essay }));
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true }); await p.mod.answerQuiz(true); assert.equal(p.submits(), 0); assert.equal(p.doc.querySelector('textarea').value, '');
    await p.mod.answerQuiz(true); assert.equal(p.submits(), 1); assert.match(p.requests[1].messages[1].content, /当前答案只有 2 字/);
  });
  await test('同源iframe富文本写入并同步唯一隐藏textarea', async () => {
    const p = page(q('q', '【论述题】说明核技术的主要用途。', '<textarea name="answer" style="display:none"></textarea><iframe></iframe><span>最少 100 字</span>'), JSON.stringify({ answer: essay }));
    const body = p.doc.querySelector('iframe').contentDocument.body; let events = 0; body.addEventListener('input', () => events++);
    await p.mod.answerQuiz(true); assert.equal(body.textContent, essay); assert.equal(p.doc.querySelector('textarea').value, essay); assert.equal(events, 1);
    assert.match(p.mod.dumpQuestions(), /iframe 富文本/);
  });
  await test('designMode iframe 无contenteditable属性仍可写入', async () => {
    const p = page(q('q', '【简答题】解释材料检测的作用。', '<iframe></iframe>'), '{"answer":"通过检测识别内部缺陷。"}');
    const doc = p.doc.querySelector('iframe').contentDocument; doc.body.removeAttribute('contenteditable'); doc.designMode = 'on'; await p.mod.answerQuiz(true); assert.equal(doc.body.textContent, '通过检测识别内部缺陷。');
  });
  await test('编辑器未加载时不空耗AI，加载后继续', async () => {
    const p = page(q('q', '【论述题】说明未来发展方向。', '<iframe></iframe>'), JSON.stringify({ answer: essay }));
    const doc = p.doc.querySelector('iframe').contentDocument; doc.body.removeAttribute('contenteditable'); await p.mod.answerQuiz(true); assert.equal(p.requests.length, 0);
    doc.body.setAttribute('contenteditable', 'true'); await p.mod.answerQuiz(true); assert.equal(p.requests.length, 1); assert.equal(doc.body.textContent, essay);
  });
  await test('编辑器重置写入会阻止提交，报告实际写入失败', async () => {
    const p = page(q('q', '【填空题】请填写HTTP端口。', '<input>'), '{"answer":"80"}');
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true }); p.doc.querySelector('input').addEventListener('input', e => e.target.value = '');
    await p.mod.answerQuiz(true); assert.equal(p.submits(), 0); assert.equal(p.mod.__rootStateOf(p.doc.getElementById('q')).phase, 'cooldown');
  });
  await test('单个填空答案包含英文缩写时保留完整文本而非单字母', async () => {
    const p = page(q('q', '【填空题】HTTP协议的名称是什么？', '<textarea></textarea>'), 'HTTP protocol'); await p.mod.answerQuiz(true); assert.equal(p.doc.querySelector('textarea').value, 'HTTP protocol');
  });
  await test('模型的HTML作为文字写入，保留多段换行', async () => {
    const p = page(q('q', '【简答题】说明页面转义规则。', '<div contenteditable="true"></div>'), JSON.stringify({ answer: '<img src=x onerror=alert(1)>\n第二段' })); await p.mod.answerQuiz(true);
    const el = p.doc.querySelector('[contenteditable]'); assert.equal(el.querySelector('img'), null); assert.equal(p.mod.writtenText(el), '<img src=x onerror=alert(1)>\n第二段');
  });
  await test('关闭填空输入开关不识别或改写自由文本题', async () => {
    const p = page(q('q', '【论述题】请说明核技术的价值。', '<textarea></textarea>'), JSON.stringify({ answer: essay })); p.mod.__setSettings({ fillInputs: false, autoAnswer: false, autoPlay: false }); await p.mod.answerQuiz(true); assert.equal(p.requests.length, 0);
  });
  await test('输入框被用户清空后，整页提交前重新校验', async () => {
    const p = page(q('q', '【填空题】HTTP端口是多少？', '<input>'), '{"answer":"80"}'); await p.mod.answerQuiz(true); p.doc.querySelector('input').value = '';
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, autoSubmitPage: true }); assert.equal(p.mod.maybeSubmitPage(), false); assert.equal(p.submits(), 0);
  });
  await test('连续一键操作不会重复调用或覆盖已写论述', async () => {
    const p = page(q('q', '【论述题】请说明核技术的价值。', '<textarea></textarea>'), JSON.stringify({ answer: essay })); await p.mod.answerQuiz(true); await p.mod.answerQuiz(true); assert.equal(p.requests.length, 1); assert.equal(p.doc.querySelector('textarea').value, essay);
  });
  await test('两空均为iframe富文本时按顺序写入并同步各自隐藏值', async () => {
    const p = page(q('q', '【填空题】请填写两个名称（）（）。', '<div><textarea style="display:none"></textarea><iframe></iframe></div><div><textarea style="display:none"></textarea><iframe></iframe></div>'), '{"answer":["第一空","第二空"]}');
    await p.mod.answerQuiz(true); assert.deepEqual([...p.doc.querySelectorAll('iframe')].map(frame => frame.contentDocument.body.textContent), ['第一空', '第二空']);
    assert.deepEqual([...p.doc.querySelectorAll('textarea')].map(el => el.value), ['第一空', '第二空']);
  });
  await test('三次不满足字数后停止AI重试，保留未作答而不提交', async () => {
    const p = page(q('q', '【论述题】请说明核技术的价值。', '<textarea></textarea><span>最少 100 字</span>'), '{"answer":"短答案"}');
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true });
    for (let i = 0; i < 5; i++) await p.mod.answerQuiz(true);
    assert.equal(p.requests.length, 3); assert.equal(p.submits(), 0); assert.equal(p.doc.querySelector('textarea').value, '');
  });
  await test('论述旧缓存短于最低字数时重新请求', async () => {
    const stem = '【论述题】请说明核技术的价值。';
    const p = page(q('q', stem, '<textarea></textarea><span>最少 100 字</span>'), JSON.stringify({ answer: essay }), { '论述题请说明核技术的价值': { answer: '旧短答案', bad: [] } });
    await p.mod.answerQuiz(true); assert.equal(p.requests.length, 1); assert.equal(p.doc.querySelector('textarea').value, essay);
  });
  await test('模型响应前切换章节时不写旧答案到新页面', async () => {
    // 使用模型桩在调用时换章，模拟响应与切章同时发生。
    const switched = page(q('q', '【填空题】HTTP端口是多少？', '<input>'), () => {
      switched.win.history.pushState({}, '', '?workId=2'); return '{"answer":"80"}';
    });
    await switched.mod.answerQuiz(true); assert.equal(switched.doc.querySelector('input').value, ''); assert.equal(switched.mod.state.answered, 0);
  });
  await test('多空中的一个编辑器尚未加载时不按单空提前作答', async () => {
    const p = page(q('q', '【填空题】填写两个名称。', '<input><iframe></iframe>'), '{"answer":["甲","乙"]}');
    const body = p.doc.querySelector('iframe').contentDocument.body; body.removeAttribute('contenteditable');
    await p.mod.answerQuiz(true); assert.equal(p.requests.length, 0); assert.equal(p.doc.querySelector('input').value, '');
    body.setAttribute('contenteditable', 'true'); await p.mod.answerQuiz(true); assert.equal(p.doc.querySelector('input').value, '甲'); assert.equal(body.textContent, '乙');
  });
  await test('单空返回多项数组时不拼接为一个不明确的答案', async () => {
    const p = page(q('q', '【填空题】HTTP端口是多少？', '<input>'), '{"answer":["80","443"]}');
    await p.mod.answerQuiz(true); assert.equal(p.doc.querySelector('input').value, ''); assert.equal(p.submits(), 0);
  });
  await test('包含文件上传控件的PDF报告作业跳过自动填写并阻止自动提交', async () => {
    const p = page(q('q', '【论述题】请提交你的分析说明。', '<input type="file"><textarea></textarea>'), JSON.stringify({ answer: essay }));
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true });
    await p.mod.answerQuiz(true);
    assert.equal(p.requests.length, 0);
    assert.equal(p.doc.querySelector('textarea').value, '');
    assert.equal(p.mod.maybeSubmitPage(), false);
    assert.equal(p.submits(), 0);
    assert.equal(p.mod.needsWork(), false);
  });
  await test('题干要求上传PDF/实验报告时不自动写入也不自动提交', async () => {
    const p = page(q('q', '【简答题】请上传实验报告PDF文件作为附件提交。', '<div contenteditable="true"></div>'), JSON.stringify({ answer: essay }));
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true });
    await p.mod.answerQuiz(true);
    assert.equal(p.requests.length, 0);
    assert.equal(p.mod.writtenText(p.doc.querySelector('[contenteditable]')), '');
    assert.equal(p.mod.maybeSubmitPage(), false);
    assert.equal(p.submits(), 0);
  });
  await test('输入框已有人工草稿时不覆盖、不调AI、不自动提交', async () => {
    const p = page(q('q', '【论述题】谈谈你对课程内容的理解。', '<textarea>这是我自己写的草稿</textarea>'), JSON.stringify({ answer: essay }));
    p.mod.__setSettings({ autoAnswer: false, autoPlay: false, useAI: true, autoSubmitPage: true });
    await p.mod.answerQuiz(true);
    assert.equal(p.requests.length, 0);
    assert.equal(p.doc.querySelector('textarea').value, '这是我自己写的草稿');
    assert.equal(p.submits(), 0);
  });
  await test('用户正在输入框编辑时自动答题暂缓不抢焦点', async () => {
    const p = page(q('q', '【填空题】HTTP端口是多少？', '<input id="draft">'), '{"answer":"80"}');
    const el = p.doc.getElementById('draft');
    el.focus();
    Object.defineProperty(p.doc, 'activeElement', { configurable: true, get: () => el });
    assert.equal(p.mod.userIsEditing(), true);
    const res = await p.mod.answerQuiz(false);
    assert.equal(res.ok, false);
    assert.equal(res.userEditing, true);
    assert.equal(p.requests.length, 0);
  });
  await test('用户在同源 iframe 富文本内编辑时同样识别为编辑中不抢焦点', async () => {
    const p = page(q('q', '【论述题】谈谈课程理解。', '<iframe id="ed"></iframe>'), JSON.stringify({ answer: essay }));
    const frame = p.doc.getElementById('ed');
    const body = frame.contentDocument.body;
    Object.defineProperty(p.doc, 'activeElement', { configurable: true, get: () => frame });
    Object.defineProperty(frame.contentDocument, 'activeElement', { configurable: true, get: () => body });
    assert.equal(p.mod.userIsEditing(), true);
    const res = await p.mod.answerQuiz(false);
    assert.equal(res.ok, false);
    assert.equal(res.userEditing, true);
    assert.equal(p.requests.length, 0);
  });
  console.log(`\n结果：${pass} 通过，${fail} 失败`); process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
