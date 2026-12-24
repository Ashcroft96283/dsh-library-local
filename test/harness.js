/**
 * Browser harness for the hand-written client bundle. It emulates just enough
 * of DSH's module loader and slot registry to mount the real LibraryPanel.
 * Run through `pnpm run preview` (or scripts/preview-server.mjs).
 */
import React from 'react';
import { createRoot } from 'react-dom/client';

const captured = {};
window.__ModuleLoader__ = {
  load(definition) { captured.definition = definition; },
};

// The bundle is a classic IIFE-style script. esbuild rewrites this require into
// the bundled module initializer, after __ModuleLoader__ is installed.
require('../client.js');

if (!captured.definition || typeof captured.definition.factory !== 'function') {
  throw new Error('client bundle did not register a factory');
}
const client = captured.definition.factory((id) => {
  if (id === 'react') return React;
  throw new Error('unexpected baseline module: ' + id);
});

const registrations = {};
let styleDisposed = false;
const fakeCtx = {
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === 'function') registrations.__cleanups = (registrations.__cleanups || []).concat(dispose);
  },
  slots: {
    inject(_name, factory) {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    register(options, component) {
      if (options.name === 'main') registrations.main = { options, component };
      else if (options.name === 'sidebar.panellist') registrations.sidebar = { options, component };
      return () => {};
    },
  },
  layout: {
    panelInfo: { getSnapshot: () => ({ activePanelId: 'library' }) },
    selectPanel() {},
  },
};
client.apply(fakeCtx);
if (!registrations.main || !registrations.sidebar) throw new Error('slot registrations missing');
if (registrations.main.options.key !== registrations.sidebar.options.id) {
  throw new Error('main key and sidebar id differ');
}

const params = new URLSearchParams(location.search);
const initial = params.get('initial');
if (initial === 'all') client.__test.uiState.tab = 'all';
else if (initial === 'favorites') client.__test.uiState.tab = 'favorites';
else if (initial === 'recommended') client.__test.uiState.tab = 'recommended';
if (params.get('mode') === 'ask') client.__test.uiState.mode = 'ask';
if (params.get('empty') === '1') client.__test.uiState.tab = 'favorites';

const face = registrations.main.options.inject ? registrations.main.options.inject() : {};
const target = document.getElementById('root');
createRoot(target).render(React.createElement(registrations.main.component, face));

window.__harness = {
  registrations,
  client,
  getStyleDisposed: () => styleDisposed,
};
