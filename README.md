# 资料库 · `dsh-library-local`

简体中文 | [English](README.en.md)

一个面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的本地优先资料库插件：提供移动端风格的「资料库」面板、本地文本文件库、中文全文检索、抽取式摘要、原文问答，以及给 Agent 使用的检索/读取/保存工具。

默认纯本地、零运行时依赖；可选开启经 DSH 已配置路由的 AI 问答/摘要，以及把资料用口令加密备份到用户自己的同步文件夹。

> **状态**：早期版本（0.2.x），已在 DSH `0.3.0-rc.3`、Node `24.22.3`、Windows 上验证。不是 DeepSeek 官方插件；个人资料的轻量保护，未经第三方密码学审计。详见 [安全边界](#安全边界与已知限制)。

| 推荐页 | AI 回答（显式开启后） | 桌面端 |
|---|---|---|
| ![推荐页](docs/assets/preview-mobile-recommended.png) | ![AI 回答](docs/assets/privacy-mobile-ai-answer.png) | ![桌面端](docs/assets/preview-desktop.png) |

截图来自自包含浏览器测试中的合成数据，不包含真实用户资料。

## 功能

- **三个视图**：推荐、收藏、全部；移动端优先，桌面宽度自动变为卡片网格。
- **本地资料库**：添加/拖放文本、Markdown、JSON、CSV、日志与常见代码文件，或粘贴文本；支持查看、复制正文、收藏、删除。
- **中文本地检索**：基于 NFKC、口语词去噪、中文二元组/关键词字段加权的确定性排序，不调用 embedding 或外部服务。
- **抽取式摘要与原文问答**：从原文选句、返回带出处的原文片段；默认不生成答案，无命中明确说明。
- **AI 辅助（默认关闭）**：
  - 通过 DSH 原生 `ctx.llm` 已配置的模型路由调用，不读取或保存模型凭证。
  - AI 问答只发送问题与最多 5 段本地命中片段；AI 摘要只发送当前资料标题与前 12000 字。
  - 回答显示引用编号对应原文；AI 摘要独立保存，不替换原文。模型不可用、超时、截断、异常时回退本地摘录。
- **口令加密备份（默认关闭）**：
  - 把资料库与正文打包加密后写入用户指定的同步文件夹，由外部客户端（OneDrive、Google Drive、坚果云、Syncthing 等）负责传输。
  - 标准 scrypt + AES-256-GCM；口令不落盘；插件自身不发同步网络请求。
  - 手动备份/恢复；恢复前自动加密保存本机回滚副本。不做实时多端合并、密钥轮换或恢复码托管。
- **Agent 工具**：`library_search`、`library_read`、`library_add`、`library_ask`；系统提示只加入简短使用说明，不内联个人资料。
- **固定记忆源快照（可选）**：启动或手动「刷新记忆」时导入存在的固定源，如 `USER.md`、`STATE.md`、技能记忆与记忆宫殿文档；可重复执行，保留收藏和 AI 摘要。

## 环境要求

- DSH：`>=0.3.0-rc.3 <0.4.0-0`（已在 `0.3.0-rc.3` 验证）
- Node.js：`>=24.22.3`
- 浏览器 E2E 需要本机 Chrome/Chromium；可用 `CHROME_PATH` 指定路径
- 当前实测平台：Windows；其他平台尚未在 CI/真机验证

## 从 GitHub 安装

> 仓库地址：<https://github.com/Ashcroft96283/dsh-library-local>

```powershell
git clone https://github.com/Ashcroft96283/dsh-library-local.git
cd dsh-library-local
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
```

安装到某个 DSH profile（以下以默认 profile 为例；如使用独立目录，可通过 `DSH_HOME` 指定）：

1. 把克隆后的仓库放到一个对该 profile 稳定的本地路径，例如 `<DSH_HOME>\profiles\<profile>\vendor\dsh-library-local`（目录名可自定，下例使用 `vendor/dsh-library-local`；`.pinned` 只是开发机上的私有习惯，不是 DSH 官方机制）。
2. 编辑 `<DSH_HOME>\profiles\<profile>\package.json`：

```json
{
  "dependencies": {
    "dsh-library-local": "file:vendor/dsh-library-local"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...现有 bundles 保持...",
        "dsh-library-local"
      ]
    }
  }
}
```

3. 在 profile 目录安装本地包后重启/重载 DSH：

```powershell
# 示例：使用 DSH 自带 Node/pnpm，避免依赖系统 PATH
$node = '<DSH 安装目录>\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
$pnpm = '<DSH 安装目录>\resources\runtime\x64\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
& $node $pnpm --dir "$env:DSH_HOME\profiles\<profile>" install --offline --ignore-scripts
```

插件包零运行时依赖；`esbuild / react / react-dom` 仅是开发/测试依赖，不会装进 DSH profile。重启后在侧栏打开「资料库」。卸载时从 profile 的 `dependencies` 与 `bundles` 移除 `dsh-library-local`，资料目录默认不会被删除。

## 数据与配置

| 路径 | 内容 |
|---|---|
| `%DSH_HOME%\library\` | `library.json` 元数据事实源、`blobs\<sha256>` 正文、`locks\library.lock` 写锁 |
| `%DSH_HOME%\library-state\settings.json` | 非敏感设置：AI 开关、provider/model、同步目录、保留数量；不含口令或凭证 |
| `%DSH_HOME%\library-state\rollbacks\` | 恢复加密备份前自动保存的本机加密回滚副本 |

环境变量覆盖：

- `DSH_LIBRARY_HOME`：资料库数据目录
- `DSH_LIBRARY_STATE_HOME`：设置与回滚目录
- `DSH_LIBRARY_SKILLS_ROOT`：技能记忆根目录；默认 `%DSH_HOME%\library-sources\skills`，按需读取 `README.md`、`Windows\桌面图标与开机自启.md`、`网络\GitHub可达性绕行.md`
- `DSH_LIBRARY_PALACE_DOC`：记忆宫殿文档；默认 `%DSH_HOME%\library-sources\memory-palace.md`
- `USER.md` / `STATE.md` 默认来自 `%DSH_HOME%`；也可通过插件配置 `userFile`、`stateFile`、`skillsRoot`、`palaceDoc` 覆盖

固定记忆源不存在时会跳过，不会报错；首次启动若资料库为空会导入所有可用源，之后只刷新仍然存在的已导入源。已手动删除的可选记忆不会被重新导入；但「工作状态摘要」是带 `always:true` 的自动摘要条目，只要 `STATE.md` 仍存在，下次启动会自动补回。STATE.md 自动拆分为「当前摘要」和「历史变更记录」。

## 隐私模式

在资料库「⋮」→「隐私与同步」中控制，默认均为关闭：

1. **本地私密（默认）**：只读写本机资料目录，不调用模型、不发同步网络请求。
2. **AI 辅助**：只有点击「AI 问答」或「AI 摘要」时才向所选 DSH 模型路由发送最小内容；失败回退本地。模型路由是否实际位于本机取决于 DSH 配置。
3. **口令加密备份**：只写密文到用户指定的同步文件夹；外部同步客户端才能看到密文文件与时间戳。口令至少 8 个字符、不保存；忘记口令无法恢复。

更完整的格式、发送范围与测试见 [docs/PRIVACY_SYNC.md](docs/PRIVACY_SYNC.md)。

## 安全边界与已知限制

- **不是银行级加密产品**：使用标准算法但未经过第三方密码学审计；定位是个人资料的轻量保护。本地资料与设置仍为明文落盘，建议开启系统账户保护与 BitLocker/磁盘加密。
- **同步是手动快照，不是实时多端合并**：拉取会替换本机资料（先保存加密回滚副本）；多设备同时编辑不会自动合并。
- **不抗完整云端回滚**：会拒绝改名/伪造时间戳的快照，但不宣称抵抗云盘删除所有新版本后只留下未改名的旧版本。
- **模型输出需核对**：AI 回答与摘要可能出错，界面会显示模型生成提示，请以下方引用的原文为准。
- **外部依赖边界**：模型供应商、外部同步客户端及其凭证/隐私策略不在本插件控制范围内。
- **固定记忆源可选**：不配置任何记忆源时，也可作为空白本地资料库使用。

漏洞报告方式与支持范围见 [SECURITY.md](SECURITY.md)。

## 开发与测试

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm test                 # 50 项 Node 测试
pnpm test:e2e             # 9 组原功能 + 7 组隐私/备份浏览器 E2E
pnpm test:e2e:preview     # 仅原功能浏览器 E2E
pnpm test:e2e:privacy     # 仅隐私/备份浏览器 E2E
pnpm seed                 # 手动导入/刷新固定记忆源（可设置 DSH_LIBRARY_HOME 隔离）
pnpm preview              # 本地预览，仅接受 127.0.0.1 精确 Host 与同源 Origin
```

浏览器测试是自包含的：创建临时资料目录、使用合成数据、自动启动临时 HTTP 服务并在结束后清理，不读取真实资料库；AI 测试使用确定性假模型路由，不发送真实模型请求。测试会生成被 `.gitignore` 忽略的 `artifacts/` 截图与结果文件。

贡献前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；变更记录见 [CHANGELOG.md](CHANGELOG.md)；后续方向与明确不做的高级需求见 [ROADMAP.md](ROADMAP.md)。

## 项目结构

```text
dsh-library-local/
  package.json / cordis.patch.yml / client.js    插件清单、DSH 插入补丁、手写浏览器面板
  lib/
    index.js       宿主入口：HTTP 路由、工具、系统提示、服务装配
    store.js       清单/blob/锁与心跳/原子写/校验/快照导出与恢复/检索入口
    text.js        中文分词、排序、抽取式摘要、分段、原文问答（纯函数）
    http.js        owner-only 同源 JSON 路由处理器
    tools.js       四个 Agent 工具
    seeds.js       固定记忆源定义与导入
    settings.js    非敏感设置与跨实例锁
    ai.js          可选 AI 问答/摘要、最小发送、超时与回退
    sync.js        可选口令加密备份、恢复与加密回滚
    atomic.js      原子写辅助
  scripts/         种子 CLI、本地预览与无依赖 CDP 浏览器测试辅助
  docs/            选型记录、隐私/加密说明、安全复核、公开截图
  test/            Node 测试、预览 E2E、隐私/备份 E2E
  .github/         GitHub Actions CI
```

## 致谢与选型

界面参考了用户提供的资料库移动端交互思路；开发前的开源查重、候选许可证/版本/兼容性与取舍见 [docs/SELECTION.md](docs/SELECTION.md)。本项目为独立自研实现，不是任何现有插件的 fork，也不代表 DeepSeek 官方。

## License

[MIT](LICENSE) © 2026 Jay
