/**
 * 资料库 — DSH browser half.
 *
 * Hand-written module-loader bundle: React createElement only, no JSX, no
 * bundler and no imports beyond the host baseline `react`. Registers the
 * global main panel `library` and the matching sidebar entry.
 */
window.__ModuleLoader__.load({
  id: 'dsh-library-local',
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const PANEL_ID = 'library';
    const NS = 'dsh-library';
    const TABS = [
      { id: 'recommended', label: '推荐' },
      { id: 'favorites', label: '收藏' },
      { id: 'all', label: '全部' },
    ];
    const DEFAULT_SETTINGS = {
      version: 1,
      ai: { enabled: false, provider: '', model: '', maxOutputTokens: 1024 },
      sync: { enabled: false, directory: '', retention: 10 },
      updatedAt: null,
    };
    const SAMPLE_QUESTIONS = [
      '我有哪些交流偏好？',
      '当前在做的项目有哪些？',
      '排障时有哪些可复用的方法？',
    ];
    const SUPPORTED_EXTS = new Set([
      'md', 'markdown', 'mdx', 'txt', 'text', 'json', 'jsonl', 'csv', 'tsv', 'log',
      'yml', 'yaml', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'html', 'htm',
      'xml', 'css', 'ini', 'conf', 'toml', 'ps1', 'bat', 'cmd', 'sh',
    ]);

    // Tab, query, mode and selection survive main-panel unmounts within the
    // page lifetime. The server is the source of truth for all document data.
    const uiState = {
      tab: 'recommended',
      query: '',
      mode: 'search',
      selectedId: null,
      selectedPassage: null,
    };

    function newRequestId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID();
        }
      } catch { /* fall through */ }
      return 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function formatBytes(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
      return (n / 1024 / 1024).toFixed(1) + ' MB';
    }

    function formatDate(value) {
      if (!value) return '';
      const text = String(value);
      const date = new Date(text);
      if (Number.isNaN(date.getTime())) return text.length >= 10 ? text.slice(0, 10).replace(/-/g, '/') : text;
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return `${year}/${month}/${day}`;
    }

    function parseTags(text) {
      const seen = new Set();
      return String(text || '').split(/[,，\n]/u).map(tag => tag.trim()).filter(Boolean).filter(tag => {
        const key = tag.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 20);
    }

    function stripExtension(filename) {
      return String(filename || '').replace(/\.[a-z0-9]{1,10}$/i, '').trim() || String(filename || '').trim() || '未命名资料';
    }

    function decodeUploadedBytes(buffer) {
      const bytes = new Uint8Array(buffer);
      if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3)); } catch { throw new Error('文件不是有效的 UTF-8 文本，未添加'); }
      }
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        try { return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2)); } catch { throw new Error('文件不是有效的 UTF-16LE 文本，未添加'); }
      }
      if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        try { return new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2)); } catch { throw new Error('文件不是有效的 UTF-16BE 文本，未添加'); }
      }
      const quality = (text) => {
        let score = 0;
        for (const char of text) {
          const code = char.codePointAt(0);
          if (code === 0 || code === 0xfffd || code === 0xfffe || code === 0xffff) score -= 6;
          else if (code < 32 && code !== 9 && code !== 10 && code !== 13) score -= 4;
          else score += 1;
        }
        return score;
      };
      const decodeUtf16 = (encoding) => {
        try {
          const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
          return quality(text) > 0 ? text : null;
        } catch { return null; }
      };
      let evenZeros = 0, oddZeros = 0;
      for (let index = 0; index < bytes.length; index += 1) {
        if (bytes[index] === 0) { if (index % 2 === 0) evenZeros += 1; else oddZeros += 1; }
      }
      const zeros = evenZeros + oddZeros;
      if (bytes.length >= 4 && bytes.length % 2 === 0 && zeros > bytes.length * 0.08) {
        const text = decodeUtf16(evenZeros >= oddZeros ? 'utf-16le' : 'utf-16be');
        if (text !== null) return text.replace(/\u0000/g, '\uFFFD');
        throw new Error('文件包含二进制内容，未添加');
      }
      if (zeros > bytes.length * 0.08) throw new Error('文件包含二进制内容，未添加');
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        if (bytes.length >= 4 && bytes.length % 2 === 0) {
          const le = decodeUtf16('utf-16le');
          const be = decodeUtf16('utf-16be');
          if (le !== null || be !== null) {
            const chosen = le !== null && (be === null || quality(le) >= quality(be)) ? le : be;
            return chosen.replace(/\u0000/g, '\uFFFD');
          }
        }
        throw new Error('文件不是可识别的文本编码，未添加');
      }
      return text.replace(/\u0000/g, '\uFFFD');
    }

    async function apiGet(params) {
      const queryString = params && params.id ? '?id=' + encodeURIComponent(params.id) : '';
      const response = await fetch('library/api' + queryString, {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok !== true) {
        const error = new Error((data && data.error && data.error.message) || '资料库请求失败（HTTP ' + response.status + '）');
        error.code = data && data.error && data.error.code;
        error.status = response.status;
        throw error;
      }
      return data;
    }

    async function apiPost(payload) {
      const response = await fetch('library/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload),
      });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok !== true) {
        const error = new Error((data && data.error && data.error.message) || '资料库请求失败（HTTP ' + response.status + '）');
        error.code = data && data.error && data.error.code;
        error.status = response.status;
        throw error;
      }
      return data;
    }

    function Icon({ name, size = 20, filled = false }) {
      const common = {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      };
      switch (name) {
        case 'back':
          return h('svg', common, h('path', { d: 'M15 18l-6-6 6-6' }));
        case 'chevronRight':
          return h('svg', common, h('path', { d: 'M9 6l6 6-6 6' }));
        case 'plus':
          return h('svg', common, h('path', { d: 'M12 5v14M5 12h14' }));
        case 'more':
          return h('svg', common, h('circle', { cx: 5, cy: 12, r: 1.35, fill: 'currentColor', stroke: 'none' }),
            h('circle', { cx: 12, cy: 12, r: 1.35, fill: 'currentColor', stroke: 'none' }),
            h('circle', { cx: 19, cy: 12, r: 1.35, fill: 'currentColor', stroke: 'none' }));
        case 'search':
          return h('svg', common, h('circle', { cx: 11, cy: 11, r: 6.5 }), h('path', { d: 'M20 20l-4.3-4.3' }));
        case 'close':
          return h('svg', common, h('path', { d: 'M6 6l12 12M18 6L6 18' }));
        case 'bookmark':
          return h('svg', { ...common, fill: filled ? 'currentColor' : 'none' },
            h('path', { d: 'M6 4.5A1.5 1.5 0 017.5 3h9A1.5 1.5 0 0118 4.5V21l-6-3.6L6 21V4.5z' }));
        case 'archive':
          return h('svg', common, h('rect', { x: 4, y: 3, width: 16, height: 18, rx: 4 }),
            h('path', { d: 'M8 8h8M8 12h5' }));
        case 'sparkles':
          return h('svg', common, h('path', { d: 'M12 3l1.55 4.45L18 9l-4.45 1.55L12 15l-1.55-4.45L6 9l4.45-1.55L12 3z' }),
            h('path', { d: 'M19 15l.7 2.3L22 18l-2.3.7L19 21l-.7-2.3L16 18l2.3-.7L19 15z' }),
            h('path', { d: 'M5 15l.55 1.45L7 17l-1.45.55L5 19l-.55-1.45L3 17l1.45-.55L5 15z' }));
        case 'trash':
          return h('svg', common, h('path', { d: 'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v6M14 11v6' }));
        case 'copy':
          return h('svg', common, h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
            h('path', { d: 'M5 15V5a2 2 0 012-2h10' }));
        case 'refresh':
          return h('svg', common, h('path', { d: 'M20 11a8 8 0 10-2.34 5.66' }), h('path', { d: 'M20 4v7h-7' }));
        case 'info':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M12 11v6M12 7.4v.2' }));
        case 'shield':
          return h('svg', common, h('path', { d: 'M12 3l7 3v5c0 4.4-2.9 8.2-7 10-4.1-1.8-7-5.6-7-10V6l7-3z' }),
            h('path', { d: 'M9 12l2 2 4-4' }));
        case 'cloud':
          return h('svg', common, h('path', { d: 'M7 18h10a4 4 0 00.7-7.94A6 6 0 006.2 9.3 4.5 4.5 0 007 18z' }));
        case 'lock':
          return h('svg', common, h('rect', { x: 5, y: 10, width: 14, height: 10, rx: 2.5 }),
            h('path', { d: 'M8 10V7a4 4 0 018 0v3M12 14v2.5' }));
        case 'upload':
          return h('svg', common, h('path', { d: 'M12 16V4M7 9l5-5 5 5M5 20h14' }));
        case 'send':
          return h('svg', common, h('path', { d: 'M12 19V5M6 11l6-6 6 6' }));
        case 'check':
          return h('svg', common, h('path', { d: 'M5 12l4 4L19 6' }));
        default:
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 8 }));
      }
    }

    function LibraryIcon({ size = 18, active = false }) {
      return h('span', { className: 'dshlib-side-glyph' + (active ? ' is-active' : ''), style: { display: 'inline-flex' } },
        h(Icon, { name: 'archive', size }));
    }

    function ModalFrame({ title, description, onClose, children, footer }) {
      const dialogRef = useRef(null);
      const closeRef = useRef(onClose);
      closeRef.current = onClose;
      useEffect(() => {
        const previous = typeof document !== 'undefined' ? document.activeElement : null;
        const dialog = dialogRef.current;
        const focusables = () => dialog ? Array.from(dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(el => el.offsetParent !== null) : [];
        const preferred = dialog && dialog.querySelector('[data-modal-autofocus]');
        const first = preferred || focusables()[0];
        if (first && first.focus) {
          try { first.focus({ preventScroll: true }); } catch { try { first.focus(); } catch { /* ignore */ } }
        }
        const onKey = (event) => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRef.current?.(); return; }
          if (event.key !== 'Tab') return;
          const items = focusables();
          if (!items.length) return;
          const currentIndex = items.indexOf(document.activeElement);
          if (event.shiftKey) {
            if (currentIndex <= 0) { event.preventDefault(); items[items.length - 1].focus(); }
          } else if (currentIndex < 0 || currentIndex === items.length - 1) {
            event.preventDefault();
            items[0].focus();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          if (previous && previous.focus && document.contains(previous)) { try { previous.focus({ preventScroll: true }); } catch { /* ignore */ } }
        };
      }, []);
      return h('div', {
        className: 'dshlib-modal-backdrop',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
      }, h('div', {
        className: 'dshlib-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dshlib-modal-title',
        tabIndex: -1, ref: dialogRef,
      },
      h('div', { className: 'dshlib-modal-head' },
        h('div', null,
          h('h2', { className: 'dshlib-modal-title', id: 'dshlib-modal-title' }, title),
          description ? h('p', { className: 'dshlib-modal-desc' }, description) : null),
        h('button', { type: 'button', className: 'dshlib-icon-btn dshlib-modal-close', 'aria-label': '关闭', onClick: onClose }, h(Icon, { name: 'close', size: 19 }))),
      h('div', { className: 'dshlib-modal-body' }, children),
      footer ? h('div', { className: 'dshlib-modal-foot' }, footer) : null));
    }

    function AddDialog({ onClose, onAdded, maxBytes }) {
      const [tab, setTab] = useState('upload');
      const [files, setFiles] = useState([]);
      const [pasteTitle, setPasteTitle] = useState('');
      const [pasteText, setPasteText] = useState('');
      const [tagsText, setTagsText] = useState('');
      const [submitting, setSubmitting] = useState(false);
      const [error, setError] = useState('');
      const [dragOver, setDragOver] = useState(false);
      const inputRef = useRef(null);
      const submittingRef = useRef(false);
      const pasteRequestId = useRef(newRequestId());

      const switchAddTab = (nextTab) => {
        setTab(nextTab);
        setError('');
      };

      const onSegKeyDown = (event, currentTab) => {
        let nextTab = currentTab;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          nextTab = currentTab === 'upload' ? 'paste' : 'upload';
        } else if (event.key === 'Home') nextTab = 'upload';
        else if (event.key === 'End') nextTab = 'paste';
        else return;
        event.preventDefault();
        switchAddTab(nextTab);
        const buttons = event.currentTarget.parentElement?.querySelectorAll('[role="tab"]');
        const targetId = nextTab === 'upload' ? 'dshlib-seg-upload' : 'dshlib-seg-paste';
        const target = buttons ? Array.from(buttons).find(button => button.id === targetId) : null;
        if (target) setTimeout(() => target.focus(), 0);
      };

      const close = useCallback(() => {
        if (!submittingRef.current) onClose();
      }, [onClose]);

      const acceptFiles = useCallback(async (fileList) => {
        const incoming = Array.from(fileList || []);
        if (!incoming.length) return;
        setError('');
        const rows = [];
        for (const file of incoming) {
          const name = file.name || '未命名资料';
          const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : 'txt';
          const key = newRequestId();
          if (!SUPPORTED_EXTS.has(ext)) {
            rows.push({ key, name, size: file.size || 0, text: '', error: '暂不支持 .' + ext + ' 文件，请添加文本、Markdown 或代码文件' });
            continue;
          }
          if (Number(maxBytes) > 0 && file.size > Number(maxBytes)) {
            rows.push({ key, name, size: file.size || 0, text: '', error: '文件超过 ' + (Math.floor(Number(maxBytes) / 1024 / 1024 * 10) / 10) + ' MiB 上限' });
            continue;
          }
          try {
            const text = decodeUploadedBytes(await file.arrayBuffer());
            if (text.includes('\u0000')) {
              rows.push({ key, name, size: file.size || 0, text: '', error: '文件包含二进制内容，未添加' });
              continue;
            }
            if (!text.trim()) {
              rows.push({ key, name, size: file.size || 0, text: '', error: '文件内容为空' });
              continue;
            }
            const bytes = new TextEncoder().encode(text).length;
            if (Number(maxBytes) > 0 && bytes > Number(maxBytes)) {
              rows.push({ key, name, size: bytes, text: '', error: '文件超过大小上限' });
              continue;
            }
            rows.push({ key, name, size: bytes, text, error: '' });
          } catch (error) {
            rows.push({ key, name, size: file.size || 0, text: '', error: (error && error.message) || '读取文件失败' });
          }
        }
        setFiles(previous => [...previous, ...rows]);
      }, [maxBytes]);

      const submitUpload = async () => {
        const valid = files.filter(file => !file.error && file.text);
        if (!valid.length) { setError('请先选择可读取的文本文件'); return; }
        submittingRef.current = true;
        setSubmitting(true);
        setError('');
        const tags = parseTags(tagsText);
        let saved = 0;
        const succeeded = new Set();
        const failures = [];
        for (const file of valid) {
          try {
            await apiPost({
              action: 'add',
              title: stripExtension(file.name),
              filename: file.name,
              content: file.text,
              tags,
              sourceKind: 'upload',
              sourceLabel: '上传文件',
              clientRequestId: file.key,
            });
            saved += 1;
            succeeded.add(file.key);
          } catch (err) {
            failures.push(stripExtension(file.name) + '：' + (err.message || '保存失败'));
          }
        }
        submittingRef.current = false;
        setSubmitting(false);
        if (saved > 0) onAdded('已添加 ' + saved + ' 篇资料');
        if (failures.length) {
          setFiles(previous => previous.filter(file => !succeeded.has(file.key)));
          setError(failures.join('；'));
        } else {
          onClose();
        }
      };

      const submitPaste = async () => {
        if (!pasteText.trim()) { setError('请粘贴要保存的文本内容'); return; }
        submittingRef.current = true;
        setSubmitting(true);
        setError('');
        try {
          await apiPost({
            action: 'add',
            title: pasteTitle.trim() || '未命名资料',
            content: pasteText,
            tags: parseTags(tagsText),
            format: 'md',
            sourceKind: 'note',
            sourceLabel: '粘贴笔记',
            clientRequestId: pasteRequestId.current,
          });
          submittingRef.current = false;
          setSubmitting(false);
          onAdded('已添加资料');
          onClose();
        } catch (err) {
          submittingRef.current = false;
          setSubmitting(false);
          setError(err.message || '保存失败');
        }
      };

      const validCount = files.filter(file => !file.error && file.text).length;
      return h(ModalFrame, {
        title: '添加文件',
        description: '文件会复制进本机资料库，之后可用于检索、摘要与原文问答。原始文件不会被修改。',
        onClose: close,
        footer: [
          h('button', { type: 'button', key: 'cancel', className: 'dshlib-btn', onClick: close, disabled: submitting }, '取消'),
          h('button', {
            type: 'button', key: 'save', className: 'dshlib-btn dshlib-btn-primary',
            onClick: tab === 'upload' ? submitUpload : submitPaste,
            disabled: submitting || (tab === 'upload' ? validCount === 0 : !pasteText.trim()),
          }, submitting ? '保存中…' : (tab === 'upload' ? '保存到资料库' + (validCount ? ' (' + validCount + ')' : '') : '保存到资料库')),
        ],
      },
      h('div', { className: 'dshlib-segmented', role: 'tablist', 'aria-label': '添加方式' },
        h('button', { type: 'button', role: 'tab', id: 'dshlib-seg-upload', 'aria-controls': 'dshlib-add-pane', tabIndex: tab === 'upload' ? 0 : -1, 'aria-selected': tab === 'upload', className: 'dshlib-seg-btn' + (tab === 'upload' ? ' is-active' : ''), onClick: () => switchAddTab('upload'), onKeyDown: event => onSegKeyDown(event, 'upload') }, '上传文件'),
        h('button', { type: 'button', role: 'tab', id: 'dshlib-seg-paste', 'aria-controls': 'dshlib-add-pane', tabIndex: tab === 'paste' ? 0 : -1, 'aria-selected': tab === 'paste', className: 'dshlib-seg-btn' + (tab === 'paste' ? ' is-active' : ''), onClick: () => switchAddTab('paste'), onKeyDown: event => onSegKeyDown(event, 'paste') }, '粘贴文本')),
      tab === 'upload' ? h('div', { className: 'dshlib-add-pane', id: 'dshlib-add-pane', role: 'tabpanel', 'aria-labelledby': 'dshlib-seg-upload' },
        h('div', {
          className: 'dshlib-drop' + (dragOver ? ' is-over' : ''),
          role: 'button', tabIndex: 0, 'aria-label': '选择文件',
          onClick: () => inputRef.current && inputRef.current.click(),
          onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inputRef.current && inputRef.current.click(); } },
          onDragEnter: (event) => { event.preventDefault(); setDragOver(true); },
          onDragOver: (event) => { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; setDragOver(true); },
          onDragLeave: (event) => {
            event.preventDefault();
            if (event.currentTarget && event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
            setDragOver(false);
          },
          onDrop: (event) => { event.preventDefault(); setDragOver(false); acceptFiles(event.dataTransfer && event.dataTransfer.files); },
        },
        h('div', { className: 'dshlib-drop-icon' }, h(Icon, { name: 'upload', size: 23 })),
        h('div', { className: 'dshlib-drop-title' }, '点击选择，或把文件拖到这里'),
        h('div', { className: 'dshlib-drop-sub' }, '支持 Markdown、TXT、JSON、CSV、日志与常见代码文件，单个不超过 ' + (Math.floor(Number(maxBytes) / 1024 / 1024 * 10) / 10 || 2) + ' MiB')),
        h('input', {
          ref: inputRef, type: 'file', multiple: true, className: 'dshlib-hidden-input',
          tabIndex: -1, 'aria-hidden': 'true',
          accept: '.md,.markdown,.txt,.json,.jsonl,.csv,.tsv,.log,.yml,.yaml,.js,.mjs,.cjs,.jsx,.ts,.tsx,.py,.html,.htm,.xml,.css,.ini,.conf,.toml,.ps1,.bat,.cmd,.sh',
          onClick: (event) => event.stopPropagation(),
          onChange: (event) => { acceptFiles(event.target.files); event.target.value = ''; },
        }),
        files.length ? h('div', { className: 'dshlib-file-list' },
          files.map(file => h('div', { className: 'dshlib-file-row' + (file.error ? ' has-error' : ''), key: file.key },
            h('span', { className: 'dshlib-file-badge' }, file.error ? h(Icon, { name: 'info', size: 16 }) : h(Icon, { name: 'check', size: 16 })),
            h('span', { className: 'dshlib-file-info' },
              h('span', { className: 'dshlib-file-name' }, file.name),
              h('span', { className: 'dshlib-file-note' }, file.error || formatBytes(file.size))),
            h('button', { type: 'button', className: 'dshlib-icon-btn dshlib-file-remove', 'aria-label': '移除 ' + file.name, onClick: () => setFiles(previous => previous.filter(item => item.key !== file.key)) }, h(Icon, { name: 'close', size: 15 }))))) : null,
      ) : h('div', { className: 'dshlib-add-pane', id: 'dshlib-add-pane', role: 'tabpanel', 'aria-labelledby': 'dshlib-seg-paste' },
        h('label', { className: 'dshlib-field' }, h('span', { className: 'dshlib-field-label' }, '标题（可选）'),
          h('input', { className: 'dshlib-text-input', value: pasteTitle, maxLength: 200, placeholder: '未命名资料', onChange: (event) => { pasteRequestId.current = newRequestId(); setPasteTitle(event.target.value); } })),
        h('label', { className: 'dshlib-field' }, h('span', { className: 'dshlib-field-label' }, '正文'),
          h('textarea', { className: 'dshlib-textarea', value: pasteText, maxLength: 2 * 1024 * 1024, placeholder: '把要留存的文字粘贴到这里…', 'data-modal-autofocus': 'true', onChange: (event) => { pasteRequestId.current = newRequestId(); setPasteText(event.target.value); } }))),
      h('label', { className: 'dshlib-field dshlib-tags-field' }, h('span', { className: 'dshlib-field-label' }, '标签（可选）'),
        h('input', { className: 'dshlib-text-input', value: tagsText, placeholder: '用逗号分隔，例如：记忆, 偏好', onChange: (event) => setTagsText(event.target.value) })),
      error ? h('div', { className: 'dshlib-inline-error', role: 'alert' }, error) : null);
    }

    function ConfirmDialog({ title, message, confirmLabel, onConfirm, onClose, busy }) {
      return h(ModalFrame, {
        title, description: message, onClose: busy ? () => {} : onClose,
        footer: [
          h('button', { type: 'button', key: 'cancel', className: 'dshlib-btn', onClick: onClose, disabled: busy }, '取消'),
          h('button', { type: 'button', key: 'confirm', className: 'dshlib-btn dshlib-btn-danger', onClick: onConfirm, disabled: busy }, busy ? '处理中…' : confirmLabel),
        ],
      });
    }

    function SettingsDialog({ settings, onClose, onSaved, onRestored }) {
      const [loading, setLoading] = useState(true);
      const [loadError, setLoadError] = useState('');
      const [providers, setProviders] = useState([]);
      const [providerErrors, setProviderErrors] = useState([]);
      const [discoveringModels, setDiscoveringModels] = useState(false);
      const [aiEnabled, setAiEnabled] = useState(Boolean(settings && settings.ai && settings.ai.enabled));
      const [choice, setChoice] = useState(settings && settings.ai && settings.ai.provider && settings.ai.model ? settings.ai.provider + '::' + settings.ai.model : '');
      const [syncEnabled, setSyncEnabled] = useState(Boolean(settings && settings.sync && settings.sync.enabled));
      const [directory, setDirectory] = useState(settings && settings.sync && settings.sync.directory || '');
      const [passphrase, setPassphrase] = useState('');
      const [passphrase2, setPassphrase2] = useState('');
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [result, setResult] = useState('');
      const [confirmPull, setConfirmPull] = useState(false);
      const [syncState, setSyncState] = useState({ enabled: false, directory: '', snapshots: [], snapshotCount: 0 });
      const savedSyncEnabled = Boolean(settings && settings.sync && settings.sync.enabled);

      const refreshSyncStatus = useCallback(async () => {
        try {
          const data = await apiPost({ action: 'syncStatus' });
          setSyncState(data.sync || { enabled: false, directory: '', snapshots: [], snapshotCount: 0 });
        } catch (statusError) {
          setSyncState({ enabled: false, directory: '', snapshots: [], snapshotCount: 0, error: statusError.message || '无法读取同步状态' });
        }
      }, []);

      const discoverModels = useCallback(async () => {
        setDiscoveringModels(true);
        setProviderErrors([]);
        try {
          const data = await apiPost({ action: 'aiProviders' });
          setProviders(Array.isArray(data.aiProviders) ? data.aiProviders : []);
          setProviderErrors(Array.isArray(data.aiProviderErrors) ? data.aiProviderErrors : []);
        } catch (discoverFailure) {
          setProviderErrors([{ provider: '', message: discoverFailure.message || '模型列表不可用' }]);
        } finally {
          setDiscoveringModels(false);
        }
      }, []);

      useEffect(() => {
        let cancelled = false;
        (async () => {
          try {
            const data = await apiPost({ action: 'settingsGet' });
            if (cancelled) return;
            setProviders(Array.isArray(data.aiProviders) ? data.aiProviders : []);
            setProviderErrors(Array.isArray(data.aiProviderErrors) ? data.aiProviderErrors : []);
            const next = data.settings || DEFAULT_SETTINGS;
            setAiEnabled(Boolean(next.ai && next.ai.enabled));
            setChoice(next.ai && next.ai.provider && next.ai.model ? next.ai.provider + '::' + next.ai.model : '');
            setSyncEnabled(Boolean(next.sync && next.sync.enabled));
            setDirectory(next.sync && next.sync.directory || '');
            await refreshSyncStatus();
          } catch (loadFailure) {
            if (!cancelled) setLoadError(loadFailure.message || '读取隐私设置失败');
          } finally {
            if (!cancelled) setLoading(false);
          }
        })();
        return () => { cancelled = true; };
      }, [refreshSyncStatus]);

      const modelOptions = [];
      providers.forEach(provider => {
        (provider.models || []).forEach(model => {
          modelOptions.push({
            value: provider.id + '::' + model.id,
            label: (provider.name || provider.id) + ' · ' + (model.name || model.id) + (provider.localHint ? '（本地路由提示）' : ''),
          });
        });
      });
      if (choice && !modelOptions.some(option => option.value === choice)) {
        modelOptions.unshift({ value: choice, label: choice.replace('::', ' · ') + '（当前已保存的路由）' });
      }

      const saveSettings = async () => {
        if (busy) return;
        setError(''); setResult(''); setConfirmPull(false);
        if (aiEnabled && !choice) { setError('请选择一个可用的 AI 模型路由，或关闭 AI 辅助。'); return; }
        if (syncEnabled && !directory.trim()) { setError('启用备份前，请填写一个已经存在的同步文件夹。'); return; }
        let provider = '', model = '';
        if (choice) {
          const separator = choice.indexOf('::');
          if (separator > 0) { provider = choice.slice(0, separator); model = choice.slice(separator + 2); }
        }
        setBusy('save');
        try {
          const data = await apiPost({
            action: 'settingsUpdate',
            ai: { enabled: aiEnabled, provider, model },
            sync: { enabled: syncEnabled, directory: directory.trim() },
          });
          if (onSaved) onSaved(data.settings);
          setDirectory(data.settings.sync.directory || directory.trim());
          setResult('设置已保存。模式变更立即生效。');
          await refreshSyncStatus();
        } catch (saveFailure) {
          setError(saveFailure.message || '保存设置失败');
        } finally {
          setBusy('');
        }
      };

      const pushEncrypted = async () => {
        if (busy) return;
        setError(''); setResult(''); setConfirmPull(false);
        if (!savedSyncEnabled) { setError('请先启用并保存备份文件夹。'); return; }
        if (passphrase.length < 8) { setError('同步口令至少需要 8 个字符。'); return; }
        if (passphrase !== passphrase2) { setError('两次输入的同步口令不一致。'); return; }
        setBusy('push');
        try {
          const data = await apiPost({ action: 'syncPush', passphrase });
          setResult('已备份到同步文件夹：' + data.snapshot.name + '（已用口令加密，' + formatBytes(data.snapshot.bytes) + '，' + data.itemCount + ' 篇）。');
          setPassphrase(''); setPassphrase2('');
          await refreshSyncStatus();
        } catch (pushFailure) {
          setError(pushFailure.message || '备份失败');
        } finally {
          setBusy('');
        }
      };

      const beginPull = () => {
        if (busy) return;
        setError(''); setResult('');
        if (!savedSyncEnabled) { setError('请先启用并保存备份文件夹。'); return; }
        if (passphrase.length < 8) { setError('输入同步口令后才能恢复。'); return; }
        setConfirmPull(true);
      };

      const confirmPullNow = async () => {
        if (busy) return;
        setBusy('pull'); setError('');
        try {
          const data = await apiPost({ action: 'syncPull', passphrase, confirmReplace: true });
          setConfirmPull(false);
          setResult('已从最新备份恢复 ' + data.itemCount + ' 篇资料；恢复前已加密保存本机回滚副本：' + (data.rollback && data.rollback.name || '回滚快照') + '。');
          setPassphrase(''); setPassphrase2('');
          await refreshSyncStatus();
          if (onRestored) await onRestored(data);
        } catch (pullFailure) {
          setConfirmPull(false);
          setError(pullFailure.message || '恢复备份失败');
        } finally {
          setBusy('');
        }
      };

      let body;
      if (loading) {
        body = h('div', { className: 'dshlib-settings-loading', role: 'status' }, '正在读取隐私设置与可用模型路由…');
      } else if (loadError) {
        body = h('div', { className: 'dshlib-inline-error', role: 'alert' }, loadError);
      } else {
        body = h('div', { className: 'dshlib-settings' },
          h('div', { className: 'dshlib-settings-note' },
            h(Icon, { name: 'shield', size: 18 }),
            h('div', null,
              h('strong', null, '默认本地私密'),
              h('span', null, '不开启下面的选项时，插件不调用任何模型，只做本机存储与原文检索。'))),
          h('section', { className: 'dshlib-setting-section' },
            h('label', { className: 'dshlib-setting-toggle' },
              h('input', { type: 'checkbox', 'data-setting': 'ai-enabled', checked: aiEnabled, disabled: Boolean(busy), onChange: event => {
                const checked = event.target.checked;
                setAiEnabled(checked); setResult('');
                if (checked && !providers.some(provider => Array.isArray(provider.models) && provider.models.length)) discoverModels();
              } }),
              h('span', { className: 'dshlib-setting-copy' },
                h('span', { className: 'dshlib-setting-title' }, h(Icon, { name: 'sparkles', size: 17 }), ' AI 问答与摘要'),
                h('span', { className: 'dshlib-setting-desc' }, '默认关闭。开启后，只有你点击 AI 问答或 AI 摘要时，才会通过 DSH 已配置的模型路由发送问题与检索片段（摘要最多 12000 字）；不发送整库、标签或无关资料。模型失败自动回退到本地原文。'))),
            aiEnabled ? h('label', { className: 'dshlib-field dshlib-setting-field' },
              h('span', { className: 'dshlib-field-label' }, '模型路由'),
              discoveringModels ? h('div', { className: 'dshlib-setting-hint', role: 'status' }, '正在读取可用模型路由…')
              : modelOptions.length ? h('select', { className: 'dshlib-text-input dshlib-select', 'data-setting': 'ai-route', value: choice, disabled: Boolean(busy), 'data-modal-autofocus': 'true', onChange: event => { setChoice(event.target.value); setResult(''); } },
                h('option', { value: '' }, '请选择提供方与模型'),
                modelOptions.map(option => h('option', { key: option.value, value: option.value }, option.label))) : h('div', { className: 'dshlib-inline-error', role: 'alert' }, 'DSH 当前没有可用模型路由。请先在 DSH 中配置模型，或保持此选项关闭。'),
              h('span', { className: 'dshlib-setting-hint' }, '模型凭证由 DSH 管理，插件不读取、不保存。标注“本地路由提示”仅按路由名称判断，实际端点以 DSH 配置为准。'),
              providerErrors.length ? h('span', { className: 'dshlib-setting-hint' }, '部分模型路由的列表不可用：' + providerErrors.map(item => item.provider || '未知路由').join('、')) : null) : null),
          h('section', { className: 'dshlib-setting-section' },
            h('label', { className: 'dshlib-setting-toggle' },
              h('input', { type: 'checkbox', 'data-setting': 'sync-enabled', checked: syncEnabled, disabled: Boolean(busy), onChange: event => { setSyncEnabled(event.target.checked); setConfirmPull(false); setResult(''); } }),
              h('span', { className: 'dshlib-setting-copy' },
                h('span', { className: 'dshlib-setting-title' }, h(Icon, { name: 'lock', size: 17 }), ' 口令加密备份到同步文件夹'),
                h('span', { className: 'dshlib-setting-desc' }, '插件自身不联网，只把用口令加密的文件放进你指定的同步文件夹，由已有的 OneDrive / Google Drive / 坚果云 / Syncthing 等客户端负责传输。口令不保存；每次手动备份或恢复，不做自动合并。'))),
            syncEnabled ? h('label', { className: 'dshlib-field dshlib-setting-field' },
              h('span', { className: 'dshlib-field-label' }, '已存在的同步文件夹（绝对路径）'),
              h('input', { className: 'dshlib-text-input', 'data-setting': 'sync-directory', value: directory, maxLength: 1024, placeholder: '例如 F:\\DSH-Library-Sync', disabled: Boolean(busy), onChange: event => { setDirectory(event.target.value); setResult(''); } }),
              h('span', { className: 'dshlib-setting-hint' }, '同步客户端只能看到加密文件和时间戳。此目录不能与资料库数据目录或插件状态目录重叠，建议只在可信的私有云盘中使用。')) : null),
          h('div', { className: 'dshlib-settings-actions' },
            h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-primary', 'data-setting-action': 'save', disabled: Boolean(busy), onClick: saveSettings }, busy === 'save' ? '正在保存…' : '保存设置')),
          error ? h('div', { className: 'dshlib-inline-error', role: 'alert' }, error) : null,
          result ? h('div', { className: 'dshlib-setting-ok', role: 'status' }, result) : null,
          h('section', { className: 'dshlib-setting-section dshlib-sync-ops' },
            h('div', { className: 'dshlib-setting-title' }, h(Icon, { name: 'cloud', size: 17 }), ' 备份与恢复'),
            h('span', { className: 'dshlib-setting-hint' }, savedSyncEnabled ? '已保存同步目录：' + (settings.sync.directory || '') : '请先启用同步、填写目录并点击「保存设置」，再执行推送或恢复。'),
            savedSyncEnabled && syncState.error ? h('div', { className: 'dshlib-inline-error', role: 'alert' }, syncState.error) : null,
            savedSyncEnabled && !syncState.error ? h('span', { className: 'dshlib-setting-hint' }, '目录中现有 ' + String(syncState.snapshotCount || 0) + ' 个备份文件' + (syncState.snapshots && syncState.snapshots[0] ? '，最新：' + syncState.snapshots[0].name : '。')) : null,
            h('div', { className: 'dshlib-settings-pass' },
              h('label', { className: 'dshlib-field' }, h('span', { className: 'dshlib-field-label' }, '同步口令（至少 8 个字符，不保存）'),
                h('input', { className: 'dshlib-text-input', 'data-setting': 'passphrase', type: 'password', autoComplete: 'new-password', value: passphrase, disabled: Boolean(busy) || !savedSyncEnabled, onChange: event => { setPassphrase(event.target.value); setConfirmPull(false); } })),
              h('label', { className: 'dshlib-field' }, h('span', { className: 'dshlib-field-label' }, '再输一次（仅推送前核对）'),
                h('input', { className: 'dshlib-text-input', 'data-setting': 'passphrase2', type: 'password', autoComplete: 'new-password', value: passphrase2, disabled: Boolean(busy) || !savedSyncEnabled, onChange: event => setPassphrase2(event.target.value) }))),
            h('div', { className: 'dshlib-settings-actions' },
              h('button', { type: 'button', className: 'dshlib-btn', 'data-setting-action': 'push', disabled: Boolean(busy) || !savedSyncEnabled, onClick: pushEncrypted }, busy === 'push' ? '正在加密备份…' : '备份到同步文件夹'),
              h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-danger-ghost', 'data-setting-action': 'pull', disabled: Boolean(busy) || !savedSyncEnabled, onClick: beginPull }, busy === 'pull' ? '正在恢复…' : '从最新备份恢复')),
            confirmPull ? h('div', { className: 'dshlib-settings-confirm', role: 'alert' },
              h('strong', null, '确认恢复并替换本机资料库？'),
              h('p', null, '将用同步文件夹里最新的备份替换当前本机资料库。恢复前会先加密保存当前资料为回滚副本，但当前资料仍会被替换。请确认口令正确。'),
              h('div', { className: 'dshlib-settings-actions' },
                h('button', { type: 'button', className: 'dshlib-btn', 'data-setting-action': 'cancel-pull', disabled: busy === 'pull', onClick: () => setConfirmPull(false) }, '取消'),
                h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-danger', 'data-setting-action': 'confirm-pull', disabled: busy === 'pull', onClick: confirmPullNow }, busy === 'pull' ? '正在解密并恢复…' : '确认恢复并替换本机资料'))) : null));
      }

      return h(ModalFrame, {
        title: '隐私与同步',
        description: '选择本地私密、AI 辅助和口令加密备份；默认不联网处理资料。',
        onClose: busy ? () => {} : onClose,
        footer: [h('button', { type: 'button', key: 'close', className: 'dshlib-btn', onClick: onClose, disabled: Boolean(busy) }, '关闭')],
      }, body);
    }

    function InfoDialog({ counts, revision, storageLabel, settings, onClose }) {
      const ai = settings && settings.ai || DEFAULT_SETTINGS.ai;
      const sync = settings && settings.sync || DEFAULT_SETTINGS.sync;
      return h(ModalFrame, {
        title: '资料库信息',
        description: '本地优先的资料与记忆文件库；AI 与同步由你在「隐私与同步」中显式开启。',
        onClose,
        footer: [h('button', { type: 'button', key: 'ok', className: 'dshlib-btn dshlib-btn-primary', onClick: onClose }, '知道了')],
      }, h('div', { className: 'dshlib-info-grid' },
        h('div', { className: 'dshlib-info-card' }, h('span', { className: 'dshlib-info-num' }, String(counts.all)), h('span', { className: 'dshlib-info-label' }, '全部资料')),
        h('div', { className: 'dshlib-info-card' }, h('span', { className: 'dshlib-info-num' }, String(counts.recommended)), h('span', { className: 'dshlib-info-label' }, '推荐')),
        h('div', { className: 'dshlib-info-card' }, h('span', { className: 'dshlib-info-num' }, String(counts.favorites)), h('span', { className: 'dshlib-info-label' }, '收藏')),
      ), h('dl', { className: 'dshlib-info-list' },
        h('div', null, h('dt', null, '存储位置'), h('dd', null, storageLabel || '本机资料目录')),
        h('div', null, h('dt', null, '当前版本'), h('dd', null, 'revision ' + String(revision || 0))),
        h('div', null, h('dt', null, '隐私模式'), h('dd', null, ai.enabled ? 'AI 辅助已开启（' + ai.provider + ' · ' + ai.model + '）；仅点击时发送检索片段或截断正文' : '本地私密（默认）：不调用模型')),
        h('div', null, h('dt', null, '加密备份'), h('dd', null, sync.enabled ? '已配置：' + sync.directory + '（手动备份/恢复）' : '未启用')),
        h('div', null, h('dt', null, '检索方式'), h('dd', null, '始终使用本地关键词排序 + 中文二元组；不会把检索本身发到网络')),
        h('div', null, h('dt', null, '摘要与问答'), h('dd', null, ai.enabled ? 'AI 开启时生成带引用的回答/摘要并保存为独立的 AI 摘要；失败回退到本地原文摘录' : '默认只摘录原文句子或返回带出处的片段，不生成答案')),
        h('div', null, h('dt', null, 'Agent 工具'), h('dd', null, 'library_search · library_read · library_add · library_ask')),
      ));
    }

    function EmptyState({ kind, onClear, subtitle: customSubtitle }) {
      let icon = 'archive';
      let title = '添加文件';
      let subtitle = '就你的文件进行提问、获取摘要等更多操作。';
      if (kind === 'favorites') {
        icon = 'bookmark';
        title = '保存你的收藏';
        subtitle = '添加到收藏夹的项目会显示在此处。';
      } else if (kind === 'search') {
        icon = 'search';
        title = '没有找到匹配内容';
        subtitle = '换个关键词，或添加新的资料文件。';
      }
      if (typeof customSubtitle === 'string' && customSubtitle) subtitle = customSubtitle;
      return h('div', { className: 'dshlib-empty' },
        h('div', { className: 'dshlib-empty-icon' }, h(Icon, { name: icon, size: 27 })),
        h('h2', { className: 'dshlib-empty-title' }, title),
        h('p', { className: 'dshlib-empty-sub' }, subtitle),
        kind === 'search' && onClear ? h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-soft', onClick: onClear }, '清除搜索') : null);
    }

    function SkeletonGrid({ count = 4, label = '正在加载资料…' }) {
      return h('div', { role: 'status', 'aria-live': 'polite' },
        h('span', { className: 'dshlib-sr-only' }, label),
        h('div', { className: 'dshlib-grid', 'aria-hidden': 'true' },
          Array.from({ length: count }).map((_, index) => h('div', { className: 'dshlib-skeleton-card', key: index },
            h('div', { className: 'dshlib-skeleton-line w60' }),
            h('div', { className: 'dshlib-skeleton-line w90' }),
            h('div', { className: 'dshlib-skeleton-line w80' }),
            h('div', { className: 'dshlib-skeleton-line w40' })))));
    }

    function ErrorBlock({ message, onRetry }) {
      return h('div', { className: 'dshlib-error-block', role: 'alert' },
        h('div', { className: 'dshlib-error-icon' }, h(Icon, { name: 'info', size: 24 })),
        h('h2', { className: 'dshlib-error-title' }, '资料库暂时没有响应'),
        h('p', { className: 'dshlib-error-sub' }, message || '请稍后重试。'),
        onRetry ? h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-primary', onClick: onRetry }, '重试') : null);
    }

    function LibraryCard({ item, onOpen, onToggleFavorite, busy }) {
      const tags = Array.isArray(item.tags) ? item.tags : [];
      return h('article', { className: 'dshlib-card' },
        h('button', { type: 'button', className: 'dshlib-card-main', 'data-lib-card-id': item.id, onClick: () => onOpen(item), 'aria-label': '打开 ' + item.title },
          h('span', { className: 'dshlib-card-title' }, item.title),
          h('span', { className: 'dshlib-card-summary' }, item.summary || '暂无摘要'),
          tags.length ? h('span', { className: 'dshlib-card-tags' },
            tags.slice(0, 3).map(tag => h('span', { className: 'dshlib-tag', key: tag }, tag)),
            tags.length > 3 ? h('span', { className: 'dshlib-tag dshlib-tag-muted' }, '+' + (tags.length - 3)) : null) : null,
          h('span', { className: 'dshlib-card-foot' },
            h('span', { className: 'dshlib-card-source' }, item.source.label),
            h('span', { className: 'dshlib-meta-dot' }, '·'),
            h('span', null, formatDate(item.updatedAt)),
            h('span', { className: 'dshlib-meta-dot' }, '·'),
            h('span', null, formatBytes(item.bytes)))),
        h('button', {
          type: 'button',
          className: 'dshlib-card-star' + (item.favorite ? ' is-active' : ''),
          'aria-pressed': Boolean(item.favorite),
          'aria-label': (item.favorite ? '取消收藏 ' : '收藏 ') + item.title,
          disabled: busy === 'fav:' + item.id,
          onClick: (event) => { event.stopPropagation(); onToggleFavorite(item); },
        }, h(Icon, { name: 'bookmark', filled: Boolean(item.favorite), size: 18 })));
    }

    function LibraryPanel(props) {
      const goConversation = props && typeof props.goConversation === 'function' ? props.goConversation : () => {};
      const [library, setLibrary] = useState({
        status: 'loading', error: '', revision: 0, updatedAt: null,
        counts: { all: 0, recommended: 0, favorites: 0 }, items: [], limits: { maxContentBytes: 2 * 1024 * 1024 }, storageLabel: '',
        settings: DEFAULT_SETTINGS,
      });
      const [tab, setTab] = useState(uiState.tab);
      const [query, setQuery] = useState(uiState.query);
      const [mode, setMode] = useState(uiState.mode);
      const [selectedId, setSelectedId] = useState(uiState.selectedId);
      const [selectedPassage, setSelectedPassage] = useState(uiState.selectedPassage);
      const [searchState, setSearchState] = useState({ status: 'idle', items: [], matchedCount: 0, total: 0, error: '' });
      const [askState, setAskState] = useState({ status: 'idle', query: '', data: null, error: '' });
      const [detail, setDetail] = useState({ status: 'idle', item: null, error: '' });
      const [menuOpen, setMenuOpen] = useState(false);
      const [addOpen, setAddOpen] = useState(false);
      const [deleteOpen, setDeleteOpen] = useState(false);
      const [infoOpen, setInfoOpen] = useState(false);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [notice, setNotice] = useState('');
      const [busy, setBusy] = useState('');
      const [searchNonce, setSearchNonce] = useState(0);
      const [detailNonce, setDetailNonce] = useState(0);
      const searchSeq = useRef(0);
      const askSeq = useRef(0);
      const loadSeq = useRef(0);
      const lastDetailIdRef = useRef(null);
      const noticeTimer = useRef(null);
      const mainRef = useRef(null);
      const queryRef = useRef(null);
      const tabRefs = useRef({});
      const menuRef = useRef(null);
      const menuTriggerRef = useRef(null);
      const detailTitleRef = useRef(null);
      const markRef = useRef(null);
      const focusedDetailIdRef = useRef(null);
      const previousSelectedRef = useRef(null);
      const aiSettings = library.settings && library.settings.ai || DEFAULT_SETTINGS.ai;
      const aiReady = Boolean(aiSettings.enabled);
      const aiRouteLabel = aiReady ? aiSettings.provider + ' · ' + aiSettings.model : '';

      useEffect(() => { uiState.tab = tab; }, [tab]);
      useEffect(() => { uiState.query = query; }, [query]);
      useEffect(() => { uiState.mode = mode; }, [mode]);
      useEffect(() => { uiState.selectedId = selectedId; }, [selectedId]);
      useEffect(() => { uiState.selectedPassage = selectedPassage; }, [selectedPassage]);

      const showNotice = useCallback((message, ms = 3600) => {
        setNotice(message);
        if (noticeTimer.current) clearTimeout(noticeTimer.current);
        noticeTimer.current = setTimeout(() => setNotice(''), ms);
      }, []);
      useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);

      useEffect(() => {
        if (!menuOpen) return undefined;
        const menu = menuRef.current;
        const items = () => menu ? Array.from(menu.querySelectorAll('[role="menuitem"]:not([disabled])')) : [];
        const first = items()[0];
        if (first) setTimeout(() => { try { first.focus(); } catch { /* ignore */ } }, 0);
        const onKeyDown = (event) => {
          const list = items();
          if (!list.length) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setMenuOpen(false);
            const trigger = menuTriggerRef.current;
            if (trigger) setTimeout(() => { try { trigger.focus(); } catch { /* ignore */ } }, 0);
            return;
          }
          if (!menu || !menu.contains(document.activeElement)) return;
          const index = list.indexOf(document.activeElement);
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            list[(index + 1) % list.length].focus();
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            list[(index - 1 + list.length) % list.length].focus();
          } else if (event.key === 'Home') {
            event.preventDefault();
            list[0].focus();
          } else if (event.key === 'End') {
            event.preventDefault();
            list[list.length - 1].focus();
          }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [menuOpen]);

      const loadLibrary = useCallback(async () => {
        const seq = ++loadSeq.current;
        setLibrary(previous => ({ ...previous, status: previous.items.length ? 'refreshing' : 'loading', error: '' }));
        try {
          const data = await apiGet();
          if (seq !== loadSeq.current) return;
          setLibrary({
            status: 'ready', error: '', revision: data.revision || 0, updatedAt: data.updatedAt || null,
            counts: data.counts || { all: 0, recommended: 0, favorites: 0 }, items: Array.isArray(data.items) ? data.items : [],
            limits: data.limits || { maxContentBytes: 2 * 1024 * 1024 },
            storageLabel: data.storageLabel || '',
            settings: data.settings || DEFAULT_SETTINGS,
          });
        } catch (error) {
          if (seq !== loadSeq.current) return;
          setLibrary(previous => ({ ...previous, status: previous.items.length ? 'ready' : 'error', error: error.message || '加载资料库失败' }));
        }
      }, []);

      useEffect(() => { loadLibrary(); }, [loadLibrary]);

      useEffect(() => {
        if (!selectedId) {
          lastDetailIdRef.current = null;
          setDetail({ status: 'idle', item: null, error: '' });
          return undefined;
        }
        let cancelled = false;
        setDetail(previous => previous.item && previous.item.id === selectedId
          ? { ...previous, status: 'refreshing', error: '' }
          : { status: 'loading', item: null, error: '' });
        apiGet({ id: selectedId }).then(data => {
          if (!cancelled) setDetail({ status: 'ready', item: data.item, error: '' });
        }).catch(error => {
          if (!cancelled) setDetail({ status: 'error', item: null, error: error.message || '读取资料失败' });
        });
        if (lastDetailIdRef.current !== selectedId) {
          lastDetailIdRef.current = selectedId;
          if (mainRef.current) mainRef.current.scrollTop = 0;
        }
        return () => { cancelled = true; };
      }, [selectedId, library.revision, detailNonce]);

      useEffect(() => {
        const previous = previousSelectedRef.current;
        previousSelectedRef.current = selectedId;
        if (selectedId) {
          if (detail.item && focusedDetailIdRef.current !== selectedId) {
            focusedDetailIdRef.current = selectedId;
            setTimeout(() => { try { detailTitleRef.current?.focus({ preventScroll: true }); } catch { /* ignore */ } }, 0);
          }
          if (selectedPassage && markRef.current) {
            setTimeout(() => { try { markRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ } }, 80);
          }
        } else if (previous) {
          focusedDetailIdRef.current = null;
          setTimeout(() => {
            try {
              const escaped = String(previous).replace(/["\\]/g, '\\$&');
              const target = document.querySelector('[data-lib-card-id="' + escaped + '"]');
              if (target) target.focus();
            } catch { /* ignore */ }
          }, 0);
        }
      }, [selectedId, detail.item, detail.status, selectedPassage]);

      useEffect(() => {
        if (mode !== 'search' || !query.trim() || selectedId) {
          searchSeq.current += 1;
          setSearchState({ status: 'idle', items: [], matchedCount: 0, total: 0, error: '' });
          return undefined;
        }
        const seq = ++searchSeq.current;
        const q = query.trim();
        setSearchState(previous => ({ ...previous, status: 'loading', error: '', items: [] }));
        const timer = setTimeout(async () => {
          try {
            const data = await apiPost({ action: 'search', query: q, scope: tab, limit: 100 });
            if (seq !== searchSeq.current) return;
            setSearchState({ status: 'ready', items: data.items || [], matchedCount: data.matchedCount || 0, total: data.total || 0, error: '' });
          } catch (error) {
            if (seq !== searchSeq.current) return;
            setSearchState({ status: 'error', items: [], matchedCount: 0, total: 0, error: error.message || '搜索失败' });
          }
        }, 180);
        return () => clearTimeout(timer);
      }, [query, tab, mode, selectedId, library.revision, searchNonce]);

      const changeTab = useCallback((nextTab) => {
        setTab(nextTab);
        setMenuOpen(false);
        askSeq.current += 1;
        if (mode === 'ask') {
          setMode('search');
          setAskState({ status: 'idle', query: '', data: null, error: '' });
        }
        if (selectedId) { setSelectedId(null); setSelectedPassage(null); }
      }, [mode, selectedId]);

      const onTabKeyDown = (event, currentTab) => {
        const index = TABS.findIndex(item => item.id === currentTab);
        let nextIndex = index;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = TABS.length - 1;
        else return;
        event.preventDefault();
        const nextTab = TABS[nextIndex].id;
        changeTab(nextTab);
        const target = tabRefs.current[nextTab];
        if (target && target.focus) setTimeout(() => target.focus(), 0);
      };

      const submitAsk = useCallback(async (overrideQuestion) => {
        const q = (typeof overrideQuestion === 'string' ? overrideQuestion : query).trim();
        if (!q) { showNotice('请输入要检索的问题'); return; }
        if (typeof overrideQuestion === 'string') setQuery(overrideQuestion);
        setMode('ask');
        const seq = ++askSeq.current;
        setAskState({ status: 'loading', query: q, data: null, error: '' });
        try {
          let data;
          try {
            data = await apiPost({ action: aiReady ? 'aiAsk' : 'ask', query: q, scope: tab, limit: 5 });
          } catch (requestError) {
            // Settings may have been changed elsewhere; only an explicit
            // ai_disabled response is safe to fall back to local retrieval.
            if (aiReady && requestError.code === 'ai_disabled') data = await apiPost({ action: 'ask', query: q, scope: tab, limit: 5 });
            else throw requestError;
          }
          if (seq !== askSeq.current) return;
          setAskState({ status: 'ready', query: q, data, error: '' });
        } catch (error) {
          if (seq !== askSeq.current) return;
          setAskState({ status: 'error', query: q, data: null, error: error.message || '检索失败' });
        }
      }, [query, tab, showNotice, aiReady]);

      const toggleMode = useCallback(() => {
        setMenuOpen(false);
        askSeq.current += 1;
        setAskState({ status: 'idle', query: '', data: null, error: '' });
        setMode(mode === 'ask' ? 'search' : 'ask');
      }, [mode]);

      const toggleFavorite = useCallback(async (item) => {
        if (!item || busy) return;
        setBusy('fav:' + item.id);
        try {
          await apiPost({ action: 'favorite', id: item.id, favorite: !item.favorite, expectedRevision: library.revision });
          await loadLibrary();
          showNotice(item.favorite ? '已取消收藏' : '已加入收藏');
        } catch (error) {
          if (error.code === 'revision_conflict') {
            await loadLibrary();
            showNotice('资料库已在别处更新，已为你刷新');
          } else {
            showNotice(error.message || '操作失败');
          }
        } finally {
          setBusy('');
        }
      }, [busy, library.revision, loadLibrary, showNotice]);

      const openDetail = useCallback((item, passage) => {
        setSelectedId(item.id);
        setSelectedPassage(passage || null);
        setMenuOpen(false);
      }, []);

      const backFromDetail = useCallback(() => {
        setSelectedId(null);
        setSelectedPassage(null);
      }, []);

      const handleBack = useCallback(() => {
        if (selectedId) backFromDetail();
        else goConversation();
      }, [selectedId, backFromDetail, goConversation]);

      const clearQuery = useCallback(() => {
        askSeq.current += 1;
        setQuery('');
        setAskState({ status: 'idle', query: '', data: null, error: '' });
        setMode('search');
        if (queryRef.current && queryRef.current.focus) queryRef.current.focus();
      }, []);

      const rescanMemory = useCallback(async () => {
        if (busy) return;
        setMenuOpen(false);
        setBusy('rescan');
        try {
          const result = await apiPost({ action: 'rescan' });
          await loadLibrary();
          const failed = Array.isArray(result.failed) ? result.failed.length : 0;
          const message = '记忆已同步：新增 ' + result.imported.length + ' · 更新 ' + result.updated.length + ' · 未变 ' + result.unchanged.length
            + (result.missing.length ? ' · 缺失 ' + result.missing.length : '')
            + (failed ? ' · 失败 ' + failed : '');
          showNotice(message, failed ? 6500 : 3600);
        } catch (error) {
          showNotice(error.message || '同步记忆失败');
        } finally {
          setBusy('');
        }
      }, [busy, loadLibrary, showNotice]);

      const deleteCurrent = useCallback(async () => {
        if (!detail.item || busy) return;
        setBusy('delete');
        try {
          await apiPost({ action: 'delete', id: detail.item.id, expectedRevision: library.revision });
          setDeleteOpen(false);
          setSelectedId(null);
          setSelectedPassage(null);
          await loadLibrary();
          showNotice('已删除资料');
        } catch (error) {
          setDeleteOpen(false);
          if (error.code === 'revision_conflict') {
            await loadLibrary();
            showNotice('资料库已在别处更新，已为你刷新');
          } else if (error.code === 'not_found') {
            setSelectedId(null);
            setSelectedPassage(null);
            await loadLibrary();
            showNotice('资料已不存在，已刷新列表');
          } else {
            showNotice(error.message || '删除失败');
          }
        } finally {
          setBusy('');
        }
      }, [detail.item, busy, library.revision, loadLibrary, showNotice]);

      const copyCurrent = useCallback(async () => {
        if (!detail.item) return;
        try {
          if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
          await navigator.clipboard.writeText(detail.item.content);
          showNotice('已复制正文');
        } catch {
          showNotice('复制失败，请打开资料后手动选择文本');
        }
      }, [detail.item, showNotice]);

      const generateAiSummary = useCallback(async () => {
        if (!detail.item || busy) return;
        setBusy('ai-summary');
        try {
          const data = await apiPost({ action: 'aiSummarize', id: detail.item.id });
          await loadLibrary();
          setDetailNonce(value => value + 1);
          showNotice(data.note || (data.aiUsed ? 'AI 摘要已生成' : 'AI 暂不可用，保留原文摘要'), data.aiUsed ? 4200 : 5200);
        } catch (error) {
          showNotice(error.message || 'AI 摘要失败', 4800);
        } finally {
          setBusy('');
        }
      }, [detail.item, busy, loadLibrary, showNotice]);

      const renderAsk = () => {
        if (askState.status === 'idle') {
          return h('div', { className: 'dshlib-ask-intro' },
            h('div', { className: 'dshlib-empty-icon' }, h(Icon, { name: 'sparkles', size: 26 })),
            h('h2', { className: 'dshlib-ask-title' }, '向资料库提问'),
            h('p', { className: 'dshlib-ask-sub' }, aiReady
              ? 'AI 辅助已开启（' + aiRouteLabel + '）：先在本机检索相关片段，只把问题与命中片段发给模型，不发送整库；模型失败自动回退原文。'
              : '输入问题后按回车，从资料中找出相关原文片段并标注出处。当前为本地私密模式，仅在本机检索，不调用模型生成答案。'),
            h('div', { className: 'dshlib-sample-list' }, SAMPLE_QUESTIONS.map(question =>
              h('button', { type: 'button', key: question, className: 'dshlib-sample', onClick: () => submitAsk(question) }, question))));
        }
        if (askState.status === 'loading') {
          return h('div', { className: 'dshlib-ask-loading' },
            h('div', { className: 'dshlib-ask-loading-title' }, aiReady ? '正在本地检索并请求模型…' : '正在本地检索原文…'),
            h(SkeletonGrid, { count: 2, label: aiReady ? '正在本地检索并请求模型…' : '正在本地检索原文…' }));
        }
        if (askState.status === 'error') {
          return h(ErrorBlock, { message: askState.error, onRetry: () => submitAsk(askState.query) });
        }
        if (askState.status === 'ready') {
          const data = askState.data;
          if (!data || !data.matched || !data.passages || !data.passages.length) {
            return h(EmptyState, {
              kind: 'search', onClear: clearQuery,
              subtitle: tab === 'all' ? undefined : '当前只在「' + (tab === 'favorites' ? '收藏' : '推荐') + '」范围内检索，切换到「全部」可查全库。',
            });
          }
          const docCount = new Set(data.passages.map(passage => passage.id)).size;
          const aiAnswer = data.mode === 'ai' && data.answer
            ? h('div', { className: 'dshlib-ai-answer' },
                h('div', { className: 'dshlib-caption' }, h(Icon, { name: 'sparkles', size: 16 }), 'AI 回答 · ' + data.provider + ' · ' + data.model),
                h('div', { className: 'dshlib-ai-answer-text' }, data.answer),
                h('div', { className: 'dshlib-ai-disclaimer' }, '模型生成内容，可能有误；请以下方编号对应的原文核对。'))
            : null;
          const resultTitle = data.mode === 'ai'
            ? 'AI 基于 ' + data.passages.length + ' 段原文生成回答'
            : data.mode === 'extractive-fallback' ? 'AI 暂不可用，已回退到原文片段' : '找到 ' + data.passages.length + ' 段相关原文';
          return h('div', { className: 'dshlib-ask-results' },
            h('div', { className: 'dshlib-ask-summary' },
              h('h2', { className: 'dshlib-results-title' }, resultTitle),
              h('p', { className: 'dshlib-results-sub' }, '来自 ' + docCount + ' 篇资料 · 范围：' + (tab === 'favorites' ? '收藏' : tab === 'recommended' ? '推荐' : '全部') + ' · ' + (data.note || '仅返回原文片段'))),
            aiAnswer,
            data.passages.map((passage, index) => h('article', { className: 'dshlib-passage', key: passage.id + ':' + index + ':' + passage.start },
              h('div', { className: 'dshlib-passage-num', 'aria-hidden': 'true' }, String(index + 1)),
              h('div', { className: 'dshlib-passage-body' },
                h('div', { className: 'dshlib-passage-meta' },
                  h('button', { type: 'button', className: 'dshlib-link', onClick: () => openDetail({ id: passage.id, title: passage.title }, passage) }, passage.title),
                  passage.heading ? h('span', { className: 'dshlib-passage-heading' }, passage.heading) : null),
                h('p', { className: 'dshlib-passage-text' }, passage.excerpt),
                h('button', { type: 'button', className: 'dshlib-link dshlib-passage-open', onClick: () => openDetail({ id: passage.id, title: passage.title }, passage) }, '查看原文', h(Icon, { name: 'chevronRight', size: 15 }))))));
        }
        return null;
      };

      const renderDetail = () => {
        if ((detail.status === 'loading' || detail.status === 'idle') && !detail.item) {
          return h('div', { className: 'dshlib-detail' },
            h('div', { className: 'dshlib-skeleton-line w40' }),
            h('div', { className: 'dshlib-skeleton-line w80 dshlib-skeleton-big' }),
            h('div', { className: 'dshlib-skeleton-line w90' }),
            h('div', { className: 'dshlib-skeleton-line w90' }));
        }
        if (detail.status === 'error' && !detail.item) {
          return h(ErrorBlock, { message: detail.error, onRetry: () => setDetailNonce(value => value + 1) });
        }
        const item = detail.item;
        const tags = Array.isArray(item.tags) ? item.tags : [];
        let documentBody = item.content;
        if (selectedPassage && selectedPassage.excerpt) {
          const at = item.content.indexOf(selectedPassage.excerpt);
          if (at >= 0) {
            documentBody = [
              item.content.slice(0, at),
              h('mark', { key: 'matched-passage', ref: markRef, className: 'dshlib-doc-mark' }, selectedPassage.excerpt),
              item.content.slice(at + selectedPassage.excerpt.length),
            ];
          }
        }
        return h('article', { className: 'dshlib-detail' },
          h('div', { className: 'dshlib-detail-kicker' },
            h('span', null, item.source.label),
            h('span', { className: 'dshlib-meta-dot' }, '·'),
            h('span', null, formatDate(item.updatedAt)),
            h('span', { className: 'dshlib-meta-dot' }, '·'),
            h('span', null, formatBytes(item.bytes))),
          h('h1', { className: 'dshlib-detail-title', ref: detailTitleRef, tabIndex: -1 }, item.title),
          tags.length ? h('div', { className: 'dshlib-detail-tags' }, tags.map(tag => h('span', { className: 'dshlib-tag', key: tag }, tag))) : null,
          h('div', { className: 'dshlib-detail-actions' },
            h('button', { type: 'button', className: 'dshlib-btn' + (item.favorite ? ' dshlib-btn-active' : ''), 'aria-pressed': Boolean(item.favorite), onClick: () => toggleFavorite(item), disabled: busy === 'fav:' + item.id },
              h(Icon, { name: 'bookmark', filled: Boolean(item.favorite), size: 17 }), item.favorite ? '已收藏' : '收藏'),
            aiReady ? h('button', { type: 'button', className: 'dshlib-btn', onClick: generateAiSummary, disabled: Boolean(busy) }, h(Icon, { name: 'sparkles', size: 17 }), busy === 'ai-summary' ? '正在生成 AI 摘要…' : (item.aiSummary ? '重新生成 AI 摘要' : 'AI 摘要')) : null,
            h('button', { type: 'button', className: 'dshlib-btn', onClick: copyCurrent }, h(Icon, { name: 'copy', size: 17 }), '复制正文'),
            h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-danger-ghost', onClick: () => setDeleteOpen(true) }, h(Icon, { name: 'trash', size: 17 }), '删除')),
          selectedPassage ? h('div', { className: 'dshlib-passage-inline' },
            h('div', { className: 'dshlib-caption' }, h(Icon, { name: 'sparkles', size: 15 }), '问答定位的原文片段'),
            selectedPassage.heading ? h('div', { className: 'dshlib-passage-inline-heading' }, selectedPassage.heading) : null,
            h('p', { className: 'dshlib-summary-text' }, selectedPassage.excerpt)) : null,
          item.aiSummary ? h('div', { className: 'dshlib-summary-card dshlib-ai-summary-card' },
            h('div', { className: 'dshlib-caption' }, h(Icon, { name: 'sparkles', size: 15 }), 'AI 摘要 · ' + (item.aiSummary.provider || '模型') + ' · ' + (item.aiSummary.model || '')),
            h('div', { className: 'dshlib-ai-summary-text' }, item.aiSummary.text),
            h('div', { className: 'dshlib-ai-disclaimer' }, '由模型基于当前资料生成并独立保存，不替换原文；请以原文为准。')) : null,
          item.summary ? h('div', { className: 'dshlib-summary-card' },
            h('div', { className: 'dshlib-caption' }, h(Icon, { name: 'sparkles', size: 15 }), item.summaryKind === 'curated' ? '资料说明' : '摘要 · 原文摘录'),
            h('p', { className: 'dshlib-summary-text' }, item.summary)) : null,
          h('div', { className: 'dshlib-caption dshlib-content-caption' }, '原文'),
          h('pre', { className: 'dshlib-doc' }, documentBody));
      };

      const renderList = () => {
        if (library.status === 'loading' || library.status === 'refreshing' && !library.items.length) {
          return h(SkeletonGrid, { count: 4 });
        }
        if (library.status === 'error') return h(ErrorBlock, { message: library.error, onRetry: loadLibrary });
        if (query.trim() && mode === 'search') {
          if (searchState.status === 'loading') return h(SkeletonGrid, { count: 3, label: '正在搜索资料…' });
          if (searchState.status === 'error') return h(ErrorBlock, { message: searchState.error, onRetry: () => setSearchNonce(value => value + 1) });
          if (!searchState.items.length) {
            return h(EmptyState, {
              kind: 'search', onClear: clearQuery,
              subtitle: tab === 'all' ? undefined : '当前只在「' + (tab === 'favorites' ? '收藏' : '推荐') + '」范围内检索，切换到「全部」可查全库。',
            });
          }
          return h(React.Fragment, null,
            h('div', { className: 'dshlib-list-head' }, h('span', null, '找到 ' + searchState.matchedCount + ' 条相关资料 · 范围：' + (tab === 'favorites' ? '收藏' : tab === 'recommended' ? '推荐' : '全部'))),
            h('div', { className: 'dshlib-grid' }, searchState.items.map(item => h(LibraryCard, {
              key: item.id, item: item.snippet ? { ...item, summary: item.snippet } : item, busy, onOpen: openDetail, onToggleFavorite: toggleFavorite,
            }))));
        }
        const items = library.items.filter(item => tab === 'all' ? true : tab === 'recommended' ? item.recommended : item.favorite);
        if (!items.length) {
          return h(EmptyState, { kind: tab === 'favorites' ? 'favorites' : 'archive' });
        }
        return h('div', { className: 'dshlib-grid' }, items.map(item => h(LibraryCard, {
          key: item.id, item, busy, onOpen: openDetail, onToggleFavorite: toggleFavorite,
        })));
      };

      const isDetail = Boolean(selectedId);
      const rightSide = (() => {
        if (isDetail && !detail.item) return null;
        if (isDetail && detail.item) {
          return h('button', {
            type: 'button', className: 'dshlib-circle-btn' + (detail.item.favorite ? ' is-active' : ''),
            'aria-pressed': Boolean(detail.item.favorite), 'aria-label': detail.item.favorite ? '取消收藏' : '收藏',
            disabled: busy === 'fav:' + detail.item.id, onClick: () => toggleFavorite(detail.item),
          }, h(Icon, { name: 'bookmark', filled: Boolean(detail.item.favorite), size: 19 }));
        }
        if (tab === 'all' && mode === 'search') {
          return h('button', {
            type: 'button', ref: menuTriggerRef, className: 'dshlib-circle-btn', 'aria-label': '更多操作',
            'aria-haspopup': 'menu', 'aria-expanded': menuOpen, onClick: () => setMenuOpen(open => !open),
          }, h(Icon, { name: 'more', size: 21 }));
        }
        return h('div', { className: 'dshlib-top-pill' },
          h('button', { type: 'button', className: 'dshlib-icon-btn dshlib-top-icon', 'aria-label': '添加文件', onClick: () => { setMenuOpen(false); setAddOpen(true); } }, h(Icon, { name: 'plus', size: 21 })),
          h('button', { type: 'button', ref: menuTriggerRef, className: 'dshlib-icon-btn dshlib-top-icon', 'aria-label': '更多操作', 'aria-haspopup': 'menu', 'aria-expanded': menuOpen, onClick: () => setMenuOpen(open => !open) }, h(Icon, { name: 'more', size: 21 })));
      })();

      const showBottomFab = !isDetail && tab === 'all' && mode === 'search';
      const mainA11y = isDetail
        ? { role: 'region', 'aria-label': (detail.item && detail.item.title) || '资料详情' }
        : { role: 'tabpanel', 'aria-labelledby': 'dshlib-tab-' + tab };
      const busyNow = library.status === 'loading'
        || searchState.status === 'loading'
        || askState.status === 'loading'
        || (isDetail && detail.status === 'loading' && !detail.item);

      return h('section', { className: 'dshlib-shell', 'data-dsh-library': '', 'aria-label': '资料库' },
        h('header', { className: 'dshlib-top', 'data-window-drag': 'true' },
          h('div', { className: 'dshlib-top-side' },
            h('button', { type: 'button', className: 'dshlib-circle-btn', 'aria-label': isDetail ? '返回资料列表' : '返回对话', onClick: handleBack }, h(Icon, { name: 'back', size: 22 }))),
          h('h1', { className: 'dshlib-title' }, '资料库'),
          h('div', { className: 'dshlib-top-side is-right' }, rightSide)),
        menuOpen ? h('div', { className: 'dshlib-menu-backdrop', onClick: () => {
          setMenuOpen(false);
          const trigger = menuTriggerRef.current;
          if (trigger) setTimeout(() => { try { trigger.focus(); } catch { /* ignore */ } }, 0);
        } }) : null,
        menuOpen ? h('div', { className: 'dshlib-menu', role: 'menu', 'aria-label': '资料库操作', ref: menuRef, tabIndex: -1 },
          h('button', { type: 'button', className: 'dshlib-menu-item', role: 'menuitem', onClick: rescanMemory, disabled: busy === 'rescan' },
            h(Icon, { name: 'refresh', size: 17 }), busy === 'rescan' ? '正在同步记忆…' : '刷新记忆'),
          h('button', { type: 'button', className: 'dshlib-menu-item', role: 'menuitem', onClick: () => { setMenuOpen(false); setSettingsOpen(true); } },
            h(Icon, { name: 'shield', size: 17 }), aiReady ? '隐私与同步 · AI 已开启' : '隐私与同步 · 本地私密'),
          h('button', { type: 'button', className: 'dshlib-menu-item', role: 'menuitem', onClick: () => { setMenuOpen(false); setInfoOpen(true); } },
            h(Icon, { name: 'info', size: 17 }), '资料库信息')) : null,
        !isDetail ? h('div', { className: 'dshlib-tabwrap' },
          h('div', { className: 'dshlib-tabs', role: 'tablist', 'aria-label': '资料库分类' },
            TABS.map(item => {
              const count = item.id === 'all' ? library.counts.all : item.id === 'recommended' ? library.counts.recommended : library.counts.favorites;
              return h('button', {
                key: item.id, ref: element => { tabRefs.current[item.id] = element; }, type: 'button', role: 'tab',
                id: 'dshlib-tab-' + item.id, 'aria-selected': tab === item.id, 'aria-controls': 'dshlib-panel',
                'aria-label': item.label + '，' + count + ' 项', tabIndex: tab === item.id ? 0 : -1,
                className: 'dshlib-tab' + (tab === item.id ? ' is-active' : ''),
                onClick: () => changeTab(item.id), onKeyDown: event => onTabKeyDown(event, item.id),
              }, item.label);
            }))) : null,
        h('main', { className: 'dshlib-main', ref: mainRef, id: 'dshlib-panel', 'aria-busy': busyNow || undefined, ...mainA11y },
          h('div', { className: 'dshlib-main-inner' },
            !isDetail && library.error && library.items.length
              ? h('div', { className: 'dshlib-banner', role: 'alert' },
                h('span', null, library.error),
                h('button', { type: 'button', className: 'dshlib-btn dshlib-btn-soft', onClick: loadLibrary }, '重试'))
              : null,
            isDetail ? renderDetail() : mode === 'ask' ? renderAsk() : renderList())),
        !isDetail ? h('form', { className: 'dshlib-dock', role: 'search', onSubmit: event => { event.preventDefault(); if (mode === 'ask') submitAsk(); } },
          h('div', { className: 'dshlib-dock-row' },
            h('div', { className: 'dshlib-search-pill' },
              h('span', { className: 'dshlib-search-icon' }, h(Icon, { name: 'search', size: 21 })),
              h('input', {
                ref: queryRef, className: 'dshlib-search-input', type: 'search', value: query,
                placeholder: mode === 'ask' ? (aiReady ? '向资料库提问（AI 会读取命中片段）' : '向资料库提问，回车检索原文') : '资料空间内搜索',
                'aria-label': mode === 'ask' ? (aiReady ? '向资料库提问（AI 辅助）' : '向资料库提问') : '资料空间内搜索',
                autoComplete: 'off', spellCheck: false,
                onChange: event => { setQuery(event.target.value); if (mode === 'ask') { askSeq.current += 1; setAskState({ status: 'idle', query: '', data: null, error: '' }); } },
                onKeyDown: event => { if (event.key === 'Escape' && query) { event.preventDefault(); clearQuery(); } },
              }),
              query ? h('button', { type: 'button', className: 'dshlib-icon-btn dshlib-search-clear', 'aria-label': '清除搜索', onClick: clearQuery }, h(Icon, { name: 'close', size: 16 })) : null,
              h('button', { type: 'button', className: 'dshlib-mode-chip', 'aria-label': aiReady ? 'AI 问答' : '原文问答', 'aria-pressed': mode === 'ask', onClick: toggleMode }, mode === 'ask' ? '搜索' : (aiReady ? 'AI 问答' : '问答')),
              mode === 'ask' ? h('button', { type: 'submit', className: 'dshlib-ask-send', 'aria-label': aiReady ? '请求 AI 回答' : '检索原文', disabled: !query.trim() || askState.status === 'loading' }, h(Icon, { name: 'send', size: 17 })) : null),
            showBottomFab ? h('button', { type: 'button', className: 'dshlib-fab', 'aria-label': '添加文件', onClick: () => setAddOpen(true) }, h(Icon, { name: 'plus', size: 24 })) : null)) : null,
        notice ? h('div', { className: 'dshlib-toast', role: 'status', 'aria-live': 'polite' }, notice) : null,
        addOpen ? h(AddDialog, {
          onClose: () => setAddOpen(false),
          onAdded: message => { showNotice(message); loadLibrary(); },
          maxBytes: library.limits && library.limits.maxContentBytes || 2 * 1024 * 1024,
        }) : null,
        deleteOpen && detail.item ? h(ConfirmDialog, {
          title: '删除这篇资料？',
          message: '「' + detail.item.title + '」将从资料库中移除，原始文件不受影响。'
            + (detail.item.source && detail.item.source.kind === 'memory' ? '它是固定记忆源：手动「刷新记忆」会重新导入；摘要类记忆也会在下次启动时自动补回。' : ''),
          confirmLabel: '删除资料', busy: busy === 'delete', onConfirm: deleteCurrent, onClose: () => setDeleteOpen(false),
        }) : null,
        infoOpen ? h(InfoDialog, { counts: library.counts, revision: library.revision, storageLabel: library.storageLabel, settings: library.settings, onClose: () => setInfoOpen(false) }) : null,
        settingsOpen ? h(SettingsDialog, {
          settings: library.settings || DEFAULT_SETTINGS,
          onClose: () => setSettingsOpen(false),
          onSaved: nextSettings => {
            setLibrary(previous => ({ ...previous, settings: nextSettings || DEFAULT_SETTINGS }));
            if (!(nextSettings && nextSettings.ai && nextSettings.ai.enabled)) {
              setAskState(previous => previous.status === 'ready' && previous.data && previous.data.mode === 'ai'
                ? { status: 'idle', query: '', data: null, error: '' } : previous);
            }
          },
          onRestored: async () => {
            setSelectedId(null);
            setSelectedPassage(null);
            setDetailNonce(value => value + 1);
            await loadLibrary();
            showNotice('已从最新备份恢复本机资料库', 4800);
          },
        }) : null);
    }

    const CSS = `
.dshlib-shell{--lib-bg:var(--dsw-alias-bg-base,#fff);--lib-card:var(--dsw-alias-card-fill,#fff);--lib-elev:var(--dsw-alias-button-floating-fill,#fff);--lib-text:var(--dsw-alias-label-primary,#18181b);--lib-text-2:var(--dsw-alias-label-secondary,#525866);--lib-text-3:var(--dsw-alias-label-tertiary,#6b7280);--lib-soft:var(--dsw-alias-interactive-bg-hover-solid,#f1f3f5);--lib-soft-hover:var(--dsw-alias-interactive-bg-hover,#e9ecf0);--lib-border:var(--dsw-alias-border-l2,rgba(15,23,42,.08));--lib-border-strong:var(--dsw-alias-border-l3,rgba(15,23,42,.14));--lib-brand:var(--dsw-alias-brand-primary,#4d6bfe);--lib-danger:var(--dsw-alias-state-error-primary,#dc2626);--lib-on-brand:var(--dsw-alias-label-primary-foreground,#fff);--lib-shadow:0 10px 30px rgba(15,23,42,.07),0 1px 2px rgba(15,23,42,.04);position:relative;isolation:isolate;display:flex;flex:1 1 auto;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--lib-bg);color:var(--lib-text);font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif);font-size:14px;line-height:1.5;text-align:left;container-type:inline-size;-webkit-font-smoothing:antialiased}
.dshlib-shell *{box-sizing:border-box}
.dshlib-shell button,.dshlib-shell input,.dshlib-shell textarea{font:inherit;color:inherit}
.dshlib-shell button{cursor:pointer}
.dshlib-shell button:disabled{cursor:default;opacity:.55}
.dshlib-shell :focus-visible{outline:2px solid color-mix(in srgb,var(--lib-brand) 68%,transparent);outline-offset:2px}
.dshlib-shell button,.dshlib-menu{-webkit-app-region:no-drag}
.dshlib-top{flex:none;position:relative;z-index:10;display:flex;align-items:center;gap:12px;min-height:64px;padding:calc(14px + var(--dsh-frame-top-clearance,0px)) 16px 6px;background:var(--lib-bg)}
.dshlib-top-side{flex:1 1 0;display:flex;align-items:center;min-width:0}
.dshlib-top-side.is-right{justify-content:flex-end;gap:8px}
.dshlib-title{margin:0;flex:0 0 auto;font-size:17px;line-height:1.3;font-weight:650;letter-spacing:.01em;text-align:center;white-space:nowrap}
.dshlib-circle-btn,.dshlib-fab{display:inline-flex;align-items:center;justify-content:center;flex:none;border:1px solid var(--lib-border);border-radius:999px;background:var(--lib-elev);color:var(--lib-text);box-shadow:var(--lib-shadow);transition:background .18s ease,color .18s ease,transform .18s ease}
.dshlib-circle-btn{width:42px;height:42px}
.dshlib-fab{width:52px;height:52px}
.dshlib-circle-btn:hover,.dshlib-fab:hover{background:var(--lib-soft)}
.dshlib-circle-btn.is-active{color:var(--lib-brand)}
.dshlib-top-pill{display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--lib-border);border-radius:999px;background:var(--lib-elev);box-shadow:var(--lib-shadow)}
.dshlib-icon-btn{display:inline-flex;align-items:center;justify-content:center;flex:none;border:0;border-radius:999px;background:transparent;color:var(--lib-text-2);transition:background .18s ease,color .18s ease}
.dshlib-icon-btn:hover{background:var(--lib-soft);color:var(--lib-text)}
.dshlib-top-icon{width:36px;height:36px;color:var(--lib-text)}
.dshlib-tabwrap{flex:none;padding:10px 20px 6px;background:var(--lib-bg)}
.dshlib-tabs{display:flex;align-items:center;gap:8px;max-width:880px;margin:0 auto;overflow-x:auto;scrollbar-width:none}
.dshlib-tabs::-webkit-scrollbar{display:none}
.dshlib-tab{flex:none;height:44px;padding:0 20px;border:0;border-radius:999px;background:transparent;color:var(--lib-text-2);font-size:16px !important;font-weight:500;white-space:nowrap;transition:background .18s ease,color .18s ease}
.dshlib-tab:hover{color:var(--lib-text)}
.dshlib-tab.is-active{background:var(--lib-soft);color:var(--lib-text);font-weight:650}
.dshlib-main{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
.dshlib-main-inner{width:100%;max-width:920px;margin:0 auto;padding:10px 20px 30px}
.dshlib-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px;align-items:stretch}
.dshlib-card{position:relative;display:flex;flex-direction:column;min-width:0;border:1px solid var(--lib-border);border-radius:20px;background:var(--lib-card);box-shadow:0 1px 2px rgba(15,23,42,.02);transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease}
@media (hover:hover){.dshlib-card:hover{transform:translateY(-1px);border-color:var(--lib-border-strong);box-shadow:var(--lib-shadow)}}
.dshlib-card-main{display:flex;flex:1 1 auto;flex-direction:column;align-items:stretch;gap:8px;width:100%;min-height:152px;padding:16px 48px 15px 17px;border:0;border-radius:20px;background:transparent;color:inherit;text-align:left}
.dshlib-card-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:15.5px;font-weight:650;line-height:1.45;letter-spacing:.005em;overflow-wrap:anywhere}
.dshlib-card-summary{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.65;color:var(--lib-text-2);overflow-wrap:anywhere}
.dshlib-card-tags{display:flex;flex-wrap:wrap;gap:5px;margin-top:1px}
.dshlib-tag{display:inline-flex;align-items:center;max-width:100%;padding:3px 9px;border-radius:999px;background:var(--lib-soft);color:var(--lib-text-2);font-size:11.5px;line-height:1.45;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshlib-tag-muted{color:var(--lib-text-3)}
.dshlib-card-foot{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:auto;padding-top:4px;color:var(--lib-text-2);font-size:11.5px;line-height:1.4}
.dshlib-card-source{max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshlib-meta-dot{color:var(--lib-text-3)}
.dshlib-card-star{position:absolute;top:11px;right:11px;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border:0;border-radius:999px;background:transparent;color:var(--lib-text-2);transition:background .18s ease,color .18s ease}
.dshlib-card-star:hover{background:var(--lib-soft);color:var(--lib-text)}
.dshlib-card-star.is-active{color:var(--lib-brand);background:color-mix(in srgb,var(--lib-brand) 11%,transparent)}
.dshlib-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;min-height:min(48vh,450px);padding:40px 24px 72px;text-align:center}
.dshlib-empty-icon{display:flex;align-items:center;justify-content:center;width:58px;height:58px;margin-bottom:7px;border-radius:16px;background:var(--lib-soft);color:var(--lib-text)}
.dshlib-empty-title{margin:0;font-size:18px;font-weight:650;letter-spacing:.01em}
.dshlib-empty-sub{margin:0;max-width:380px;color:var(--lib-text-2);font-size:14px;line-height:1.65}
.dshlib-btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:38px;padding:0 15px;border:1px solid var(--lib-border);border-radius:999px;background:var(--lib-elev);color:var(--lib-text);font-size:13.5px !important;font-weight:550;white-space:nowrap;transition:background .18s ease,border-color .18s ease}
.dshlib-btn:hover{background:var(--lib-soft)}
.dshlib-btn-primary{border-color:transparent;background:var(--lib-brand);color:var(--lib-on-brand,#fff)}
.dshlib-btn-primary:hover{background:var(--lib-brand);filter:brightness(.95)}
.dshlib-btn-soft{border-color:transparent;background:var(--lib-soft);color:var(--lib-text)}
.dshlib-btn-active{border-color:color-mix(in srgb,var(--lib-brand) 34%,var(--lib-border));color:var(--lib-brand);background:color-mix(in srgb,var(--lib-brand) 8%,var(--lib-bg))}
.dshlib-btn-danger-ghost{border-color:transparent;background:transparent;color:var(--lib-danger)}
.dshlib-btn-danger-ghost:hover{background:color-mix(in srgb,var(--lib-danger) 9%,transparent)}
.dshlib-btn-danger{border-color:transparent;background:var(--lib-danger);color:var(--lib-on-brand,#fff)}
.dshlib-btn-danger:hover{background:var(--lib-danger);filter:brightness(.95)}
.dshlib-dock{flex:none;padding:8px 16px 16px;background:linear-gradient(to top,var(--lib-bg) 72%,transparent)}
.dshlib-dock-row{display:flex;align-items:center;gap:10px;max-width:760px;margin:0 auto}
.dshlib-search-pill{display:flex;align-items:center;flex:1 1 auto;gap:7px;min-width:0;height:52px;padding:0 8px 0 17px;border:1px solid var(--lib-border);border-radius:999px;background:var(--lib-elev);box-shadow:var(--lib-shadow);transition:border-color .18s ease,box-shadow .18s ease}
.dshlib-search-pill:focus-within{border-color:color-mix(in srgb,var(--lib-brand) 42%,var(--lib-border));box-shadow:0 0 0 3px color-mix(in srgb,var(--lib-brand) 11%,transparent),var(--lib-shadow)}
.dshlib-search-icon{display:inline-flex;flex:none;color:var(--lib-text)}
.dshlib-search-input{flex:1 1 auto;min-width:0;width:100%;height:100%;padding:0;border:0 !important;outline:0 !important;background:transparent !important;box-shadow:none !important;color:var(--lib-text);font-size:15.5px !important;text-align:left}
.dshlib-search-input::placeholder{color:var(--lib-text-3);opacity:1}
.dshlib-search-input::-webkit-search-cancel-button{display:none}
.dshlib-search-clear{width:28px;height:28px}
.dshlib-mode-chip{flex:none;height:32px;padding:0 12px;border:0;border-radius:999px;background:var(--lib-soft);color:var(--lib-text-2);font-size:12.5px !important;font-weight:600;white-space:nowrap}
.dshlib-mode-chip:hover{background:var(--lib-soft-hover);color:var(--lib-text)}
.dshlib-mode-chip[aria-pressed="true"]{background:color-mix(in srgb,var(--lib-brand) 12%,transparent);color:var(--lib-brand)}
.dshlib-ask-send{display:inline-flex;align-items:center;justify-content:center;flex:none;width:34px;height:34px;border:0;border-radius:999px;background:var(--lib-brand);color:var(--lib-on-brand,#fff)}
.dshlib-ask-send:hover{background:var(--lib-brand);filter:brightness(.95)}
.dshlib-menu-backdrop{position:fixed;inset:0;z-index:20}
.dshlib-menu{position:absolute;top:calc(64px + var(--dsh-frame-top-clearance,0px));right:16px;z-index:30;width:194px;padding:6px;border:1px solid var(--lib-border);border-radius:16px;background:var(--lib-elev);box-shadow:0 18px 52px rgba(15,23,42,.18)}
.dshlib-menu-item{display:flex;align-items:center;gap:10px;width:100%;padding:10px 11px;border:0;border-radius:11px;background:transparent;color:var(--lib-text);font-size:13.5px !important;text-align:left}
.dshlib-menu-item:hover{background:var(--lib-soft)}
.dshlib-detail{max-width:760px;margin:0 auto;padding:14px 4px 40px}
.dshlib-detail-kicker{display:flex;align-items:center;flex-wrap:wrap;gap:7px;color:var(--lib-text-2);font-size:12.5px}
.dshlib-detail-title{margin:10px 0 12px;font-size:26px;font-weight:700;line-height:1.35;letter-spacing:-.01em;overflow-wrap:anywhere}
.dshlib-detail-tags{display:flex;flex-wrap:wrap;gap:6px}
.dshlib-detail-actions{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 20px}
.dshlib-summary-card{padding:16px 18px;margin-bottom:14px;border:1px solid var(--lib-border);border-radius:18px;background:var(--lib-soft)}
.dshlib-passage-inline{padding:16px 18px;margin-bottom:14px;border:1px solid color-mix(in srgb,var(--lib-brand) 30%,var(--lib-border));border-radius:18px;background:color-mix(in srgb,var(--lib-brand) 7%,var(--lib-bg))}
.dshlib-caption{display:flex;align-items:center;gap:7px;margin-bottom:8px;color:var(--lib-text-2);font-size:12px;font-weight:650;letter-spacing:.02em}
.dshlib-summary-text{margin:0;font-size:14.5px;line-height:1.78;color:var(--lib-text);overflow-wrap:anywhere;white-space:pre-wrap}
.dshlib-content-caption{margin-top:22px;margin-bottom:6px}
.dshlib-passage-inline-heading{margin-bottom:7px;color:var(--lib-text-2);font-size:12.5px;font-weight:600}
.dshlib-doc{margin:0;padding:4px 2px 0;border:0;background:transparent;color:var(--lib-text);font-family:inherit;font-size:15px;line-height:1.82;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.dshlib-list-head{display:flex;align-items:center;justify-content:space-between;margin:2px 2px 12px;color:var(--lib-text-2);font-size:13px}
.dshlib-results-title{margin:0;font-size:18px;font-weight:650}
.dshlib-results-sub{margin:5px 0 0;color:var(--lib-text-2);font-size:13px;line-height:1.6}
.dshlib-ask-results{padding-top:6px}
.dshlib-ask-summary{margin:4px 2px 16px}
.dshlib-passage{display:flex;align-items:flex-start;gap:12px;padding:16px 17px;margin-bottom:11px;border:1px solid var(--lib-border);border-radius:18px;background:var(--lib-card);box-shadow:0 1px 2px rgba(15,23,42,.02)}
.dshlib-passage-num{display:flex;align-items:center;justify-content:center;flex:none;width:27px;height:27px;border-radius:9px;background:var(--lib-soft);color:var(--lib-text-2);font-size:12px;font-weight:650}
.dshlib-passage-body{flex:1 1 auto;min-width:0}
.dshlib-passage-meta{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:7px}
.dshlib-link{display:inline-flex;align-items:center;gap:2px;padding:0;border:0;background:transparent;color:var(--lib-text);font-size:13.5px !important;font-weight:650;text-align:left}
.dshlib-link:hover{color:var(--lib-brand)}
.dshlib-passage-heading{padding:2px 8px;border-radius:999px;background:var(--lib-soft);color:var(--lib-text-2);font-size:11.5px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshlib-passage-text{margin:0 0 8px;color:var(--lib-text);font-size:14px;line-height:1.78;white-space:pre-wrap;overflow-wrap:anywhere}
.dshlib-passage-open{color:var(--lib-brand);font-size:12.5px !important;font-weight:600}
.dshlib-ask-intro{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;min-height:min(46vh,430px);padding:36px 20px 64px;text-align:center}
.dshlib-ask-title{margin:0;font-size:19px;font-weight:650}
.dshlib-ask-sub{margin:0;max-width:470px;color:var(--lib-text-2);font-size:14px;line-height:1.7}
.dshlib-sample-list{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:15px}
.dshlib-sample{max-width:100%;padding:9px 14px;border:1px solid var(--lib-border);border-radius:999px;background:var(--lib-elev);color:var(--lib-text-2);font-size:13px !important;line-height:1.45;text-align:left}
.dshlib-sample:hover{border-color:var(--lib-border-strong);color:var(--lib-text);background:var(--lib-soft)}
.dshlib-ask-loading{padding-top:18px}
.dshlib-ask-loading-title{margin:4px 2px 16px;color:var(--lib-text-2);font-size:14px}
.dshlib-skeleton-card{padding:18px 17px;border:1px solid var(--lib-border);border-radius:20px;background:var(--lib-card);min-height:152px}
.dshlib-skeleton-line{height:12px;margin-bottom:11px;border-radius:999px;background:linear-gradient(90deg,var(--lib-soft) 20%,color-mix(in srgb,var(--lib-soft) 55%,var(--lib-bg)) 45%,var(--lib-soft) 70%);background-size:220% 100%;animation:dshlib-shimmer 1.5s linear infinite}
.dshlib-skeleton-line.w40{width:40%}.dshlib-skeleton-line.w60{width:60%}.dshlib-skeleton-line.w80{width:80%}.dshlib-skeleton-line.w90{width:90%}.dshlib-skeleton-line.w30{width:30%}
.dshlib-skeleton-big{height:22px;margin-bottom:20px}
.dshlib-error-block{display:flex;flex-direction:column;align-items:center;gap:8px;padding:56px 24px;text-align:center}
.dshlib-error-icon{display:flex;align-items:center;justify-content:center;width:54px;height:54px;margin-bottom:4px;border-radius:16px;background:color-mix(in srgb,var(--lib-danger) 10%,transparent);color:var(--lib-danger)}
.dshlib-error-title{margin:0;font-size:18px;font-weight:650}
.dshlib-error-sub{margin:0 0 8px;max-width:420px;color:var(--lib-text-2);font-size:14px;line-height:1.65;overflow-wrap:anywhere}
.dshlib-toast{position:absolute;left:50%;top:calc(72px + var(--dsh-frame-top-clearance,0px));z-index:50;max-width:calc(100% - 40px);padding:10px 17px;border-radius:999px;background:var(--lib-text);color:var(--lib-bg);box-shadow:var(--lib-shadow);font-size:13px;font-weight:550;line-height:1.5;text-align:center;transform:translateX(-50%);pointer-events:none}
.dshlib-modal-backdrop{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(15,23,42,.36);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px)}
.dshlib-modal{display:flex;flex-direction:column;width:min(560px,100%);max-height:min(86vh,760px);overflow:hidden;border:1px solid var(--lib-border);border-radius:24px;background:var(--lib-bg);color:var(--lib-text);box-shadow:0 24px 80px rgba(15,23,42,.24);outline:none}
.dshlib-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:22px 24px 12px}
.dshlib-modal-title{margin:0;font-size:20px;font-weight:700;line-height:1.4}
.dshlib-modal-desc{margin:6px 0 0;color:var(--lib-text-2);font-size:13.5px;line-height:1.65}
.dshlib-modal-close{width:34px;height:34px;margin-top:-3px;margin-right:-5px}
.dshlib-modal-body{padding:8px 24px 16px;overflow-y:auto}
.dshlib-modal-foot{display:flex;justify-content:flex-end;gap:10px;padding:14px 24px 20px;border-top:1px solid var(--lib-border)}
.dshlib-segmented{display:inline-flex;gap:3px;padding:4px;margin-bottom:14px;border-radius:999px;background:var(--lib-soft)}
.dshlib-seg-btn{height:34px;padding:0 15px;border:0;border-radius:999px;background:transparent;color:var(--lib-text-2);font-size:13px !important;font-weight:550}
.dshlib-seg-btn.is-active{background:var(--lib-card);color:var(--lib-text);font-weight:650;box-shadow:0 1px 4px rgba(15,23,42,.1)}
.dshlib-add-pane{display:flex;flex-direction:column;gap:13px}
.dshlib-drop{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;padding:25px 16px;border:1.5px dashed var(--lib-border-strong);border-radius:18px;background:var(--lib-soft);text-align:center;cursor:pointer;transition:border-color .18s ease,background .18s ease}
.dshlib-drop:hover,.dshlib-drop.is-over{border-color:var(--lib-brand);background:color-mix(in srgb,var(--lib-brand) 7%,var(--lib-bg))}
.dshlib-drop-icon{display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:14px;background:var(--lib-elev);color:var(--lib-text);box-shadow:0 2px 8px rgba(15,23,42,.05)}
.dshlib-drop-title{font-size:14px;font-weight:650}
.dshlib-drop-sub{max-width:410px;color:var(--lib-text-2);font-size:12.5px;line-height:1.6}
.dshlib-hidden-input{position:absolute;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none}
.dshlib-file-list{display:flex;flex-direction:column;gap:7px}
.dshlib-file-row{display:flex;align-items:center;gap:9px;padding:9px 10px;border:1px solid var(--lib-border);border-radius:13px;background:var(--lib-card)}
.dshlib-file-row.has-error{border-color:color-mix(in srgb,var(--lib-danger) 28%,var(--lib-border))}
.dshlib-file-badge{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;border-radius:9px;background:color-mix(in srgb,var(--lib-brand) 10%,transparent);color:var(--lib-brand)}
.dshlib-file-row.has-error .dshlib-file-badge{background:color-mix(in srgb,var(--lib-danger) 10%,transparent);color:var(--lib-danger)}
.dshlib-file-info{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;gap:1px}
.dshlib-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:550}
.dshlib-file-note{color:var(--lib-text-2);font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}
.dshlib-file-row.has-error .dshlib-file-note{color:var(--lib-danger)}
.dshlib-file-remove{width:30px;height:30px}
.dshlib-field{display:flex;flex-direction:column;gap:6px}
.dshlib-field-label{color:var(--lib-text-2);font-size:12.5px;font-weight:550}
.dshlib-text-input,.dshlib-textarea{width:100%;padding:10px 13px;border:1px solid var(--lib-border-strong);border-radius:12px;background:var(--lib-elev);color:var(--lib-text);font-size:14px !important;outline:none;box-shadow:none}
.dshlib-text-input:focus,.dshlib-textarea:focus{border-color:color-mix(in srgb,var(--lib-brand) 50%,var(--lib-border));box-shadow:0 0 0 3px color-mix(in srgb,var(--lib-brand) 10%,transparent)}
.dshlib-text-input{height:42px}
.dshlib-textarea{min-height:180px;resize:vertical;line-height:1.65}
.dshlib-tags-field{margin-top:13px}
.dshlib-inline-error{padding:10px 13px;margin-top:12px;border-radius:12px;background:color-mix(in srgb,var(--lib-danger) 9%,transparent);color:var(--lib-danger);font-size:13px;line-height:1.6;overflow-wrap:anywhere}
.dshlib-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:2px 0 12px;padding:10px 13px;border-radius:14px;background:color-mix(in srgb,var(--lib-danger) 8%,transparent);color:var(--lib-danger);font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.dshlib-banner .dshlib-btn{min-height:30px;padding:0 12px;font-size:12.5px !important;flex:none}
.dshlib-info-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:16px}
.dshlib-info-card{display:flex;flex-direction:column;gap:3px;padding:14px 15px;border:1px solid var(--lib-border);border-radius:16px;background:var(--lib-soft)}
.dshlib-info-num{font-size:24px;font-weight:700;line-height:1.2}
.dshlib-info-label{color:var(--lib-text-2);font-size:12.5px}
.dshlib-info-list{margin:0;display:flex;flex-direction:column;gap:0}
.dshlib-info-list>div{display:flex;flex-direction:column;gap:3px;padding:10px 2px;border-top:1px solid var(--lib-border)}
.dshlib-info-list dt{color:var(--lib-text-2);font-size:12px;font-weight:550}
.dshlib-info-list dd{margin:0;font-size:13.5px;line-height:1.6;overflow-wrap:anywhere}
.dshlib-side-glyph.is-active{color:var(--lib-brand)}
@keyframes dshlib-shimmer{from{background-position:200% 0}to{background-position:-20% 0}}
.dshlib-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@container (max-width:560px){.dshlib-toast{top:calc(64px + var(--dsh-frame-top-clearance,0px))}.dshlib-menu{top:calc(60px + var(--dsh-frame-top-clearance,0px));right:12px}}
@container (max-width:700px){.dshlib-grid{grid-template-columns:repeat(auto-fill,minmax(250px,1fr))}}
@container (max-width:560px){.dshlib-top{padding:calc(12px + var(--dsh-frame-top-clearance,0px)) 14px 4px;min-height:60px;gap:8px}.dshlib-top-pill{padding:2px}.dshlib-top-icon{width:34px;height:34px}.dshlib-tabwrap{padding:10px 12px 4px}.dshlib-tab{padding:0 18px}.dshlib-main-inner{padding:8px 16px 24px}.dshlib-grid{grid-template-columns:1fr;gap:10px}.dshlib-dock{padding:8px 14px 14px}.dshlib-dock-row{gap:8px}.dshlib-search-pill{padding-left:15px;gap:6px}.dshlib-mode-chip{padding:0 10px}.dshlib-detail{padding:8px 2px 30px}.dshlib-detail-title{font-size:23px}.dshlib-modal-backdrop{padding:12px}.dshlib-modal{max-height:90vh;border-radius:22px}.dshlib-modal-head{padding:20px 18px 10px}.dshlib-modal-body{padding:8px 18px 14px}.dshlib-modal-foot{padding:12px 18px 17px}.dshlib-empty{min-height:44vh;padding-bottom:56px}}
@container (max-width:380px){.dshlib-title{font-size:16px}.dshlib-top-side{min-width:0}.dshlib-mode-chip{padding:0 8px}.dshlib-search-pill{padding-left:12px}.dshlib-card-main{padding-left:15px}}
.dshlib-select{appearance:auto;padding-right:32px;cursor:pointer}
.dshlib-settings{display:flex;flex-direction:column;gap:14px}
.dshlib-settings-loading{padding:24px 4px;color:var(--lib-text-2);font-size:13.5px}
.dshlib-settings-note{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:15px;background:var(--lib-soft);color:var(--lib-text-2);font-size:13px;line-height:1.6}
.dshlib-settings-note svg{flex:none;margin-top:2px;color:var(--lib-brand)}
.dshlib-settings-note strong{display:block;color:var(--lib-text);font-size:13.5px;margin-bottom:2px}
.dshlib-settings-note span{display:block}
.dshlib-setting-section{display:flex;flex-direction:column;gap:11px;padding:14px;border:1px solid var(--lib-border);border-radius:17px;background:var(--lib-card)}
.dshlib-setting-toggle{display:flex;gap:10px;align-items:flex-start;cursor:pointer}
.dshlib-setting-toggle input{margin:3px 0 0;width:16px;height:16px;flex:none;accent-color:var(--lib-brand)}
.dshlib-setting-copy{display:flex;flex-direction:column;gap:4px;min-width:0}
.dshlib-setting-title{display:flex;align-items:center;gap:6px;font-size:14px;font-weight:650;color:var(--lib-text)}
.dshlib-setting-desc,.dshlib-setting-hint{font-size:12.5px;line-height:1.65;color:var(--lib-text-2);overflow-wrap:anywhere}
.dshlib-setting-field{margin-top:1px}
.dshlib-setting-hint{display:block}
.dshlib-settings-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.dshlib-setting-ok{padding:10px 13px;border-radius:12px;background:color-mix(in srgb,var(--lib-brand) 9%,transparent);color:var(--lib-text);font-size:13px;line-height:1.6;overflow-wrap:anywhere}
.dshlib-sync-ops{border-style:dashed}
.dshlib-settings-pass{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.dshlib-settings-confirm{padding:12px 13px;border:1px solid color-mix(in srgb,var(--lib-danger) 32%,var(--lib-border));border-radius:14px;background:color-mix(in srgb,var(--lib-danger) 6%,transparent)}
.dshlib-settings-confirm p{margin:5px 0 10px;font-size:12.5px;line-height:1.65;color:var(--lib-text-2)}
.dshlib-ai-answer{padding:16px 18px;margin-bottom:14px;border:1px solid color-mix(in srgb,var(--lib-brand) 24%,var(--lib-border));border-radius:18px;background:color-mix(in srgb,var(--lib-brand) 5%,var(--lib-card))}
.dshlib-ai-answer-text,.dshlib-ai-summary-text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.75;color:var(--lib-text)}
.dshlib-ai-answer-text,.dshlib-ai-summary-text{margin-top:7px}
.dshlib-ai-disclaimer{margin-top:8px;font-size:11.5px;line-height:1.5;color:var(--lib-text-3)}
.dshlib-ai-summary-card{border-color:color-mix(in srgb,var(--lib-brand) 22%,var(--lib-border));background:color-mix(in srgb,var(--lib-brand) 4%,var(--lib-soft))}
@container (max-width:420px){.dshlib-settings-pass{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.dshlib-shell *{animation:none !important;transition:none !important;scroll-behavior:auto !important}}
`;

    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined;
        const existing = document.getElementById('dsh-library-style');
        if (existing) existing.remove();
        const style = document.createElement('style');
        style.id = 'dsh-library-style';
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => { if (style.parentNode) style.parentNode.removeChild(style); };
      }, 'dsh-library: styles');

      const goConversation = () => {
        try {
          const snapshot = ctx.layout && ctx.layout.panelInfo && ctx.layout.panelInfo.getSnapshot
            ? ctx.layout.panelInfo.getSnapshot() : null;
          if (!snapshot || snapshot.activePanelId === PANEL_ID) ctx.layout.selectPanel(null);
        } catch (error) {
          try { console.warn('[dsh-library] navigation failed', error); } catch { /* ignore */ }
        }
      };

      ctx.effect(() => {
        const disposeMain = ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          inject: () => ({ goConversation }),
        }, LibraryPanel));
        const disposeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 15,
          label: () => '资料库',
        }, LibraryIcon));
        return () => {
          try { disposeSidebar?.(); } catch { /* unload best effort */ }
          try { disposeMain?.(); } catch { /* unload best effort */ }
        };
      }, 'dsh-library: slots');
    }

    exports.name = NS;
    exports.inject = ['slots', 'layout'];
    exports.apply = apply;
    exports.__test = {
      PANEL_ID, CSS, LibraryPanel, LibraryIcon, Icon, AddDialog, EmptyState, uiState,
      apiGet, apiPost,
    };
    return module.exports;
  },
});
