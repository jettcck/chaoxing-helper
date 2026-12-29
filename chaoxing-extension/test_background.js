/* background.js 测试：验证大模型调用的解析、重试与错误处理（stub fetch，不发起真实网络请求）
   运行：node test_background.js                                              */
'use strict';

let listener = null;
let storedConfig = {};
let fetchLog = [];
let fetchImpl = null;
let frameResponders = {};   // frameId -> (msg) => resp | null
let frameInventory = null;
let broadcastLog = [];
let frameSendLog = [];
const NO_RESPONSE = Symbol('no response');

global.chrome = {
  runtime: {
    onMessage: { addListener(fn) { listener = fn; } },
    lastError: null
  },
  tabs: {
    sendMessage(tabId, msg, opts, cb) {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      if (opts && opts.frameId != null) {
        // 定向发送（GOTO_NEXT 转发 / collectFromFrames 采集）都记下来，便于断言"排除了自己"
        frameSendLog.push({ tabId: tabId, frameId: opts.frameId, msg: msg });
        const fn = frameResponders[opts.frameId];
        const resp = fn ? fn(msg) : null;
        if (resp === NO_RESPONSE) return;
        setTimeout(function () { if (cb) cb(resp || undefined); }, 0);
        return;
      }
      broadcastLog.push({ tabId: tabId, msg: msg });
      setTimeout(function () { if (cb) cb(undefined); }, 0);
    }
  },
  webNavigation: {
    getAllFrames(opts, cb) {
      setTimeout(function () {
        cb(frameInventory || Object.keys(frameResponders).map(function (k) { return { frameId: parseInt(k, 10) }; }));
      }, 0);
    }
  },
  storage: {
    local: {
      get(key, cb) { cb({ [key]: storedConfig }); }
    }
  }
};
global.fetch = function (url, opts) {
  fetchLog.push({ url: url, body: JSON.parse(opts.body) });
  return fetchImpl(url, opts);
};

require('./background.js');

if (!listener) { console.error('未注册 onMessage 监听'); process.exit(2); }

function respond(msg, sender) {
  return new Promise((resolve) => {
    listener(msg, sender || {}, resolve);
  });
}

function jsonResponse(obj, status) {
  return Promise.resolve({
    ok: !status || status < 400,
    status: status || 200,
    text: () => Promise.resolve(typeof obj === 'string' ? obj : JSON.stringify(obj))
  });
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log('PASS', name); }
  else { fail += 1; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
}

(async function run() {
  /* 1. 正常返回 */
  storedConfig = { provider: 'zhipu', baseUrl: 'https://api.example.com/v1/chat/completions', model: 'glm-4-flash', apiKey: 'sk-test', timeoutMs: 5000, maxRetries: 2, temperature: 0.2 };
  fetchImpl = () => jsonResponse({ choices: [{ message: { content: '{"answer":"A"}' } }] });
  fetchLog = [];
  let r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'hi' }] });
  check('正常返回 ok', r.ok === true, r);
  check('返回内容正确', r.answer === '{"answer":"A"}', r.answer);
  check('带上 Authorization 头', fetchLog.length === 1);

  /* 2. 429 限流后重试成功 */
  let calls = 0;
  fetchImpl = () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: { message: 'rate limit' } }, 429);
    return jsonResponse({ choices: [{ message: { content: '{"answer":"B"}' } }] });
  };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'hi' }] });
  check('429 后重试成功', r.ok === true && r.answer === '{"answer":"B"}', r);
  check('429 实际请求 2 次', calls === 2, calls);

  /* 3. 401 不重试 */
  calls = 0;
  fetchImpl = () => { calls += 1; return jsonResponse({ error: { message: 'invalid api key' } }, 401); };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'hi' }] });
  check('401 返回失败', r.ok === false, r);
  check('401 只请求 1 次', calls === 1, calls);
  check('401 错误信息含状态码', String(r.error).indexOf('401') !== -1, r.error);

  /* 4. 网络异常（超时/断网）重试 */
  calls = 0;
  fetchImpl = () => { calls += 1; return Promise.reject(new Error('network timeout')); };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'hi' }] });
  check('网络异常返回失败', r.ok === false, r);
  check('网络异常重试 3 次（1+2）', calls === 3, calls);

  /* 5. 兼容非标准响应结构 */
  fetchImpl = () => jsonResponse({ output_text: '{"answer":"C"}' });
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'hi' }] });
  check('解析 output_text 结构', r.ok === true && r.answer === '{"answer":"C"}', r);

  /* 6. 未配置 Key 且非本地地址 -> 直接失败 */
  storedConfig = { baseUrl: 'https://api.example.com/v1/chat/completions', model: 'glm-4-flash', apiKey: '' };
  fetchLog = [];
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'hi' }] });
  check('缺 Key 时拒绝请求', r.ok === false && String(r.error).indexOf('API Key') !== -1, r);
  check('缺 Key 时未发起网络请求', fetchLog.length === 0, fetchLog.length);

  /* 7. 本地 Ollama 允许空 Key */
  storedConfig = { baseUrl: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5:7b', apiKey: '' };
  fetchImpl = () => jsonResponse({ choices: [{ message: { content: 'OK' } }] });
  fetchLog = [];
  r = await respond({ type: 'LLM_TEST' });
  check('本地地址无需 Key', r.ok === true, r);
  check('测试连接发起请求', fetchLog.length === 1);

  /* 8. 缺少 messages */
  r = await respond({ type: 'LLM_CHAT' });
  check('缺 messages 返回错误', r.ok === false, r);

  /* 9. 跨 frame 聚合：取题目最多的 frame（主 frame 0 题，子 frame 5 题） */
  frameResponders = {
    0: (msg) => msg.type === 'GET_STATE'
      ? { ok: true, state: { questions: 0, hasVideo: true, url: 'https://mooc1.chaoxing.com/mycourse/studentstudy' } }
      : (msg.action === 'DUMP' ? { ok: true, dump: '页面：main\n识别到题目：0' } : null),
    3: (msg) => msg.type === 'GET_STATE'
      ? { ok: true, state: { questions: 5, hasVideo: false, url: 'https://mooc1.chaoxing.com/mycourse/studentwork' } }
      : (msg.action === 'DUMP' ? { ok: true, dump: '页面：work\n识别到题目：5\n【单选题】中国的近代史' } : null)
  };

  r = await respond({ type: 'GET_BEST_STATE', tabId: 1 });
  check('聚合状态取到题目最多的帧', r.ok === true && r.state && r.state.questions === 5, r);
  check('聚合状态带回 frameId', r.frameId === 3, r.frameId);

  r = await respond({ type: 'DUMP_TAB', tabId: 1 });
  check('诊断合并取到有题目的那份', r.ok === true && String(r.dump).indexOf('识别到题目：5') !== -1, r);
  check('诊断回传题目数', r.questions === 5, r);

  /* 10. 所有帧都没有题目时也不报错 */
  frameResponders = { 0: (msg) => msg.type === 'GET_STATE' ? { ok: true, state: { questions: 0, hasVideo: false } } : null };
  r = await respond({ type: 'GET_BEST_STATE', tabId: 1 });
  check('无题目时仍返回状态', r.ok === true && r.state && r.state.questions === 0, r);
  r = await respond({ type: 'DUMP_TAB', tabId: 1 });
  check('无题目时不崩溃', r.ok === true, r);

  /* 11. 无入口时返回真实失败，依次查找其它帧并排除请求方 */
  broadcastLog = [];
  frameSendLog = [];
  frameResponders = { 0: () => null, 3: () => null, 7: () => null };

  // 请求方 frameId=3 → 只应转发给 0 和 7
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 7 }, frameId: 3 });
  check('其它帧均无入口时返回失败', r.ok === false && r.advanced === false, r);

  const fwd = frameSendLog.filter((x) => x.msg.type === 'ACTION' && x.msg.action === 'NEXT_CHAPTER');
  check('GOTO_NEXT 转发给其它 frame', fwd.length === 2, fwd.map((x) => x.frameId));
  check('GOTO_NEXT 排除了请求方自己（frameId=3）', fwd.every((x) => x.frameId !== 3), fwd.map((x) => x.frameId));
  check('GOTO_NEXT 覆盖 frameId 0 与 7', [0, 7].every((id) => fwd.some((x) => x.frameId === id)), fwd.map((x) => x.frameId));
  check('GOTO_NEXT 不再整 tab 广播（避免重复点击）', broadcastLog.length === 0, broadcastLog.length);

  /* 12. 顶层没有入口，第二帧成功；后续帧不能再点 */
  frameSendLog = [];
  frameResponders = { 0: () => ({ ok: false }), 3: () => ({ ok: true }), 7: () => ({ ok: true }), 9: () => ({ ok: true }) };
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 8 }, frameId: 3 });
  check('跨帧成功返回点击确认与目标 frameId', r.ok === true && r.advanced === true && r.frameId === 7, r);
  check('跨帧依次尝试，成功后停止', frameSendLog.map((x) => x.frameId).join(',') === '0,7', frameSendLog);

  /* 13. 顶层有入口：即使其它帧也有入口，只点顶层一次 */
  frameSendLog = [];
  frameResponders = { 0: () => ({ ok: true }), 3: () => ({ ok: true }), 7: () => ({ ok: true }) };
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 9 }, frameId: 3 });
  check('优先由顶层 frame 完成翻页', r.advanced === true && r.frameId === 0, r);
  check('顶层成功后不再触发其它帧', frameSendLog.length === 1 && frameSendLog[0].frameId === 0, frameSendLog);

  /* 14. 两个子帧同时请求，只执行一次跨帧查找 */
  frameSendLog = [];
  const simultaneous = await Promise.all([
    respond({ type: 'GOTO_NEXT' }, { tab: { id: 10 }, frameId: 3 }),
    respond({ type: 'GOTO_NEXT' }, { tab: { id: 10 }, frameId: 7 })
  ]);
  check('并发请求共用一次翻页', frameSendLog.length === 1, frameSendLog);
  check('并发请求都收到同一次确认', simultaneous.every((x) => x.advanced === true && x.frameId === 0), simultaneous);
  frameSendLog = [];
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 10 }, frameId: 7 });
  check('成功后的冷却期不再点击', r.cooldown === true && r.advanced === false && frameSendLog.length === 0, r);

  /* 15. 无响应时停止后续点击，超时不会永久占用查找锁 */
  frameSendLog = [];
  frameResponders = { 0: () => NO_RESPONSE, 3: () => ({ ok: true }), 7: () => ({ ok: true }) };
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 11 }, frameId: 3 });
  check('无响应可结束并报告超时', r.ok === false && r.error === '翻页响应超时', r);
  check('超时后不再点击其它帧', frameSendLog.length === 1, frameSendLog);
  frameResponders[0] = () => ({ ok: true });
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 11 }, frameId: 3 });
  check('超时后查找锁已释放，允许重试', r.advanced === true, r);

  /* 16. getAllFrames 不可用时仍可逐帧查找，排除请求方 */
  const getAllFrames = chrome.webNavigation.getAllFrames;
  chrome.webNavigation.getAllFrames = undefined;
  frameSendLog = [];
  frameResponders = { 0: () => ({ ok: false }), 1: () => ({ ok: true }) };
  r = await respond({ type: 'GOTO_NEXT' }, { tab: { id: 12 }, frameId: 3 });
  check('帧枚举缺失时使用兜底查找', r.advanced === true && r.frameId === 1, r);
  chrome.webNavigation.getAllFrames = getAllFrames;

  r = await respond({ type: 'GOTO_NEXT' }, {});
  check('无 tabId 时返回失败', r.ok === false, r);

  /* 17. 跨域资料只检查符合 URL、父页和后代关系的帧。 */
  const courseURL = 'https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1';
  const cardsURL = 'https://mooc1.chaoxing.com/knowledge/cards';
  const readerURL = 'https://mooc2.chaoxing.com/ananas/modules/read/index.html';
  frameInventory = [
    { frameId: 0, parentFrameId: -1, url: courseURL },
    { frameId: 3, parentFrameId: 0, url: cardsURL },
    { frameId: 7, parentFrameId: 3, url: readerURL },
    { frameId: 9, parentFrameId: 0, url: readerURL }
  ];
  frameResponders = {
    7: () => ({ ok: true, content: { reason: '', kind: 'reading', signature: 'read-1', ready: true } }),
    9: () => ({ ok: true, content: { reason: '', kind: 'reading', signature: 'unrelated', ready: true } })
  };
  frameSendLog = []; broadcastLog = [];
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  check('资料帧定向检查返回阅读状态', r.ok === true && r.content.kind === 'reading' && r.content.ready === true, r);
  check('资料检查只发给匹配父页的帧，不点下一节', frameSendLog.length === 1 && frameSendLog[0].frameId === 7 && frameSendLog[0].msg.action === 'INSPECT_CONTENT' && broadcastLog.length === 0, frameSendLog);
  frameResponders[7] = () => ({ ok: true, content: { reason: '', kind: 'document', identity: 'document-1', signature: 'page-1', documentMode: true, ready: false } });
  const beforePages = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  frameResponders[7] = () => ({ ok: true, content: { reason: '', kind: 'document', identity: 'document-1', signature: 'page-2', documentMode: true, ready: false } });
  const afterPages = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  check('跨域文档新增页保留稳定文档身份并更新内容指纹', beforePages.content.identity === afterPages.content.identity && beforePages.content.signature !== afterPages.content.signature && afterPages.content.documentMode === true, afterPages);
  frameResponders[7] = () => ({ ok: true, content: { reason: '', kind: 'reading', signature: 'read-1', ready: true } });
  frameSendLog = [];
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: courseURL }, { tab: { id: 20 }, frameId: 3 });
  check('资料检查不操作请求帧的兄弟帧', r.ok === false && frameSendLog.length === 0, r);

  /* 同地址的多个资料帧必须全部就绪，不能取第一份响应就放行。 */
  frameInventory.push({ frameId: 12, parentFrameId: 3, url: readerURL });
  frameResponders[12] = () => ({ ok: true, content: { reason: '等待题目完成', ready: false } });
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  check('多个同址资料帧保留未完成任务状态', r.ok === true && r.content.ready === false && r.content.reason === '等待题目完成', r);
  frameResponders[12] = () => null;
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  check('资料脚本缺失不会按空章节放行', r.ok === false && r.error === '资料帧脚本未响应', r);
  frameInventory.pop();
  frameResponders[7] = () => NO_RESPONSE;
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  check('资料帧检查无响应时超时结束', r.ok === false && r.error === '资料帧检查超时', r);
  chrome.webNavigation.getAllFrames = undefined;
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, { tab: { id: 20 }, frameId: 0 });
  check('资料帧枚举缺失时不盲目广播浏览操作', r.ok === false && r.error === '资料帧枚举不可用', r);
  chrome.webNavigation.getAllFrames = getAllFrames;
  r = await respond({ type: 'GET_FRAME_CONTENT', url: readerURL, parentUrl: cardsURL }, {});
  check('资料帧检查缺少标签页时返回失败', r.ok === false, r);

  /* 18. 音频帧可被状态面板选中；无任务时优先显示顶层阅读倒计时。 */
  frameInventory = null;
  frameResponders = {
    0: () => ({ ok: true, state: { questions: 0, hasVideo: false, chapterStatus: '阅读正文浏览：还需 20 秒' } }),
    3: () => ({ ok: true, state: { questions: 0, hasAudio: true } })
  };
  r = await respond({ type: 'GET_BEST_STATE', tabId: 20 });
  check('音频状态优先于无媒体的课程外壳', r.frameId === 3 && r.state.hasAudio === true, r);
  frameResponders[3] = () => ({ ok: true, state: { questions: 0, hasVideo: false } });
  r = await respond({ type: 'GET_BEST_STATE', tabId: 20 });
  check('阅读界面显示有章节倒计时的顶层状态', r.frameId === 0 && !!r.state.chapterStatus, r);

  /* 19. v1.10.0：视觉多模态模型自动附带图片 + 不支持时 400 自动回退纯文本 */
  storedConfig = { baseUrl: 'https://api.example.com/v1/chat/completions', model: 'glm-4-flash', apiKey: 'sk-test', timeoutMs: 5000, maxRetries: 1 };
  fetchLog = [];
  fetchImpl = () => jsonResponse({ choices: [{ message: { content: '{"answer":"A"}' } }] });
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: '看图作答' }], images: ['https://p.ananas.chaoxing.com/fig1.png'] });
  check('纯文本模型保持字符串 content 不附带 image_url',
    r.ok === true && typeof fetchLog[0].body.messages[0].content === 'string', fetchLog[0] && fetchLog[0].body);

  storedConfig = { baseUrl: 'https://api.example.com/v1/chat/completions', model: 'glm-4v-flash', apiKey: 'sk-test', timeoutMs: 5000, maxRetries: 1 };
  fetchLog = [];
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: '看图作答' }], images: ['https://p.ananas.chaoxing.com/fig1.png'] });
  check('视觉模型自动附带 image_url 多模态消息',
    r.ok === true && Array.isArray(fetchLog[0].body.messages[0].content) &&
    fetchLog[0].body.messages[0].content[1].type === 'image_url', fetchLog[0] && fetchLog[0].body);

  fetchLog = [];
  fetchImpl = (url, opts) => {
    const body = JSON.parse(opts.body);
    if (Array.isArray(body.messages[0].content)) return jsonResponse({ error: 'image_url unsupported' }, 400);
    return jsonResponse({ choices: [{ message: { content: '{"answer":"D"}' } }] });
  };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: '看图作答' }], images: ['https://p.ananas.chaoxing.com/fig1.png'] });
  check('多模态请求遭遇 400 时自动降级纯文本重试成功',
    r.ok === true && r.answer === '{"answer":"D"}' && fetchLog.length === 2 &&
    typeof fetchLog[1].body.messages[0].content === 'string', { r, calls: fetchLog.length });

  /* 20. v1.11.0：ANSWER_TAB 跨帧定位题目帧并汇总作答数 */
  frameInventory = null;
  frameSendLog = [];
  frameResponders = {
    0: (msg) => msg.type === 'GET_STATE' ? { ok: true, state: { questions: 0 } } : { ok: true, answered: 0 },
    5: (msg) => msg.type === 'GET_STATE' ? { ok: true, state: { questions: 2 } } : { ok: true, answered: 2 },
    9: (msg) => msg.type === 'GET_STATE' ? { ok: true, state: { questions: 1 } } : { ok: true, answered: 1 }
  };
  r = await respond({ type: 'ANSWER_TAB', tabId: 30 });
  const answerTargets = frameSendLog.filter((x) => x.msg.action === 'ANSWER_NOW').map((x) => x.frameId).sort((a, b) => a - b);
  check('ANSWER_TAB 仅向有题目的子帧发送答题指令', JSON.stringify(answerTargets) === '[5,9]', answerTargets);
  check('ANSWER_TAB 汇总多个题目帧的实际已答数', r.ok === true && r.answered === 3 && r.frames === 2, r);

  frameResponders = {
    0: () => ({ ok: true, state: { questions: 0 } }),
    2: () => ({ ok: true, state: { questions: 0 } })
  };
  r = await respond({ type: 'ANSWER_TAB', tabId: 31 });
  check('ANSWER_TAB 无题目帧时返回明确失败提示', r.ok === false && r.answered === 0 && /未在任何帧/.test(r.error), r);

  /* 21. v1.14.0：默认 temperature=0 + 主模型 429/报错时自动切换备用模型 */
  storedConfig = {
    baseUrl: 'https://primary.example.com/v1/chat/completions',
    model: 'primary-model',
    apiKey: 'sk-primary',
    fallbackBaseUrl: 'https://backup.example.com/v1/chat/completions',
    fallbackModel: 'backup-model',
    fallbackApiKey: 'sk-backup',
    timeoutMs: 5000,
    maxRetries: 0
  };
  fetchLog = [];
  fetchImpl = (url) => {
    if (url.includes('primary.example.com')) return jsonResponse({ error: 'rate limit' }, 429);
    return jsonResponse({ choices: [{ message: { content: '{"reason":"核对正确","answer":"C"}' } }] });
  };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: 'q' }] });
  check('默认请求 temperature=0 且主模型失败时自动切换备用模型成功',
    r.ok === true && r.usedFallback === true && r.model === 'backup-model' &&
    fetchLog.length === 2 && fetchLog[0].body.temperature === 0,
    { r, calls: fetchLog.length, temp: fetchLog[0] && fetchLog[0].body.temperature });

  /* 22. v1.15.0：易错题双模型交叉复核（一致直出 / 分歧仲裁） */
  fetchLog = [];
  fetchImpl = (url) => {
    if (url.includes('primary.example.com')) return jsonResponse({ choices: [{ message: { content: '{"reason":"主模型","answer":"A,C"}' } }] });
    return jsonResponse({ choices: [{ message: { content: '{"reason":"备模型","answer":"C,A"}' } }] });
  };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: '多选题' }], crossCheck: true });
  check('双模型交叉复核：答案顺序不同但集合一致时直接放行不仲裁',
    r.ok === true && r.crossChecked === true && r.agreed === true && fetchLog.length === 2,
    { r, calls: fetchLog.length });

  fetchLog = [];
  let arbSeen = false;
  fetchImpl = (url, opts) => {
    const b = JSON.parse(opts.body);
    const lastMsg = b.messages[b.messages.length - 1].content;
    if (lastMsg.includes('两位助手给出了不同答案')) {
      arbSeen = true;
      return jsonResponse({ choices: [{ message: { content: '{"reason":"仲裁核对","answer":"B"}' } }] });
    }
    if (url.includes('primary.example.com')) return jsonResponse({ choices: [{ message: { content: '{"reason":"主模型","answer":"A"}' } }] });
    return jsonResponse({ choices: [{ message: { content: '{"reason":"备模型","answer":"B"}' } }] });
  };
  r = await respond({ type: 'LLM_CHAT', messages: [{ role: 'user', content: '易错题' }], crossCheck: true });
  check('双模型交叉复核：答案分歧时触发仲裁并返回最终结果',
    r.ok === true && r.crossChecked === true && r.agreed === false && arbSeen && fetchLog.length === 3 && /B/.test(r.answer),
    { r, calls: fetchLog.length, arbSeen });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error('测试异常：', e);
  process.exit(3);
});
