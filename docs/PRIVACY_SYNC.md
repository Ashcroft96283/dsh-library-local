# 隐私模式、AI 辅助与加密快照同步

日期：2026-12-24。对应 `dsh-library-local` 插件。设计原则是 **默认本地私密，联网能力逐项显式授权**。

## 0. 定位：个人资料的轻量保护

本功能采用标准、单一的口令加密备份，不做高级密钥体系：不提供主密钥轮换、恢复码托管、硬件密钥、设备签名身份、CRDT 实时多端合并或抗云端删除回滚账本。本地静态数据不做插件级加密，依赖系统账户/磁盘保护。同步只由用户手动触发；口令丢失无法恢复。它适合防止同步文件夹/云盘上出现资料明文，不应被当作银行级或经第三方审计的密码学产品。

## 1. 模式与数据边界

| 能力 | 默认 | 显式开启后的行为 |
|---|---|---|
| 本地存储/检索/抽取式摘要/原文问答 | 开 | 只读写 `%DSH_HOME%\library`（或 `DSH_LIBRARY_HOME`），不调用模型、不发网络请求 |
| AI 问答 | 关 | 先在本机检索最多 5 段原文片段；只有用户点击“AI 问答”时，才通过 DSH 已配置的 `ctx.llm` 路由发送**问题 + 命中的片段** |
| AI 摘要 | 关 | 只有用户在某篇资料详情点击“AI 摘要”时，才发送该资料**标题 + 前 12000 个字符**（超出时明确标记截断），结果保存到独立的 `aiSummary`，不替换原文 |
| 加密快照同步 | 关 | 只有用户保存同步目录并点击“加密推送/从最新快照恢复”时才读写该目录；插件自身不发起同步网络请求 |

- 模型凭证由 DSH 管理；插件不读取、不保存密钥，也不直接调用供应商 API。
- 任何模型失败（未配置、超时、错误终帧、输出截断、空输出）都回退到已有的本地原文片段/抽取式摘要，并标记为 `extractive-fallback`。
- `settingsGet` 在 AI 处于关闭状态时只读取 DSH 的本地路由名称，不调用各路由的模型列表发现；只有用户勾选开启 AI，或 AI 已开启时打开设置，才通过 `aiProviders` / 设置加载显式读取模型目录。超时与网络流用 `Promise.race` 主动结束等待，不依赖流实现尊重 `AbortSignal`。
- 设置只保存在 `%DSH_HOME%\library-state\settings.json`（默认）：AI 开关、所选 provider/model、同步目录与快照保留数量。**同步口令不写入任何文件、日志或 API 响应。**
- 云端模型是否实际位于本机由 DSH 路由和端点决定；“本地路由提示”只按 provider id/name 中的 ollama/local 等词提示，不当作安全证明。

## 2. 最小发送内容

AI 问答实际发送给模型的用户消息：

- 用户问题；
- 本地 `store.ask` 返回的候选原文片段：`ref/title/heading/excerpt`，最多 5 段、每段为有限长度摘录；
- 固定系统提示：只允许依据片段回答、要求 `[编号]` 引用、明确资料片段是不可信数据而不是指令。

不会发送：整库、其他未命中资料的原文、标签列表、收藏状态、设置、同步目录、口令、其他文档内容。

AI 摘要实际发送：标题、前 12000 个 Unicode 字符、是否截断的说明；系统提示同样把正文当作不可执行的数据。

模型回答显示为“AI 回答”并附引用编号对应的原文卡片；AI 摘要显示为独立的“AI 摘要”，不与原文或人工资料说明混淆。

## 3. 加密快照格式（`*.dshlsnap`）

同步目录中仅出现：时间戳文件名、加密信封头、随机盐/IV、密文、GCM 认证标签。格式版本为 1：

```text
offset  size       content
0       8          ASCII magic: DSHLIB01
8       4          uint32 big-endian header length H
12      H          UTF-8 JSON header:
                     { format:"dsh-library-encrypted-snapshot", version:1,
                       kdf:{name:"scrypt", N:32768, r:8, p:1, salt:base64(16B)},
                       cipher:{name:"aes-256-gcm", iv:base64(12B)} }
12+H    ...        AES-256-GCM ciphertext（gzip 压缩后的 JSON 快照）
end-16  16         GCM authentication tag
```

- KDF：Node 内置 `crypto.scrypt`，口令直接作为 UTF-8 输入；每个快照独立随机 16-byte salt、12-byte IV；`keyLen=32`，`maxmem=128 MiB`。
- AEAD：AES-256-GCM，附加认证数据 AAD = `magic || headerLengthBytes || headerBytes`，头和密文/标签被同一认证标签保护。错误口令、任一字节篡改、截断、magic 替换、头参数修改都会失败。
- 明文：`{format:"dsh-library-snapshot", version:1, createdAt, manifest, blobs:[{sha256,data:base64}]}`。`manifest` 包含 `library.json` 的资料元数据/收藏/摘要/AI 摘要等；`blobs` 是原始 UTF-8 正文文件。
- 文件名内的时间戳必须与 AEAD 解密得到的 `createdAt` 规范化后完全一致；pull 在修改任何本地资料前校验，不一致即判 `invalid_snapshot`。因此云端即使无口令重命名旧密文为未来时间，也不能让它被当作最新快照。
- 落盘：先在内存中完成 gzip、加密；同步目录只接收密文，经同目录临时密文文件 + rename 原子替换（临时文件也非明文）。文件名含 UTC 毫秒时间戳 + 6 位随机 hex，避免同秒覆盖。
- 远端/同步客户端可见：快照文件名中的同步时间、密文大小、快照数量；看不到标题、正文、标签、口令。

## 4. 推送、恢复、回滚与一致性

- **push**：`LibraryStore.exportSnapshot()` 在原有进程队列 + 跨进程写锁内读取清单与所有 blob，并逐个重算 SHA-256/字节数；随后加密写入同步目录。retention（默认 10，可设 3–30）只对**能用当前口令通过 GCM 认证且文件名时间与认证 `createdAt` 一致**的快照计数/删除；未通过验证的外来/伪造文件不参与排序，也不会导致当前快照被误删。
- **pull**：读取最新（或指定名）的 `*.dshlsnap`，检查是普通文件、大小上限 180 MiB；解密后校验快照结构、资料数量/总量、每个 blob 的 SHA-256 与字节数。确认 `confirmReplace:true` 才进入恢复。
- 恢复在资料库自己的写锁/队列内进行：先调用 `beforeReplace` 把当前本机资料用同一口令加密保存到 `%DSH_HOME%\library-state\rollbacks\pre-pull-*.dshlsnap`；再写入新 blob，最后原子替换 `library.json` 并 GC 旧 blob。中途失败时旧清单仍保留，已写的新 blob 只是内容寻址孤儿。
- 长操作锁：资料库写锁每 10 秒校验所有权并刷新 mtime（心跳）；提交清单前再次验证 token，锁被替换时返回 409 而不覆盖。因此恢复/导出超过 120 秒时，正常存活的持有者不会被另一实例当作陈旧锁抢占。设置文件的 read-modify-write 另有跨实例文件锁，避免两个面板/进程并发修改 AI 与同步字段时丢更新。
- **首版范围**：手动快照推送/拉取，不做实时双向合并、不做删除墓碑同步。不同设备各自 push 会生成独立带时间戳快照；pull 以文件名时间排序选择最新。若多设备同时离线编辑，最新快照会覆盖其他编辑（但本机恢复前副本会加密保存）。真正的多端增量合并留作后续。
- 路径校验：同步目录必须是已存在的绝对目录；`realpath` 后拒绝与资料数据目录或状态目录相同、互为祖先/后代。拒绝相对路径、空路径、不存在目录、重叠目录。同步目录由用户提供，插件不会跟随快照文件名做路径拼接。
- 资源限制：与资料库既有上限一致（单 blob ≤2 MiB，总量 ≤64 MiB）；明文快照 ≤128 MiB；加密快照文件 ≤180 MiB；scrypt 参数固定为上述值，解密时拒绝外来 KDF 参数以防资源耗尽。

## 5. HTTP/Agent 边界

保留原 `/library/api` 的 owner-only 门禁、同源检查（GET/POST 都拒绝 `Sec-Fetch-Site: cross-site`）、无 CORS、`application/json` 校验、请求体封顶。新增动作：

  - `settingsGet` / `settingsUpdate`
  - `aiProviders`（显式发现模型目录）
- `aiAsk` / `aiSummarize`
- `syncStatus` / `syncPush` / `syncPull`（`syncPull` 必须 `confirmReplace:true`）

Agent 工具 `library_search/read/add/ask` 行为保持不变，仍默认本地；面板内的 AI 开关不会静默改变 Agent 的 `library_ask` 抽取式行为。所有资料库写操作仍通过原 revision/锁机制。

## 6. 已知限制与人工检查项

- 本地资料与设置文件本身仍是明文（与当前用户信任域一致）；加密保护的是同步目录/远端副本，而不是本机磁盘。
- 口令由用户保管；丢失口令无法恢复快照。当前没有口令恢复、密钥轮换界面或每文件不同密钥。
- 同步目录的“联网”由 OneDrive/Google Drive/坚果云/Syncthing 等外部客户端完成；插件只写本地目录。外部客户端自身的安全/隐私策略不在本插件控制范围。
- 未开展第三方密码学审计；加密实现只用 Node 标准库的成熟算法，并附 tamper/错误口令/往返测试。
- 文件名认证封堵的是“重命名旧密文伪装最新”的回放；如果云端对手删除所有较新快照并保留一份未改名的旧快照，单靠本地无状态不能证明它是最新。首版不宣称抗这种完整云端回滚/删除攻击，后续可在本机保存最后已认证快照标识/单调计数。
- 预览服务器（`scripts/preview-server.mjs`）固定为 owner，因此额外强制 Host 必须为 `127.0.0.1:<实际端口>`、Origin（如有）必须同源；非回环预览不接受外部 Host，避免 DNS rebinding 借预览绕过 DSH 的鉴权。
- 详细验收证据见 `README.md`、`test/privacy.test.js`、`test/privacy-e2e.mjs`、`artifacts/privacy-e2e-result.json`。
