import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeForSearch, compactQuery, extractTerms, scoreFields, makeSnippet,
  searchDocuments, summarizeText, buildPassages, answerFromDocuments,
} from '../lib/text.js';

const docs = [
  {
    meta: { id: 'a', title: '示例档案', tags: ['偏好'], summary: '交流偏好与操作习惯示例', updatedAt: '2026-12-24T00:00:00Z' },
    content: '# 示例档案\n\n## 交流偏好\n\n喜欢简洁说明，先给结论，再给依据。\n\n## 工程\n\n太阳能追踪云台，使用 STM32F4 和 CAN 总线。',
  },
  {
    meta: { id: 'b', title: 'GitHub 可达性', tags: ['网络'], summary: '下载绕行', updatedAt: '2026-12-23T00:00:00Z' },
    content: 'github.com 主站超时，api.github.com 正常。资产端点可用。',
  },
  {
    meta: { id: 'c', title: '桌面图标排查', tags: ['Windows'], summary: '快捷方式图标', updatedAt: '2026-12-22T00:00:00Z' },
    content: '桌面图标变白时检查 .lnk 的 IconLocation 和 TargetPath。',
  },
];

test('normalization and Chinese query compaction', () => {
  assert.equal(normalizeForSearch('ＡＢＣ 123'), 'abc 123');
  assert.equal(compactQuery('我的交流偏好是什么？'), '交流偏好');
  const info = extractTerms('我的交流偏好是什么');
  assert.equal(info.compact, '交流偏好');
  assert.ok(info.terms.some(term => term.term === '交流偏好' && term.weight === 1.1));
  assert.ok(info.terms.some(term => term.term === '偏好'));
});

test('search ranks the preference document first and returns a snippet', () => {
  const ranked = searchDocuments(docs, '我的交流偏好是什么', { limit: 3 });
  assert.equal(ranked[0].item.meta.id, 'a');
  assert.match(ranked[0].snippet, /交流偏好|简洁说明/);
  assert.ok(ranked[0].score > 0);
  const mixed = searchDocuments(docs, 'github 443 超时', { limit: 3 });
  assert.equal(mixed[0].item.meta.id, 'b');
  const none = searchDocuments(docs, '完全不存在的词xyz', { limit: 3 });
  assert.equal(none.length, 0);
});

test('empty terms do not match and special characters do not throw', () => {
  assert.equal(scoreFields({ title: 'abc', content: 'abc' }, extractTerms('')), 0);
  assert.doesNotThrow(() => searchDocuments(docs, '""" *** NEAR() OR 1=1 --', { limit: 3 }));
  assert.equal(makeSnippet('abc', extractTerms('')), 'abc');
  assert.equal(makeSnippet('', extractTerms('x')), '');
});

test('summary is extractive, bounded and keeps real sentences', () => {
  const content = '# 示例档案\n\n示例用户是测试角色。交流偏好是简洁说明，先给结论，再给依据。\n\n- 不喜欢反复确认已经说过的信息。';
  const summary = summarizeText(content, { title: '示例档案', maxLength: 80 });
  assert.ok(summary.length <= 80);
  for (const fragment of summary.replace(/…$/, '').split(' ').filter(Boolean)) {
    assert.ok(content.includes(fragment), `summary fragment must come from source: ${fragment}`);
  }
  assert.match(summary, /简洁说明|反复确认|用户/);
  const fallback = summarizeText('short', { title: 'x', maxLength: 50 });
  assert.equal(fallback, 'short');
  const longSummary = summarizeText('这是一个足够长的句子用于测试摘要长度限制。'.repeat(20), { title: '测试', maxLength: 60 });
  assert.ok(longSummary.length <= 60);
});

test('passages carry headings and offsets, and split long lines', () => {
  const content = '# 总账\n\n## 在做的线\n\n' + '候鸟迁徙观测记录。'.repeat(80) + '\n\n## 待办\n\n整理观测表格。';
  const passages = buildPassages(content, { maxChars: 200 });
  assert.ok(passages.length >= 3);
  assert.ok(passages.some(p => p.heading === '在做的线' && p.text.includes('候鸟')));
  assert.ok(passages.some(p => p.heading === '待办' && p.text.includes('整理观测表格')));
  for (const passage of passages) assert.ok(passage.text.length <= 200);
  const target = passages.find(p => p.text.includes('整理观测表格'));
  assert.ok(target.start >= 0);
  assert.ok(content.includes('整理观测表格'));
});

test('ask returns cited original passages, not generated prose', () => {
  const result = answerFromDocuments(docs, '我的交流偏好是什么', { limit: 3 });
  assert.equal(result.matched, true);
  assert.ok(result.passages.length >= 1);
  assert.equal(result.passages[0].id, 'a');
  assert.match(result.passages[0].excerpt, /简洁说明|交流偏好/);
  assert.match(result.note, /不生成答案/);
  const project = answerFromDocuments(docs, '云台用的是什么控制器', { limit: 3 });
  assert.equal(project.matched, true);
  assert.ok(project.passages.some(p => /STM32F4|CAN/.test(p.excerpt)));
  const missing = answerFromDocuments(docs, '火星殖民计划', { limit: 3 });
  assert.equal(missing.matched, false);
  assert.equal(missing.passages.length, 0);
});

test('conversational particles do not become single-character noise', () => {
  assert.equal(compactQuery('我有哪些交流偏好？'), '交流偏好');
  assert.equal(compactQuery('当前在做的项目有哪些？'), '当前在做 项目');
  const info = extractTerms('当前在做的项目有哪些？');
  assert.equal(info.terms.some(term => term.term === '有'), false);
  assert.equal(info.terms.some(term => term.term === '在'), false);
  assert.ok(info.terms.some(term => term.term === '项目' && term.weight === 1.1));
  assert.deepEqual(extractTerms('猫').terms.map(term => term.term), ['猫']);
  assert.deepEqual(extractTerms('猫 狗').terms.map(term => term.term).sort(), ['狗', '猫'].sort());
});

test('natural sample questions retrieve the right memory snapshot', () => {
  const state = {
    meta: {
      id: 'state', title: '工作状态摘要 · 当前在做的线与待办', tags: ['长期记忆', '工作状态', '当前摘要'],
      summary: '当前在做的线、待办与关键口径。', updatedAt: '2026-12-24T00:00:00Z', recommended: true,
    },
    content: '# 工作状态摘要\n\n## 在做的线\n\n1. **项目 · 温室环境监测**：传感器选型已完成。\n2. **活动 · 开放日展览**：两份展板方案待选。\n\n## 待办\n\n- [ ] 整理设备借用清单\n',
  };
  const history = {
    meta: {
      id: 'history', title: '工作状态总账 · 历史变更记录', tags: ['长期记忆', '工作状态', '历史记录'],
      summary: '按日期累积的历史变更总账。', updatedAt: '2026-12-24T00:00:00Z', recommended: false,
    },
    content: '# 历史变更记录\n\n## 变更记录\n\n- 2026-11-01 · 旧待办已经完成。\n- 2026-11-02 · 又记录了一项待办。\n',
  };
  const skills = {
    meta: {
      id: 'skills', title: '技能记忆 · 索引与通用原则', tags: ['技能记忆', '方法论', '排障'],
      summary: '排障与安装过程中沉淀的可复用方法、目录索引和四条通用原则。', updatedAt: '2026-12-24T00:00:00Z', recommended: true,
    },
    content: '# 技能记忆\n\n本目录是把这次排障/安装过程中可复用的方法、路径、坑点本地化保存的结果。\n\n## 通用原则\n\n- 下结论前先做单变量实验。\n- 改配置前先备份原文件。\n',
  };
  const pool = [...docs, state, history, skills];
  const projects = answerFromDocuments(pool, '当前在做的项目有哪些？', { limit: 3 });
  assert.equal(projects.matched, true);
  assert.equal(projects.passages[0].id, 'state');
  assert.match(projects.passages[0].excerpt, /温室|开放日/);
  const troubleshooting = answerFromDocuments(pool, '排障时有哪些可复用的方法？', { limit: 3 });
  assert.equal(troubleshooting.matched, true);
  assert.equal(troubleshooting.passages[0].id, 'skills');
  assert.match(troubleshooting.passages[0].excerpt, /排障|可复用/);
  const todo = answerFromDocuments(pool, '有什么待办事项', { limit: 5 });
  assert.equal(todo.matched, true);
  assert.equal(todo.passages[0].id, 'state');
  assert.equal(todo.passages.some(passage => passage.id === 'a'), false);
});
