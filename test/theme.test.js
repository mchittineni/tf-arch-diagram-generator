import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { applyTheme, getStoredTheme, initTheme, normalizeTheme, storeTheme, THEME_STORAGE_KEY, toggleTheme } from '../src/theme.js';

function makeDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost:5173/',
    pretendToBeVisual: true
  });
  const { window } = dom;
  global.window = window;
  global.document = window.document;
  global.localStorage = window.localStorage;
  global.Blob = window.Blob;
  global.FileReader = window.FileReader;
  global.URL = window.URL;
  if (!window.URL.createObjectURL) {
    window.URL.createObjectURL = () => 'blob:mock';
    window.URL.revokeObjectURL = () => {};
  }
  global.alert = (message) => { throw new Error(`unexpected alert(): ${message}`); };
  global.fetch = async () => ({ ok: false, status: 404, headers: new Map() });
  window.HTMLAnchorElement.prototype.click = function () { window.__downloads = (window.__downloads || 0) + 1; };
  window.localStorage.clear();
  return dom;
}

const fresh = (path) => import(`../src/${path}?t=${Date.now()}-${Math.random()}`);

async function mountApp() {
  const dom = makeDom();
  const { App } = await fresh('app.js');
  const app = new App();
  await new Promise(r => setTimeout(r, 0));
  return { app, window: dom.window, document: dom.window.document };
}

test('theme helpers normalize, store and apply theme', () => {
  const dom = makeDom();
  const storage = dom.window.localStorage;

  assert.equal(normalizeTheme('light'), 'light');
  assert.equal(normalizeTheme('dark'), 'dark');
  assert.equal(normalizeTheme('nope'), 'dark');

  assert.equal(getStoredTheme(storage), 'dark');
  storeTheme('light', storage);
  assert.equal(storage.getItem(THEME_STORAGE_KEY), 'light');
  assert.equal(getStoredTheme(storage), 'light');

  applyTheme('light', dom.window.document.documentElement);
  assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
  assert.equal(dom.window.document.documentElement.style.colorScheme, 'light');

  assert.equal(toggleTheme('dark'), 'light');
  assert.equal(toggleTheme('light'), 'dark');

  storage.setItem(THEME_STORAGE_KEY, 'light');
  assert.equal(initTheme(), 'light');
  assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
});

test('app renders a theme toggle and persists the selected theme', async () => {
  const { document } = await mountApp();

  const toggle = document.getElementById('btn-toggle-theme');
  assert.ok(toggle, 'theme toggle should be rendered');
  assert.match(toggle.textContent, /Light mode/);
  assert.equal(document.documentElement.dataset.theme, 'dark');

  toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(window.localStorage.getItem(THEME_STORAGE_KEY), 'light');
  assert.match(document.getElementById('btn-toggle-theme').textContent, /Dark mode/);

  // Theme persists across a fresh app mount.
  document.body.innerHTML = '<div id="app"></div>';
  const { App } = await import('../src/app.js');
  const app2 = new App();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(app2.theme, 'light');
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.match(document.getElementById('btn-toggle-theme').textContent, /Dark mode/);
});

test('theme toggle refreshes diagram rendering without breaking selection', async () => {
  const { app, document } = await mountApp();
  const node = document.querySelector('.diagram-node');
  assert.ok(node);
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const selectedId = app.diagramCanvas.selectedNodeId;
  assert.ok(selectedId);

  document.getElementById('btn-toggle-theme').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(document.documentElement.dataset.theme, 'light');
  const selected = document.querySelector('.diagram-node.selected');
  assert.ok(selected, 'selected node should still be rendered');
  assert.equal(selected.getAttribute('data-id'), selectedId);
  const card = document.querySelector('.diagram-node .node-card');
  assert.equal(card.getAttribute('fill'), '#ffffff');
});
