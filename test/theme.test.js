import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { applyTheme, getStoredTheme, normalizeTheme, storeTheme, THEME_STORAGE_KEY, toggleTheme } from '../src/theme.js';
import { buildSvgDefs, getDiagramPalette, renderContainers, renderEdges, renderStandaloneSvg } from '../src/canvas/svgRenderer.js';
import { computeArchitectureLayout } from '../src/canvas/layoutEngine.js';
import { parseTerraformPlan } from '../src/parser/tfPlanParser.js';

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

const fresh = (path) => import(`../src/${path}`);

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
});

test('theme helpers tolerate blocked localStorage access', () => {
  const blockedWindow = {};
  Object.defineProperty(blockedWindow, 'localStorage', {
    get() { throw new Error('Denied'); }
  });

  const previousWindow = global.window;
  const previousDocument = global.document;
  try {
    global.window = blockedWindow;
    global.document = undefined;
    assert.equal(getStoredTheme(), 'dark');
    assert.equal(storeTheme('light'), 'light');
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }

  const blockedStorage = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); }
  };
  assert.equal(getStoredTheme(blockedStorage), 'dark');
  assert.equal(storeTheme('dark', blockedStorage), 'dark');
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

test('theme toggle preserves keyboard focus and updates accessible labels', async () => {
  const { document } = await mountApp();

  const toggle = document.getElementById('btn-toggle-theme');
  toggle.focus();
  assert.equal(document.activeElement, toggle, 'toggle should be focused before activation');

  toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  const updatedToggle = document.getElementById('btn-toggle-theme');
  assert.equal(document.activeElement, updatedToggle, 'focus should remain on the theme toggle');
  assert.equal(updatedToggle.getAttribute('aria-label'), 'Switch to dark mode');
  assert.equal(updatedToggle.getAttribute('title'), 'Switch to dark mode');
  assert.match(updatedToggle.textContent, /Dark mode/);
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

test('diagram palette and SVG rendering use theme-aware colors', () => {
  const dark = getDiagramPalette('dark');
  const light = getDiagramPalette('light');

  assert.equal(dark.background, '#0b1120');
  assert.equal(light.background, '#f8fafc');
  assert.equal(dark.edgeStroke, 'rgba(148, 163, 184, 0.35)');
  assert.equal(light.edgeStroke, 'rgba(100, 116, 139, 0.45)');
  assert.notEqual(dark.interactive, light.interactive);

  const neutralEdge = [{
    id: 'e1',
    source: 'a',
    target: 'b',
    label: 'traffic',
    type: 'solid',
    srcPos: { x: 0, y: 0 },
    tgtPos: { x: 100, y: 100 }
  }];
  const dependencyEdge = [{
    id: 'e2',
    source: 'a',
    target: 'b',
    label: 'reads',
    type: 'dependency',
    srcPos: { x: 0, y: 0 },
    tgtPos: { x: 100, y: 100 }
  }];

  const darkNeutral = renderEdges(neutralEdge, { palette: dark });
  const lightNeutral = renderEdges(neutralEdge, { palette: light });
  assert.match(darkNeutral, /rgba\(148, 163, 184, 0\.35\)/);
  assert.match(lightNeutral, /rgba\(100, 116, 139, 0\.45\)/);

  const darkDependency = renderEdges(dependencyEdge, { palette: dark });
  const lightDependency = renderEdges(dependencyEdge, { palette: light });
  assert.match(darkDependency, /#a5b4fc/);
  assert.match(lightDependency, /#a5b4fc/);

  const subnet = {
    id: 'subnet-1',
    type: 'subnet',
    tier: 'public',
    x: 10,
    y: 20,
    width: 120,
    height: 80,
    title: 'public-subnet',
    subtitle: '10.0.1.0/24'
  };
  const darkSubnet = renderContainers([subnet], { palette: dark });
  const lightSubnet = renderContainers([subnet], { palette: light });
  assert.match(darkSubnet, /#38bdf8/);
  assert.match(lightSubnet, /#0369a1/);
  assert.notEqual(darkSubnet, lightSubnet);
});

test('standalone SVG export uses the active theme palette and keeps semantic colors', () => {
  const layout = {
    bounds: { width: 400, height: 300 },
    containers: [],
    edges: [{
      id: 'e1',
      source: 'a',
      target: 'b',
      label: 'security',
      type: 'security',
      srcPos: { x: 10, y: 10 },
      tgtPos: { x: 120, y: 120 }
    }],
    nodes: [{
      id: 'aws_s3_bucket.logs',
      name: 'logs',
      type: 'aws_s3_bucket',
      action: 'create',
      x: 20,
      y: 20,
      width: 180,
      height: 72,
      icon: { svg: '<svg viewBox="0 0 24 24"></svg>', name: 'S3', categoryColor: '#16a34a', categoryKey: 'storage', providerName: 'AWS' }
    }]
  };

  const darkSvg = renderStandaloneSvg(layout, { theme: 'dark', title: 'Dark' });
  const lightSvg = renderStandaloneSvg(layout, { theme: 'light', title: 'Light' });

  assert.match(darkSvg, /fill="#0b1120"/);
  assert.match(lightSvg, /fill="#f8fafc"/);
  assert.match(darkSvg, /#38bdf8/);
  assert.match(lightSvg, /#0284c7/);
  assert.match(darkSvg, /#f59e0b/);
  assert.match(lightSvg, /#f59e0b/);
  assert.match(lightSvg, /#10b981/);

  const defs = buildSvgDefs(getDiagramPalette('light'));
  assert.match(defs, /arrowhead-active/);
  assert.match(defs, /#0284c7/);
});

// Composite translucent backgrounds before checking WCAG small-text contrast.
function rgba(color) {
  if (color.startsWith('#')) return [...color.slice(1).match(/../g).map(c => parseInt(c, 16)), 1];
  const parts = color.match(/[\d.]+/g).map(Number);
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

function composite(foreground, background) {
  const [r, g, b, a] = foreground;
  return [r, g, b].map((channel, i) => channel * a + background[i] * (1 - a));
}

function contrast(foreground, background) {
  const luminance = rgb => rgb.slice(0, 3).map(c => {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('light theme provider labels and action text meet small-text contrast', async () => {
  const { document, window } = await mountApp();
  const style = document.createElement('style');
  style.textContent = readFileSync(new NodeURL('../src/index.css', import.meta.url), 'utf8');
  document.head.append(style);
  const select = document.getElementById('template-select');
  select.value = 'multiCloud';
  select.dispatchEvent(new window.Event('change'));

  const labels = [...document.querySelectorAll('.nav-provider-badge, .provider-chip:not([data-provider="all"])')];
  assert.equal(labels.length, 6);
  const darkColors = labels.map(label => window.getComputedStyle(label).color);
  const dotColors = labels.map(label => window.getComputedStyle(label.querySelector('.provider-dot')).backgroundColor);
  assert.deepEqual(darkColors, dotColors, 'dark theme keeps provider text in its brand colour');

  document.getElementById('btn-toggle-theme').click();
  function backgroundOf(element) {
    const parent = element.parentElement ? backgroundOf(element.parentElement) : [255, 255, 255];
    return composite(rgba(window.getComputedStyle(element).backgroundColor), parent);
  }

  const actions = [...document.querySelectorAll('.nav-stats-bar .stat-pill, .action-filter-btn:not([data-action="all"])')];
  assert.equal(actions.length, 8);
  for (const label of [...labels, ...actions]) {
    const ratio = contrast(rgba(window.getComputedStyle(label).color), backgroundOf(label));
    assert.ok(ratio >= 4.5, `${label.textContent.trim()} contrast: ${ratio.toFixed(2)}:1`);
  }
  assert.deepEqual(labels.map(label => window.getComputedStyle(label.querySelector('.provider-dot')).backgroundColor), dotColors);
  document.getElementById('btn-toggle-theme').click();
  assert.deepEqual(labels.map(label => window.getComputedStyle(label).color), darkColors);
});

test('exported light SVG cloud titles contrast with tinted provider bands', () => {
  const layout = {
    bounds: { width: 400, height: 300 },
    containers: ['#FF9900', '#4285F4', '#0078D4'].map((accentColor, i) => ({
      id: `cloud-${i}`, type: 'cloud', title: `Cloud ${i}`, accentColor,
      x: 0, y: i * 100, width: 400, height: 100
    })),
    edges: [], nodes: []
  };
  for (const theme of ['light', 'dark']) {
    const svg = renderStandaloneSvg(layout, { theme });
    const { document } = new JSDOM(svg, { contentType: 'image/svg+xml' }).window;
    const bands = [...document.querySelectorAll('.container-cloud')];
    assert.equal(bands.length, 3);
    bands.forEach((band, i) => {
      const [body, header] = band.querySelectorAll('rect');
      const color = band.querySelector('text').getAttribute('fill');
      if (theme === 'dark') {
        assert.equal(color, layout.containers[i].accentColor);
      } else {
        const background = composite(rgba(header.getAttribute('fill')),
          composite(rgba(body.getAttribute('fill')), rgba(getDiagramPalette(theme).background)));
        assert.ok(contrast(rgba(color), background) >= 4.5);
      }
    });
  }
});

test('the notice of an unfinished plan fits the drawing and is readable in both themes', () => {
  const plan = { errored: true, complete: false, resource_changes: [{ address: 'aws_sqs_queue.q', type: 'aws_sqs_queue', name: 'q', change: { actions: ['create'], before: null, after: {} } }] };
  const layout = computeArchitectureLayout(parseTerraformPlan(plan));
  for (const theme of ['dark', 'light']) {
    const svg = renderStandaloneSvg(layout, { theme });
    const [, y, fill, text] = /<text class="plan-notice" x="40" y="(\d+)" fill="(#\w{6})"[^>]*>([^<]*)</.exec(svg);
    const background = /<rect [^>]*fill="(#\w{6})"/.exec(svg)[1];
    assert.ok(contrast(rgba(fill), rgba(background)) >= 4.5, `${theme} contrast`);
    assert.match(text, /^Incomplete plan/);
    assert.ok(Number(y) < 26 + Math.min(...layout.containers.map(c => c.y), ...layout.nodes.map(n => n.y)), 'above the drawing');
  }
  // A layout that someone builds without the two fields.
  assert.doesNotMatch(renderStandaloneSvg({ ...layout, errored: undefined, complete: undefined }), /plan-notice|Partial plan/);
  const narrow = renderStandaloneSvg({ ...layout, bounds: { ...layout.bounds, width: 300 } });
  assert.match(narrow, /class="plan-notice"[^>]*>Incomplete plan[^<]*…</);
});
