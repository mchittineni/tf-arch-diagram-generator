import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { planForViewer } from '../src/parser/sensitiveValues.js';

/**
 * Renders the real application shell in jsdom.
 *
 * These are the tests that catch a blank page: the unit tests all pass while
 * the browser shows nothing if the App constructor throws, so here we assert on
 * what actually ends up in the DOM.
 */
async function mountApp({ planResponse, matchMedia } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost:5173/',
    pretendToBeVisual: true
  });

  const { window } = dom;
  if (matchMedia) window.matchMedia = matchMedia;
  const consoleErrors = [];

  global.window = window;
  global.document = window.document;
  global.Blob = window.Blob;
  global.XMLSerializer = window.XMLSerializer;
  global.URL = window.URL;
  global.alert = (message) => { throw new Error(`unexpected alert(): ${message}`); };
  global.fetch = async () => planResponse ?? { ok: false, status: 404, headers: new Map() };

  const originalError = console.error;
  console.error = (...args) => consoleErrors.push(args.join(' '));

  // Surface anything the constructor throws asynchronously.
  const uncaught = [];
  window.addEventListener('error', (event) => uncaught.push(event.message));

  const { App } = await import('../src/app.js');
  const app = new App();
  // Let bootstrap()'s awaited fetch settle.
  await new Promise(resolve => setTimeout(resolve, 0));

  console.error = originalError;
  return { app, window, document: window.document, consoleErrors, uncaught };
}

test('the app renders its navbar, sidebar and diagram on load', async () => {
  const { document, consoleErrors, uncaught } = await mountApp();

  assert.deepEqual(uncaught, [], 'no uncaught errors during startup');
  assert.deepEqual(consoleErrors, [], 'no console errors during startup');

  const navbar = document.querySelector('#navbar-container .navbar');
  assert.ok(navbar, 'navbar should be rendered');
  assert.match(navbar.textContent, /Terraform Architecture Visualizer/);

  const sidebar = document.querySelector('#sidebar-container .sidebar-header');
  assert.ok(sidebar, 'sidebar should be rendered');
  assert.ok(
    document.querySelectorAll('#sidebar-container .resource-tree-item').length > 0,
    'sidebar should list resources'
  );

  assert.ok(document.querySelector('#main-svg'), 'diagram SVG should exist');
  assert.ok(
    document.querySelectorAll('#nodes-layer .diagram-node').length > 0,
    'diagram should render resource nodes'
  );
  assert.ok(
    document.querySelectorAll('#containers-layer .container-network').length > 0,
    'diagram should render the VPC container'
  );
});

test('the canvas controls survive canvas initialisation and stay wired', async () => {
  const { document } = await mountApp();

  // Regression guard: DiagramCanvas used to overwrite the whole canvas
  // container, destroying these controls and throwing on bind.
  for (const id of ['btn-zoom-in', 'btn-zoom-out', 'btn-fit-screen', 'btn-reset-view']) {
    assert.ok(document.getElementById(id), `#${id} must still be in the DOM`);
  }
  assert.ok(document.querySelector('.legend-overlay'), 'legend should survive');
  assert.ok(document.querySelector('#canvas-container #main-svg'), 'canvas mounts inside the container');
});

test('zoom controls change the canvas transform', async () => {
  const { document } = await mountApp();
  const viewport = document.getElementById('viewport-group');
  const before = viewport.getAttribute('transform');

  document.getElementById('btn-zoom-in').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.notEqual(viewport.getAttribute('transform'), before, 'zoom in should change the transform');
});

test('switching template re-renders the diagram for another cloud', async () => {
  const { document, window } = await mountApp();

  const select = document.getElementById('template-select');
  select.value = 'azureAks';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));

  const nodeText = document.querySelector('#nodes-layer').textContent;
  assert.match(nodeText, /kubernetes|Kubernetes/, 'Azure resources should now be on the canvas');
});

test('switching plans clears the selected resource and closes the inspector', async () => {
  const { app, document, window } = await mountApp();
  document.querySelector('.resource-tree-item').click();
  assert.ok(app.inspector.currentNode);

  const select = document.getElementById('template-select');
  select.value = 'azureAks';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));

  assert.equal(app.diagramCanvas.selectedNodeId, null);
  assert.equal(app.inspector.currentNode, null);
  assert.ok(document.querySelector('#inspector-container').classList.contains('hidden'));
  assert.equal(document.querySelectorAll('.diagram-node.dim').length, 0);
});

test('a new plan starts with the same unfiltered view as the rebuilt sidebar', async () => {
  const { app, document, window } = await mountApp();
  app.diagramCanvas.setFilterProvider('aws');
  document.querySelector('.category-filter-item:not(.active)').click();
  document.querySelector('.action-filter-btn[data-action="delete"]').click();
  const search = document.getElementById('sidebar-search-input');
  search.value = 'not-in-any-plan';
  search.dispatchEvent(new window.Event('input'));
  assert.ok(document.querySelector('.diagram-node[opacity="0.2"]'));

  const select = document.getElementById('template-select');
  select.value = 'azureAks';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));

  assert.equal(app.diagramCanvas.filterProvider, 'all');
  assert.equal(app.diagramCanvas.filterCategory, 'all');
  assert.equal(app.diagramCanvas.filterAction, 'all');
  assert.equal(app.diagramCanvas.searchTerm, '');
  assert.equal(document.querySelectorAll('.diagram-node[opacity="0.2"]').length, 0);
});

test('a plan served by the CLI is loaded instead of the demo template', async () => {
  const plan = {
    resource_changes: [{
      address: 'google_storage_bucket.served',
      type: 'google_storage_bucket',
      name: 'served',
      change: { actions: ['create'], after: { name: 'served-bucket' } }
    }]
  };

  const title = 'Production <EU> & QA';
  const { app, document, window } = await mountApp({
    planResponse: {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ title, plan })
    }
  });

  assert.equal(app.parsedPlan.nodes.length, 1);
  assert.equal(app.parsedPlan.nodes[0].address, 'google_storage_bucket.served');
  assert.match(document.querySelector('#nodes-layer').textContent, /served/);
  const custom = () => document.querySelector('#template-select option[value="custom"]');
  assert.equal(custom().textContent, title);
  assert.ok(custom().selected);
  assert.ok(document.title.includes(title));

  const choose = key => {
    const select = document.getElementById('template-select');
    select.value = key;
    select.dispatchEvent(new window.Event('change'));
  };
  choose('azureAks');
  assert.equal(custom().textContent, title);
  assert.ok(!custom().selected);
  assert.ok(!document.title.includes(title));
  choose('custom');
  assert.ok(custom().selected);
  assert.ok(document.title.includes(title));
  assert.equal(app.parsedPlan.nodes[0].address, 'google_storage_bucket.served');
});

test('a dev-server HTML fallback for plan.json falls back to the demo plan', async () => {
  // Vite answers unknown paths with index.html and HTTP 200, so an ok response
  // is not proof that a plan was served.
  const { app, consoleErrors } = await mountApp({
    planResponse: {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/html']]),
      json: async () => { throw new SyntaxError('Unexpected token <'); }
    }
  });

  assert.ok(app.parsedPlan.nodes.length > 1, 'should have loaded the demo plan');
  assert.deepEqual(consoleErrors, [], 'the HTML fallback must not log an error');
});

test('bootstrap falls back to the demo plan when fetching plan.json fails', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost:5173/',
    pretendToBeVisual: true
  });

  const { window } = dom;
  const consoleErrors = [];
  const uncaught = [];

  global.window = window;
  global.document = window.document;
  global.Blob = window.Blob;
  global.XMLSerializer = window.XMLSerializer;
  global.URL = window.URL;
  global.alert = (message) => { throw new Error(`unexpected alert(): ${message}`); };
  global.fetch = async () => { throw new Error('network down'); };

  const originalError = console.error;
  console.error = (...args) => consoleErrors.push(args.join(' '));
  window.addEventListener('error', (event) => uncaught.push(event.message));

  const { App } = await import('../src/app.js');
  const app = new App();
  await new Promise(resolve => setTimeout(resolve, 0));

  console.error = originalError;

  assert.ok(app.parsedPlan.nodes.length > 1, 'should have loaded the demo plan');
  assert.deepEqual(uncaught, [], 'no uncaught errors during startup');
  assert.deepEqual(consoleErrors, [], 'network failure should not log an error');
});

test('missing canvas controls are warned about without breaking initialization', async () => {
  const { app, document } = await mountApp();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  // Remove a control and re-run binding to exercise the defensive guard.
  const btn = document.getElementById('btn-zoom-in');
  btn.remove();
  app.bindCanvasControls();

  console.warn = originalWarn;
  assert.ok(warnings.some((msg) => msg.includes('btn-zoom-in')), 'missing control should be reported');
  assert.ok(document.querySelector('#main-svg'), 'diagram should still render');
  assert.ok(app.diagramCanvas, 'canvas should still initialize');
});

test('the sidebar starts closed on a phone and open on a wider screen', async () => {
  const start = (matches) => mountApp({ matchMedia: () => ({ matches, addEventListener() {} }) });

  const phone = await start(true);
  const sidebar = phone.document.querySelector('#sidebar-container');
  assert.ok(sidebar.classList.contains('collapsed'), 'closed on a phone');
  phone.document.querySelector('#btn-toggle-sidebar').click();
  assert.ok(!sidebar.classList.contains('collapsed'), 'the menu button still opens it');

  const desktop = await start(false);
  assert.ok(!desktop.document.querySelector('#sidebar-container').classList.contains('collapsed'), 'open on a wider screen');
});

test('the header buttons keep a text label when only the icon is shown', async () => {
  const { document } = await mountApp();
  for (const [id, label] of [['btn-import-plan', 'Import Plan'], ['btn-export-diagram', 'Export SVG']]) {
    assert.equal(document.querySelector(`#${id} .btn-label`)?.textContent, label);
  }
  assert.equal(document.querySelector('#template-select').getAttribute('aria-label'), 'Choose a plan');
});

test('the viewer says when the served or imported plan is not finished', async () => {
  const resource_changes = [{ address: 'aws_vpc.v', type: 'aws_vpc', name: 'v', change: { actions: ['create'], before: null, after: {} } }];
  // What `tf-arch serve` sends for a plan that failed halfway.
  const plan = JSON.parse(JSON.stringify(planForViewer({ errored: true, complete: false, resource_changes })));
  const { app, document } = await mountApp({
    planResponse: { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), json: async () => ({ title: 'Failed', plan }) }
  });
  const notice = document.querySelector('#plan-notice');
  assert.equal(notice.getAttribute('role'), 'status');
  assert.match(notice.textContent, /^Incomplete plan: Terraform failed/);

  app.loadPlan(planForViewer({ complete: false, resource_changes }), 'Targeted', 'custom');
  assert.match(notice.textContent, /^Partial plan/);
  assert.throws(() => app.loadPlan('not json', 'Broken', 'custom'));
  assert.match(notice.textContent, /^Partial plan/, 'a rejected import keeps the notice of the plan on screen');

  app.loadPlan({ complete: true, resource_changes }, 'Finished', 'custom');
  assert.equal(notice.textContent, '');
});
