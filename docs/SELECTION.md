# 开源选型查重记录

日期：2026-12-24；目标机器 DSH `0.3.0-rc.3`（Node 24 系列）。

## 需求

为 DeepSeek Harness 提供「资料库」：主面板参照三张移动端截图的 `推荐 / 收藏 / 全部`、空态、底部「资料空间内搜索」胶囊与添加入口；建立本地文件库，并导入本机已有记忆文档；能够从面板和 Agent 侧按原文检索；不把个人资料上传到第三方。

## 检索渠道与关键词

- 本机 DSH Market 目录：`~/.dsh/dsh-market/catalog-served/v1/*.json`（17,077 条社区插件），按 `file library`、`library panel`、`knowledge base`、`资料库`、`文件库`、`知识库`、`长期记忆`、`memory palace` 等词过滤。
- Web 搜索：`DeepSeek Harness 资料库 插件 文件库 记忆 GitHub`、`dsh 插件 资料库 文件库 知识库 开源`、`DeepSeek Harness dsh plugin library knowledge base memory github`、`dsh-engram github`、`dsh-an-persona github 长期记忆 插件`；来源包括 GitHub、awesome 列表、npm 包页和项目 README。
- GitHub API 与 npm 元数据：对候选仓库读取 `license`、`pushed_at`、`stargazers_count`、`forks_count`，并对 npm `latest` 读取 `version`、`license`、`engines`、`peerDependencies`、`dsh` 声明。

## 候选对照

| 候选 | 版本 / 维护信号 | License | 声明的 DSH / Node 兼容性 | 已覆盖能力 | 与本次需求的差距 |
|---|---|---|---|---|---|
| [PerryLink/dsh-library](https://github.com/PerryLink/dsh-library) | npm `0.4.12`；GitHub 35 stars；最近 push 2026-12-22 | Apache-2.0 | `engines.dsh: >=0.3.0-rc.4 <0.4.0-0`；Node `>=24.9.0 <25` | 完整文档知识库：Markdown/TXT/PDF/DOCX 导入、切片、本地嵌入、BM25+RRF、MMR、引用核验、清理探针、6 个工具 | 声明的最低版本是 `rc.4`，本机是 `rc.3`，按声明不兼容；没有截图里的资料库管理主面板（只有工具与 `/library` 命令输出） |
| [Soren-ABT/dsh-knowledge](https://github.com/Soren-ABT/dsh-knowledge) | npm `0.6.0`；GitHub 132 stars / 19 forks；最近 push 2026-12-15 | AGPL-3.0 | peer 依赖以 `^0.2.2-rc.5` 等为基线，README 验证环境为 DSH `0.2.2-rc.5`；Node `^22.19.0 || >=24.0.0` | 管理面板、15 个工具、PDF/Office/EPUB 等格式、目录同步、FTS/向量混合搜索、OCR/重排、本地或远程模型 | 没有声明兼容 `0.3.0-rc.3`；AGPL 会约束二次分发；界面是知识库文档管理台，不是截图的三页签资料库；依赖和运行负担更重 |
| [omdsh-dev/dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon) | npm `1.0.3`；本机目录 1,308 stars | MIT | `engines.dsh` 覆盖 0.3 系列 | 跨 Agent 长期记忆、项目档案、语义召回、知识图谱、Sidebar UI | 核心是记忆系统，不是带文件收藏/三页签的资料库 UI；仍需要定制界面和记忆导入 |
| [kenz1117/dsh-engram](https://github.com/kenz1117/dsh-engram) | npm `0.13.21`；88 stars | 以仓库为准 | 需逐版本核对 | 纯本地 SQLite 长期记忆、FTS+本地向量、记忆审计/巩固/遗忘、九视图记忆宫殿 | 偏长期记忆与记忆宫殿，不是文件资料库管理器 |
| [dayuyouhai/dsh-an-persona](https://github.com/dayuyouhai/dsh-an-persona) | npm `0.1.13` | 以仓库为准 | 需逐版本核对 | 本地永久记忆、人格演化、生活线/记忆面板、QQ/微信通道 | 偏人格陪伴与自动记忆，不是按截图设计的资料库 |

## 裁决

没有发现同时满足以下三项的现成完整项目：

1. 声明并实际验证兼容本机 DSH `0.3.0-rc.3`；
2. 提供截图中的 `推荐 / 收藏 / 全部`、空态、底部搜索胶囊、文件添加/阅读/收藏/问答界面；
3. 能把当前机器上的 `USER.md`、`STATE.md`、技能记忆与记忆宫殿文档直接导入为一个可搜索的本地文件库。

因此保留自研 `dsh-library-local`（MIT，零运行时依赖，只使用 Node 内置模块），没有复制上述项目的代码，也没有把它们的依赖引入本插件。后续如需 PDF/Word/OCR/向量检索，可优先评估升级到 DSH `>=0.3.0-rc.4` 后采用 `PerryLink/dsh-library` 或 `Soren-ABT/dsh-knowledge`，再与本项目互补。

## 证据边界 / 未核实

- 候选的兼容性判断来自其 README、GitHub API 与 npm 元数据声明，没有在本机 DSH `0.3.0-rc.3` 上实际安装运行这些候选。
- 没有对候选做性能、检索质量或安全性的独立基准；只核对了版本、license、维护信号、功能范围和界面差距。
- 本记录是在完成首版本地插件实现之后、按新加强的“开工前先查开源完整工程”规则补做的全面核实；后续同类任务应在编码前先完成并留档。

## 2026-12-24 补充：隐私模式、AI 问答/摘要与端到端加密同步

用户提出“本地私密还是联网同步做成可选项”后，按新增功能再次查重。检索渠道：本机 DSH Market 快照 `catalog-served/v1/92740845580e564c.json`（17,144 条，关键词 `library / 资料库 / knowledge / memory / sync / 同步 / WebDAV / encrypt / 加密 / Ollama / local-ai / privacy`）；npm registry 逐包读取 `latest` 的 `version / license / engines / peerDependencies`；Web 检索 DSH 同步/本地 AI 插件、OpenAI Library 官方文档、Cryptomator 密码学说明。

| 候选 | 版本与维护信号 | License | 声明的兼容性 | 与本次需求的差距 |
|---|---|---|---|---|
| [dsh-local-ai](https://github.com/PerryLink/dsh-local-ai) | npm `0.2.45`（Market 同版本） | Apache-2.0 | `engines.dsh: >=0.3.0-rc.4 <0.4.0-0`、Node `>=24.9.0 <25`，另有多项 DSH peer | 将 Ollama 注册为宿主模型路由，不是资料库内逐次授权的 AI 摘要/问答；最低 DSH 版本高于本机 `rc.3`，未安装 |
| [dsh-session-sync](https://github.com/PerryLink/dsh-session-sync) | npm `0.4.0`（Market `0.3.23`） | Apache-2.0 | 声明 `engines.dsh >=0.3.0-rc.4 <0.5.0-0` | 同步会话与设置，默认明文 git、可选 age；不解析资料库 `library.json + blobs`，且本机版本不满足最低声明 |
| `dsh-config-sync`（QcWyGm） | npm/Market `0.4.105` | MIT | Node `>=22`，peer `@deepseek-ai/cordis ^4.0.0` | 面向 profile 配置、技能、会话备份，不是资料库正文的端到端加密快照 |
| `dsh-sync`（shangshuo） | npm `0.1.3` | MIT | Node `>=22`；peer 多为 `@deepseek-ai/* 0.1.0-rc.6`、React 18 | 加密备份 DSH profile/插件/设置，提供 AES-256-CTR+HMAC+scrypt 与多目标设计可借鉴；peer 版本与当前 rc.3/React 19 不匹配，未安装 |
| `dsh-sync`（anime-fan-5903） | npm/Market `0.3.4` | GPL-3.0-only | `engines.dsh >=0.2.2-rc.1 <0.3.0` | OneDrive 同步指令/技能，不匹配当前引擎且非资料库正文同步 |
| `dsh-tide-memory` | Market 记录存在，npm `latest` 返回 404 | 未核实 | 未核实 | 衰减式长期记忆，不是文件资料库；名称近似但能力不同 |
| `dsh-memory-rag` | npm `1.1.3` | Apache-2.0 | `engines.dsh >=0.2.0-rc.2` | 向量长期记忆；Market 描述明确提示其 HTTP 路由没有 DSH 访问检查，不采用 |
| `dsh-privacy-gateway` | npm `0.8.5` | MIT | peer `@deepseek-ai/cordis >=4.1.0`、Node `>=24.22.3` | 拦截发往模型的请求并脱敏，属于互补的出网防护，不提供资料库存储同步或逐次 AI 开关 |

**裁决**：没有发现同时满足“DSH `0.3.0-rc.3` 可直接加载、本插件私有存储格式、默认零模型调用、每次显式授权的 AI 请求、资料正文端到端加密快照同步”的现成完整项目。因此继续在 `dsh-library-local` 内实现三个小模块：

1. `lib/settings.js`：只存非敏感偏好（AI 开关、所选模型路由、同步目录）；口令不保存。
2. `lib/ai.js`：通过 DSH 原生 `ctx.llm.listProviders/listModels/stream` 调用已配置路由，仅发送问题与检索片段或当前资料前 12000 字；任何模型失败回退本地摘录。
3. `lib/sync.js`：Node 内置 `crypto.scrypt`（`N=32768,r=8,p=1,maxmem=128 MiB`）派生 256-bit 密钥 + AES-256-GCM，加密 gzip 压缩后的资料清单/正文快照，写往用户自己选择的同步文件夹；插件自身不发起同步网络请求，无新增运行时依赖。

**未核实项**：以上候选未在本机 rc.3 逐包安装运行；兼容性结论仅依据其 npm/Market 元数据与 README。真正多设备增量合并、删除传播与 WebDAV/S3 直连不在本次版本范围。
