/**
 * Fixed memory sources imported by the seed CLI and the panel's "刷新记忆"
 * action. Only these fixed paths are ever read; HTTP callers cannot provide a
 * path. Re-running is idempotent and preserves favorites and document ids.
 */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LIMITS, LibraryError, decodeTextBuffer } from './store.js';

export const LAUNCH_NOTE_KEY = 'memory:library-launch';

function dshHome() {
  const configured = process.env.DSH_HOME?.trim();
  return configured || join(homedir(), '.dsh');
}

function launchNoteContent() {
  return [
    '# 资料库上线记录',
    '',
    '- 日期：2026-12-24',
    '- 事件：建立 DeepSeek Harness 的本地「资料库」插件，把已有记忆整理为可检索的本地文件库。',
    '- 界面：移动端优先的「推荐 / 收藏 / 全部」页签、底部资料空间搜索与桌面响应式卡片；主面板 key 与侧栏入口 id 均为 `library`。',
    '- 插件：`dsh-library-local`（开源）；零运行时依赖，宿主端与浏览器面板分离。',
    '- 数据：默认位于 `%DSH_HOME%\\library`，`library.json` 是元数据事实源，`blobs/<sha256>` 保存正文；先写正文再原子替换清单。',
    '- 记忆整理：STATE.md 自动拆成「当前摘要」与「历史变更记录」两层；推荐页只保留用户档案、当前摘要与技能记忆，历史参考和上线记录只在「全部」中显示。',
    '- 能力：本地添加/阅读/收藏/删除资料、中文全文检索、抽取式摘要与原文片段问答；Agent 工具为 `library_search`、`library_read`、`library_add`、`library_ask`。',
    '- 可选能力：用户显式开启后，可通过 DSH 已配置模型生成带引用的 AI 回答/摘要；也可用口令加密备份到指定同步文件夹。两项默认关闭。',
    '- 固定记忆源：`USER.md`、`STATE.md`、技能记忆目录与记忆宫殿文档（存在时导入）；路径可通过 `DSH_LIBRARY_SKILLS_ROOT`、`DSH_LIBRARY_PALACE_DOC` 或插件配置覆盖。',
    '- 边界：默认纯本地、不调用模型；Agent 调用工具读取资料时内容会进入当前模型请求。AI 辅助只发送最小片段并在失败时回退本地原文；同步备份只写密文，口令不保存。',
  ].join('\n');
}

/** Extract the "开工先读" part of STATE.md before the chronological changelog. */
export function deriveStateSummary(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const marker = /^##\s*变更记录\s*$/m.exec(source);
  let head = marker ? source.slice(0, marker.index) : source.split('\n').slice(0, 120).join('\n');
  head = head.trim();
  if (!head) head = source.trim().slice(0, 8000);
  return `> 自动提取自 STATE.md 的「开工先读」部分；完整历史见《工作状态总账 · 历史变更记录》。\n\n${head}`;
}

/**
 * @param {{skillsRoot?: string, palaceDoc?: string, userFile?: string, stateFile?: string}} [options]
 * @returns {{key:string,title:string,summary:string,tags:string[],recommended:boolean,order:number,path?:string,content?:string,transform?:string,always?:boolean,label:string}[]}
 */
export function memorySeedDefinitions(options = {}) {
  const home = dshHome();
  const configured = (value) => typeof value === 'string' && value.trim() ? value.trim() : '';
  const skillsRoot = configured(options.skillsRoot) || process.env.DSH_LIBRARY_SKILLS_ROOT?.trim()
    || join(home, 'library-sources', 'skills');
  const palaceDoc = configured(options.palaceDoc) || process.env.DSH_LIBRARY_PALACE_DOC?.trim()
    || join(home, 'library-sources', 'memory-palace.md');
  const userFile = configured(options.userFile) || join(home, 'USER.md');
  const stateFile = configured(options.stateFile) || join(home, 'STATE.md');
  return [
    {
      key: 'memory:user-profile',
      title: '用户档案 · 稳定事实',
      summary: '稳定的用户档案、长期偏好与约定。',
      tags: ['长期记忆', '用户档案', '偏好'],
      recommended: true,
      order: 10,
      path: userFile,
      label: 'DSH 用户档案',
    },
    {
      key: 'memory:state-current',
      title: '工作状态摘要 · 当前在做的线与待办',
      summary: '从 STATE.md 的「开工先读」部分提取：当前在做的线、待办与关键口径。',
      tags: ['长期记忆', '工作状态', '当前摘要'],
      recommended: true,
      order: 20,
      path: stateFile,
      transform: 'state-current',
      always: true,
      label: 'DSH 工作状态摘要',
    },
    {
      key: 'memory:state',
      title: '工作状态总账 · 历史变更记录',
      summary: '按日期累积的历史变更总账；用于追溯旧决定、旧参数与变更过程。',
      tags: ['长期记忆', '工作状态', '历史记录'],
      recommended: false,
      order: 80,
      path: stateFile,
      label: 'DSH 工作状态历史',
    },
    {
      key: 'memory:skill-index',
      title: '技能记忆 · 索引与通用原则',
      summary: '排障与安装过程中沉淀的可复用方法、目录索引和四条通用原则。',
      tags: ['技能记忆', '方法论', '排障'],
      recommended: true,
      order: 30,
      path: join(skillsRoot, 'README.md'),
      label: '技能记忆',
    },
    {
      key: 'memory:skill-windows-icons',
      title: 'Windows：桌面图标失效与开机自启排查',
      summary: '桌面快捷方式图标变白的定位与修复，以及开机自启的检查面和删除方法。',
      tags: ['技能记忆', 'Windows', '排障'],
      recommended: true,
      order: 40,
      path: join(skillsRoot, 'Windows', '桌面图标与开机自启.md'),
      label: '技能记忆 · Windows',
    },
    {
      key: 'memory:skill-github',
      title: 'GitHub 可达性与下载绕行',
      summary: 'github.com 主站不通时的实测现象、验证命令与可达绕行结论。',
      tags: ['技能记忆', '网络', 'GitHub'],
      recommended: true,
      order: 50,
      path: join(skillsRoot, '网络', 'GitHub可达性绕行.md'),
      label: '技能记忆 · 网络',
    },
    {
      key: 'memory:palace-contract',
      title: '记忆宫殿契约 · 架构参考',
      summary: '记忆宫殿的定位、数据模型、检索打分、写入边界与验收命令（历史设计参考）。',
      tags: ['记忆宫殿', '架构', '历史参考'],
      recommended: false,
      order: 60,
      path: palaceDoc,
      label: '记忆宫殿文档',
    },
    {
      key: LAUNCH_NOTE_KEY,
      title: '资料库上线记录 · 2026-12-24',
      summary: '记录资料库插件的缘起、界面参照、数据位置、能力边界与首批记忆来源。',
      tags: ['资料库', '长期记忆', '变更记录'],
      recommended: false,
      order: 70,
      content: launchNoteContent(),
      label: '资料库建设记录',
    },
  ];
}

async function readSeedContent(definition) {
  if (typeof definition.content === 'string') return definition.content;
  if (!definition.path) throw new LibraryError('invalid_request', 400, '记忆源既没有路径也没有正文');
  let info;
  try {
    info = await stat(definition.path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile()) return null;
  if (info.size > LIMITS.maxContentBytes) {
    throw new LibraryError('too_large', 413, `记忆文件超过 ${Math.floor(LIMITS.maxContentBytes / 1024 / 1024)} MiB：${definition.key}`);
  }
  const buffer = await readFile(definition.path);
  const text = decodeTextBuffer(buffer).replace(/\u0000/g, '\uFFFD');
  return definition.transform === 'state-current' ? deriveStateSummary(text) : text;
}

/**
 * Import/update every available fixed memory source.
 * @param {import('./store.js').LibraryStore} store
 * @param {ReturnType<typeof memorySeedDefinitions>} [definitions]
 */
export async function importMemorySeeds(store, definitions = memorySeedDefinitions(), { onlyExisting = false } = {}) {
  const result = { total: definitions.length, imported: [], updated: [], unchanged: [], missing: [], failed: [] };
  for (const definition of definitions) {
    try {
      const existed = await store.hasSource(definition.key);
      if (onlyExisting && !existed && !definition.always) continue;
      const content = await readSeedContent(definition);
      if (content === null) {
        result.missing.push({ key: definition.key, label: definition.label });
        continue;
      }
      const snapshotBefore = await store.list();
      const added = await store.add({
        title: definition.title,
        content,
        tags: definition.tags,
        summary: definition.summary,
        recommended: definition.recommended,
        order: definition.order,
        source: { kind: 'memory', key: definition.key, label: definition.label },
      });
      const snapshotAfter = await store.list();
      if (snapshotAfter.revision === snapshotBefore.revision) {
        result.unchanged.push({ id: added.id, title: added.title, key: definition.key });
      } else if (existed) {
        result.updated.push({ id: added.id, title: added.title, key: definition.key });
      } else {
        result.imported.push({ id: added.id, title: added.title, key: definition.key });
      }
    } catch (error) {
      result.failed.push({
        key: definition.key,
        label: definition.label,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
