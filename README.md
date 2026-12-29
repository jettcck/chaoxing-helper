# 学习通刷课助手（Chaoxing Auto Helper）

超星学习通（chaoxing.com）课程的浏览器辅助工具集，主体是一个 **Edge / Chrome Manifest V3 扩展**：
自动播放、一键倍速、接入大模型自动答题、自动提交、阅读图文/文档浏览后自动翻页，并可跨章节连续运行。

当前扩展 **v1.14.0**：高准确率与极稳刷课升级——单题选择题默认采用先推理后给答案的 JSON CoT 提示词并固定 `temperature: 0`；否定陷阱/公式/多选题自动绕过批量走单题精答；后台支持主备双模型自动故障转移与 `429 Retry-After` 退避，确保刷课答题不中断。更新后重新加载扩展并刷新课程页，弹窗的扩展版本与页面脚本版本应同时显示 **1.14.0**。

> ⚠️ 仅用于**个人学习效率**用途。请遵守所在学校/平台的规章制度与课程要求。

## 仓库结构

```
chaoxing-extension/            浏览器扩展（主体）
  manifest.json                MV3 清单
  content.js                   视频控制 + 题目解析 + 答题状态机 + 弹窗处理 + 自动翻页
  background.js                大模型调用代理 + 跨帧状态聚合
  popup.html / popup.css / popup.js   工具弹窗：倍速、一键操作、模型配置、诊断
  question_bank.json           本地题库（默认关闭，可作兜底）
  test_core.js                 纯函数、CoT 提示词与易错题判定测试（51 项）
  test_shared.js               默认设置、迁移、权限收敛、版本一致性与题库导出测试（28 项）
  test_dom.js                  jsdom 页面级测试（78 项）
  test_background.js           后台、双模型容灾、多模态降级与跨帧测试（57 项）
  test_video.js                音视频、空章节、阅读、资料浏览与子帧休眠回归测试（83 项）
  test_popup.js                页面脚本版本、可视化状态、人工保护提示、缓存导出与刷新入口测试（11 项）
  test_free_text.js            填空、论述、PDF报告防误交与焦点保护回归（27 项）
  test_document_browser.js     真实 Edge 文档与自由文本回归（6 项）
  README.md                    扩展详细说明（工作流、修复记录、FAQ）
study_helper.py                命令行题库工具：导入 / 检索 / 练习 / 错题记录
question_bank.example.json     题库格式示例
README.txt                     study_helper.py 使用说明
```

## 安全说明（重要）

- **本仓库不含任何 API Key**。所有密钥只保存在你本机浏览器的 `chrome.storage.local`，不会写入代码、不会上传。
- 已通过 `.gitignore` 排除：`*.pem`（扩展签名私钥）、`*.crx`（构建产物）、`.env`、`node_modules/`、`.workbuddy/`、`wrong_answers.json` 等。
- 如果你曾把 Key 写进过任何被提交的文件，请立刻到服务商控制台**吊销并重建**该 Key。

## 安装扩展

1. 打开 `edge://extensions`（或 Chrome 的 `chrome://extensions`），开启「开发人员模式」。
2. 点「加载解压缩的扩展」，选择 `chaoxing-extension/` 目录。
3. 打开扩展弹窗，在「答题模型」里选择服务商、填自己的 API Key，点「保存模型设置」→「测试连接」。
4. 进入学习通课程页，按需勾选自动功能即可。

支持的模型（任意 OpenAI 兼容 `/chat/completions` 接口）：
智谱 GLM-4-Flash（免费）、OpenRouter（`:free` 模型）、硅基流动、DeepSeek、本地 Ollama（可留空 Key）。

## 运行测试

```bash
npm test              # 运行 7 组 Node / JSDOM 测试
npm run test:browser  # 运行真实无头 Edge Playwright 回归测试
npm run test:all      # 一键运行全部 8 组测试
```

合计 343 项检查（51 + 28 + 57 + 80 + 83 + 11 + 27 + 6），包含本机真实 Edge 文档与编辑器测试。

## 命令行题库工具

见 `README.txt`。支持直接加载或合并浏览器扩展弹窗导出的题库 JSON。示例：

```bash
python study_helper.py search question_bank.example.json "HTTP 默认端口"
python study_helper.py quiz   question_bank.example.json --count 10
python study_helper.py quiz   question_bank.example.json --wrong-only
python study_helper.py merge  -o chaoxing-extension/question_bank.json chaoxing-extension/question_bank.json chaoxing_question_bank_20261227.json
```

## 许可

仅个人学习使用，风险自负。
