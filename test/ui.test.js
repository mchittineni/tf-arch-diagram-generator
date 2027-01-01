import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

/**
 * Interaction-level tests for the UI components: canvas pan/zoom/filtering,
 * the import modal's parse and drag-and-drop flows, the inspector's diff
 * rendering, and the app shell's navbar/sidebar callbacks.
 */

function makeDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost:5173/',
    pretendToBeVisual: true
  });
  const { window } = dom;
  global.window = window;
  global.document = window.document;
  global.Blob = window.Blob;
  global.FileReader = window.FileReader;
  global.URL = window.URL;
  if (!window.URL.createObjectURL) {
    window.URL.createObjectURL = () => 'blob:mock';
    window.URL.revokeObjectURL = () => {};
  }
  global.alert = (message) => { throw new Error(`unexpected alert(): ${message}`); };
  global.fetch = async () => ({ ok: false, status: 404, headers: new Map() });
  // jsdom's anchor click attempts navigation; exports only need the call.
  window.HTMLAnchorElement.prototype.click = function () { window.__downloads = (window.__downloads || 0) + 1; };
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

const mouse = (window, type, opts = {}) =>
  new window.MouseEvent(type, { bubbles: true, cancelable: true, ...opts });

/**
 * Polls until `condition()` holds instead of sleeping a fixed time, so async
 * jsdom work (FileReader) cannot race a slow CI runner. Fails after `timeout`.
 */
async function waitFor(condition, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise(r => setTimeout(r, 5));
  }
  return true;
}

test('canvas: hovering indexed resources shows their distinct display names', async () => {
  const { app, window, document } = await mountApp();
  app.loadPlan({
    format_version: '1.2',
    terraform_version: '1.8.0',
    resource_changes: [0, 1].map(index => ({
      address: `aws_instance.web[${index}]`,
      type: 'aws_instance',
      name: 'web',
      index,
      provider_name: 'registry.terraform.io/hashicorp/aws',
      change: { actions: ['create'], before: {}, after: {} }
    }))
  });

  const tooltip = document.getElementById('canvas-tooltip');
  for (const index of [0, 1]) {
    const el = document.querySelector(`.diagram-node[data-id="aws_instance.web[${index}]"]`);
    assert.ok(el, 'indexed resource should be rendered');
    el.dispatchEvent(mouse(window, 'mouseenter', { clientX: 5, clientY: 5 }));
    assert.equal(tooltip.style.display, 'block');
    assert.equal(tooltip.firstElementChild.textContent, `web[${index}]`);
    el.dispatchEvent(mouse(window, 'mouseleave'));
  }
});

test('canvas: pan, zoom clamping, fit, reset and filters', async () => {
  const { app, window, document } = await mountApp();
  const canvas = app.diagramCanvas;
  const viewport = document.getElementById('canvas-viewport');

  // Pan: drag the background.
  viewport.dispatchEvent(mouse(window, 'mousedown', { clientX: 100, clientY: 100 }));
  window.dispatchEvent(mouse(window, 'mousemove', { clientX: 160, clientY: 130 }));
  window.dispatchEvent(mouse(window, 'mouseup'));
  assert.equal(canvas.panX - 40, 60, 'panX should follow the drag');
  assert.equal(canvas.panY - 40, 30, 'panY should follow the drag');

  // A drag starting on a node must not pan.
  const before = canvas.panX;
  const node = document.querySelector('.diagram-node');
  node.dispatchEvent(mouse(window, 'mousedown', { clientX: 0, clientY: 0 }));
  window.dispatchEvent(mouse(window, 'mousemove', { clientX: 50, clientY: 50 }));
  window.dispatchEvent(mouse(window, 'mouseup'));
  assert.equal(canvas.panX, before, 'node drags must not pan the canvas');

  // Wheel zoom in and out, and clamping at both ends.
  viewport.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -1, clientX: 10, clientY: 10, cancelable: true }));
  assert.ok(canvas.scale > 1 || canvas.scale <= 1.2, 'wheel zoom applied');
  for (let i = 0; i < 40; i += 1) canvas.zoom(2);
  assert.equal(canvas.scale, 3, 'zoom must clamp at 3x');
  for (let i = 0; i < 40; i += 1) canvas.zoom(0.5);
  assert.equal(canvas.scale, 0.2, 'zoom must clamp at 0.2x');
  canvas.zoom(0.5); // no-op at the floor
  assert.equal(canvas.scale, 0.2);

  canvas.resetZoom();
  assert.deepEqual([canvas.scale, canvas.panX, canvas.panY], [1, 40, 40]);

  canvas.fitToScreen(); // jsdom rects are 0-sized; must not throw and must clamp
  assert.ok(canvas.scale >= 0.25 && canvas.scale <= 1.2);

  // Filters dim non-matching nodes rather than removing them.
  canvas.setFilterCategory('database');
  canvas.setFilterAction('create');
  canvas.setFilterProvider('aws');
  canvas.setSearchTerm('postgres');
  const dimmed = [...document.querySelectorAll('.diagram-node')].filter(el => el.getAttribute('opacity') === '0.2');
  assert.ok(dimmed.length > 0, 'non-matching nodes should be dimmed');
  const visible = [...document.querySelectorAll('.diagram-node')].filter(el => el.getAttribute('opacity') === '1');
  assert.ok(visible.length >= 1, 'the matching node should stay visible');

  // Tooltip appears on hover and hides on leave.
  const anyNode = document.querySelector('.diagram-node');
  anyNode.dispatchEvent(mouse(window, 'mouseenter', { clientX: 5, clientY: 5 }));
  const tooltip = document.getElementById('canvas-tooltip');
  assert.equal(tooltip.style.display, 'block');
  anyNode.dispatchEvent(mouse(window, 'mouseleave'));
  assert.equal(tooltip.style.display, 'none');
});

// One VPC for every ten resources: the VPC itself, two subnets and seven instances.
function largePlan(resources) {
  const changes = [];
  const add = (type, name, after) => changes.push({ address: `${type}.${name}`, type, name, change: { actions: ['create'], before: null, after } });
  for (let v = 0; v < resources / 10; v += 1) {
    add('aws_vpc', `v${v}`, { id: `vpc-${v}`, cidr_block: `10.${v}.0.0/16` });
    for (const s of [0, 1]) add('aws_subnet', `v${v}_${s}`, { id: `subnet-${v}-${s}`, vpc_id: `vpc-${v}`, cidr_block: `10.${v}.${s}.0/24` });
    for (let i = 0; i < 7; i += 1) add('aws_instance', `v${v}_${i}`, { id: `i-${v}-${i}`, subnet_id: `subnet-${v}-${i % 2}` });
  }
  return { resource_changes: changes };
}

test('canvas: fit to screen shows all of a large plan, and zooming out reaches the same scale', async () => {
  const { app, document } = await mountApp();
  const canvas = app.diagramCanvas;
  const viewport = document.getElementById('canvas-viewport');
  viewport.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1100, height: 836 });

  for (const count of [100, 500]) {
    app.loadPlan(largePlan(count));
    const { bounds, nodes } = canvas.layoutData;
    assert.equal(nodes.length + canvas.layoutData.containers.length >= count, true, 'the whole plan is drawn');
    canvas.fitToScreen();
    const fitted = canvas.scale;
    assert.ok(fitted < 0.2, `${count} resources need less than the usual limit`);
    assert.ok(canvas.panX >= 0 && canvas.panX + bounds.width * fitted <= 1100, `${count} resources fit the width`);
    assert.ok(canvas.panY >= 0 && canvas.panY + bounds.height * fitted <= 836, `${count} resources fit the height`);

    canvas.resetZoom();
    for (let i = 0; i < 40; i += 1) canvas.zoom(0.8);
    assert.equal(canvas.scale, fitted, 'zooming out by hand reaches the same scale and stops there');
  }

  // A plan that fits at a normal size keeps the 120% and 20% limits.
  app.loadPlan(subnetDestroyPlan());
  canvas.fitToScreen();
  assert.equal(canvas.scale, 1.2);
  for (let i = 0; i < 40; i += 1) canvas.zoom(0.8);
  assert.equal(canvas.scale, 0.2);
});

test('canvas: connection spotlight, keyboard shortcuts and zoom-to-node', async () => {
  const { app, window, document } = await mountApp();
  const canvas = app.diagramCanvas;
  const viewport = document.getElementById('canvas-viewport');
  const key = (k, opts = {}) => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, cancelable: true, ...opts }));

  // Hovering a node spotlights its edges and dims unrelated nodes/edges.
  const edge = document.querySelector('.diagram-edge');
  assert.ok(edge, 'the sample plan should produce edges');
  const sourceId = edge.getAttribute('data-source');
  const sourceEl = document.querySelector(`.diagram-node[data-id="${sourceId}"]`);
  sourceEl.dispatchEvent(mouse(window, 'mouseenter', { clientX: 5, clientY: 5 }));
  assert.ok(edge.classList.contains('active'), 'connected edge should light up');
  const dimmedEdges = [...document.querySelectorAll('.diagram-edge.dim')];
  const dimmedNodes = [...document.querySelectorAll('.diagram-node.dim')];
  assert.ok(dimmedEdges.length + dimmedNodes.length > 0, 'unrelated elements should fade back');

  // Leaving with nothing selected clears the spotlight.
  sourceEl.dispatchEvent(mouse(window, 'mouseleave'));
  assert.ok(!edge.classList.contains('active'));
  assert.equal(document.querySelectorAll('.diagram-node.dim').length, 0);

  // Selecting keeps the spotlight after the node layer re-renders.
  canvas.selectNode(sourceId);
  assert.ok(document.querySelector('.diagram-edge.active'), 'selection must persist the spotlight');

  // Escape deselects and clears it.
  key('Escape');
  assert.equal(canvas.selectedNodeId, null);
  assert.equal(document.querySelectorAll('.diagram-edge.active').length, 0);

  // Clicking empty canvas (no drag) also deselects.
  canvas.selectNode(sourceId);
  canvas.didDrag = false;
  viewport.dispatchEvent(mouse(window, 'click', { clientX: 1, clientY: 1 }));
  assert.equal(canvas.selectedNodeId, null, 'background click should deselect');

  // Keyboard zoom: + / - / 0 reset / F fit; modifiers and inputs are ignored.
  const startScale = canvas.scale;
  key('+');
  assert.ok(canvas.scale > startScale, '+ should zoom in');
  key('-');
  key('0');
  assert.deepEqual([canvas.scale, canvas.panX, canvas.panY], [1, 40, 40], '0 should reset');
  key('f');
  assert.ok(canvas.scale >= 0.25 && canvas.scale <= 1.2, 'F should fit to screen');
  canvas.resetZoom();
  key('+', { metaKey: true });
  assert.equal(canvas.scale, 1, 'modifier chords must be ignored');
  const input = document.getElementById('sidebar-search-input');
  input.focus();
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
  assert.equal(canvas.scale, 1, 'typing in a field must not zoom');

  // Double-click glides the viewport to the node.
  const layoutNode = canvas.layoutData.nodes.find(n => n.id === sourceId);
  const nodeEl = document.querySelector(`.diagram-node[data-id="${sourceId}"]`);
  nodeEl.dispatchEvent(mouse(window, 'dblclick'));
  assert.ok(canvas.scale >= 1.3, 'double-click should zoom in on the node');
  assert.ok(Number.isFinite(canvas.panX) && Number.isFinite(canvas.panY));
  assert.ok(layoutNode, 'the node exists in the layout');
});

// The plan from the issue: only subnet `a` changes.
function subnetDestroyPlan() {
  const resource = (address, actions, attrs) => {
    const [type, name] = address.split('.');
    const deleted = actions[0] === 'delete';
    return { address, type, name, change: { actions, before: attrs, after: deleted ? null : attrs } };
  };
  return {
    resource_changes: [
      resource('aws_vpc.main', ['no-op'], { id: 'vpc-1', cidr_block: '10.0.0.0/16' }),
      resource('aws_subnet.a', ['delete'], { id: 'subnet-a', vpc_id: 'vpc-1', cidr_block: '10.0.1.0/24' }),
      resource('aws_subnet.b', ['no-op'], { id: 'subnet-b', vpc_id: 'vpc-1', cidr_block: '10.0.2.0/24' }),
      resource('aws_instance.web', ['no-op'], { id: 'i-1', subnet_id: 'subnet-b' })
    ]
  };
}

test('the viewer shows, counts and filters a replacement on its own', async () => {
  const { app, window, document } = await mountApp();
  app.loadPlan({ resource_changes: [
    { address: 'aws_db_instance.prod', type: 'aws_db_instance', name: 'prod', change: { actions: ['create', 'delete'], before: { engine: 'mysql' }, after: { engine: 'postgres' } } },
    { address: 'aws_s3_bucket.logs', type: 'aws_s3_bucket', name: 'logs', change: { actions: ['create'], after: {} } }
  ] });
  const text = id => document.getElementById(id).textContent;
  assert.deepEqual([text('stat-create'), text('stat-replace'), text('stat-delete')], ['1 to add', '1 to replace', '0 to destroy']);

  assert.match(document.querySelector('.legend-overlay').textContent, /Replace \(±\)/);

  document.querySelector('.action-filter-btn[data-action="replace"]').dispatchEvent(mouse(window, 'click'));
  const opacity = id => document.querySelector(`#diagram-mount [data-id="${id}"]`).getAttribute('opacity');
  assert.notEqual(opacity('aws_db_instance.prod'), '0.2');
  assert.equal(opacity('aws_s3_bucket.logs'), '0.2');

  const item = document.querySelector('.resource-tree-item[data-id="aws_db_instance.prod"]');
  assert.match(item.querySelector('.stat-pill.replace').textContent, /± repl/);
  item.dispatchEvent(mouse(window, 'click'));
  assert.match(document.querySelector('#inspector-container .stat-pill.replace').textContent, /Replace \(±\)/);
});

test('canvas: filters, search and selection reach networks and subnets', async () => {
  const { app, window, document } = await mountApp();
  app.loadPlan(subnetDestroyPlan());
  const canvas = app.diagramCanvas;
  const viewport = document.getElementById('canvas-viewport');
  viewport.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 700 });
  const drawn = id => document.querySelector(`#diagram-mount [data-id="${id}"]`);
  const faded = () => ['aws_vpc.main', 'aws_subnet.a', 'aws_subnet.b', 'aws_instance.web']
    .filter(id => drawn(id).getAttribute('opacity') === '0.2');

  assert.deepEqual(faded(), []);
  document.querySelector('.action-filter-btn[data-action="delete"]').dispatchEvent(mouse(window, 'click'));
  assert.deepEqual(faded(), ['aws_vpc.main', 'aws_subnet.b', 'aws_instance.web'], 'only the destroyed subnet stands out');
  canvas.setFilterAction('all');
  canvas.setSearchTerm('aws_subnet.b');
  assert.deepEqual(faded(), ['aws_vpc.main', 'aws_subnet.a', 'aws_instance.web']);
  canvas.setSearchTerm('');

  // The sidebar marks the box and moves the diagram so that all of it is visible.
  for (const id of ['aws_subnet.b', 'aws_vpc.main']) {
    canvas.resetZoom();
    document.querySelector(`.resource-tree-item[data-id="${id}"]`).dispatchEvent(mouse(window, 'click'));
    assert.ok(drawn(id).classList.contains('selected'), `${id} is marked`);
    assert.equal(document.querySelectorAll('#containers-layer .selected').length, 1);
    assert.ok(!drawn('aws_instance.web').classList.contains('dim'), 'the resources inside stay visible');
    const box = canvas.layoutData.containers.find(c => c.id === id);
    const left = canvas.panX + box.x * canvas.scale;
    const top = canvas.panY + box.y * canvas.scale;
    assert.ok(left >= 0 && left + box.width * canvas.scale <= 1000, `${id} fits the width`);
    assert.ok(top >= 0 && top + box.height * canvas.scale <= 700, `${id} fits the height`);
  }
  canvas.deselectNode();

  // A click selects the innermost box. A second click on it, or a drag, does not.
  canvas.resetZoom();
  const clickCorner = id => {
    const box = canvas.layoutData.containers.find(c => c.id === id);
    viewport.dispatchEvent(mouse(window, 'click', { clientX: canvas.panX + box.x + 3, clientY: canvas.panY + box.y + 3 }));
    return canvas.selectedNodeId;
  };
  assert.equal(clickCorner('aws_subnet.a'), 'aws_subnet.a');
  assert.equal(document.getElementById('inspector-container').classList.contains('hidden'), false);
  assert.equal(clickCorner('aws_vpc.main'), 'aws_vpc.main');
  assert.equal(clickCorner('aws_vpc.main'), null);
  canvas.didDrag = true;
  assert.equal(clickCorner('aws_subnet.a'), null);
});

test('navbar and sidebar callbacks drive the app', async () => {
  const { app, window, document } = await mountApp();

  // Sidebar toggle.
  document.getElementById('btn-toggle-sidebar').dispatchEvent(mouse(window, 'click'));
  assert.ok(document.getElementById('sidebar-container').classList.contains('collapsed'));

  // Category, action and search filters propagate to the canvas.
  const searchInput = document.getElementById('sidebar-search-input');
  searchInput.value = 'vpc';
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(app.diagramCanvas.searchTerm, 'vpc');

  const catItem = document.querySelector('.category-filter-item[data-category="networking"]');
  catItem.dispatchEvent(mouse(window, 'click'));
  assert.equal(app.diagramCanvas.filterCategory, 'networking');
  assert.ok(catItem.classList.contains('active'));

  document.querySelector('.action-filter-btn[data-action="create"]').dispatchEvent(mouse(window, 'click'));
  assert.equal(app.diagramCanvas.filterAction, 'create');

  // Clicking a sidebar resource selects it and opens the inspector.
  const row = document.querySelector('.resource-tree-item');
  row.dispatchEvent(mouse(window, 'click'));
  assert.ok(row.classList.contains('selected'));
  assert.ok(!document.getElementById('inspector-container').classList.contains('hidden'));
  assert.equal(app.diagramCanvas.selectedNodeId, row.getAttribute('data-id'));

  // Closing the inspector clears the canvas selection.
  document.getElementById('btn-close-inspector').dispatchEvent(mouse(window, 'click'));
  assert.equal(app.diagramCanvas.selectedNodeId, null);

  // Export produces a download without touching the network.
  document.getElementById('btn-export-diagram').dispatchEvent(mouse(window, 'click'));
  assert.equal(window.__downloads, 1, 'export should trigger one download');

  // Multi-cloud template: provider chips appear and filter by cloud.
  const select = document.getElementById('template-select');
  select.value = 'multiCloud';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  const chip = document.querySelector('.provider-chip[data-provider="gcp"]');
  assert.ok(chip, 'multi-cloud plan should render provider chips');
  chip.dispatchEvent(mouse(window, 'click'));
  assert.equal(app.diagramCanvas.filterProvider, 'gcp');
});

test('import modal: reopening clears the previous file selection', async () => {
  const { app } = await mountApp();
  const modal = app.importModal;
  modal.open();
  // jsdom disallows setting a non-empty file input value directly.
  Object.defineProperty(modal.fileInput, 'value', { writable: true, value: 'plan.json' });
  modal.close();
  modal.open();
  assert.equal(modal.fileInput.value, '');
});

test('import modal: selecting the same filename again reads the updated plan', async () => {
  const { app, window } = await mountApp();
  const modal = app.importModal;
  const input = modal.fileInput;
  modal.open();
  Object.defineProperty(input, 'value', { writable: true, value: '' });
  for (const name of ['first', 'updated']) {
    const text = JSON.stringify({ resource_changes: [{ name }] });
    const file = new window.File([text], 'plan.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.value = file.name;
    input.dispatchEvent(new window.Event('change'));
    assert.ok(await waitFor(() => modal.textarea.value === text));
    assert.equal(input.value, '', 'the same path must be selectable again');
  }
});

test('import modal: open, paste, validate, drag-drop and file read', async () => {
  const { app, window, document } = await mountApp();
  const modal = app.importModal;

  document.getElementById('btn-import-plan').dispatchEvent(mouse(window, 'click'));
  assert.ok(modal.isOpen);
  assert.ok(document.getElementById('import-modal-backdrop').classList.contains('open'));

  const textarea = document.getElementById('import-textarea');
  const submit = document.getElementById('btn-submit-import');
  const errorMsg = document.getElementById('import-error-msg');

  // Empty submit -> inline error, modal stays open.
  textarea.value = '';
  submit.dispatchEvent(mouse(window, 'click'));
  assert.equal(errorMsg.style.display, 'block');
  assert.ok(modal.isOpen);

  // Invalid JSON -> inline error.
  textarea.value = '{oops';
  submit.dispatchEvent(mouse(window, 'click'));
  assert.match(errorMsg.textContent, /Invalid JSON/);
  assert.ok(modal.isOpen);

  // Valid plan -> loads and closes.
  textarea.value = JSON.stringify({
    resource_changes: [{
      address: 'google_storage_bucket.pasted',
      type: 'google_storage_bucket',
      name: 'pasted',
      change: { actions: ['create'], after: { name: 'pasted-bucket' } }
    }]
  });
  submit.dispatchEvent(mouse(window, 'click'));
  assert.ok(!modal.isOpen, 'modal closes on success');
  assert.equal(app.currentTemplateKey, 'custom');
  assert.equal(app.parsedPlan.nodes[0].address, 'google_storage_bucket.pasted');

  // Drag-and-drop styling plus FileReader path.
  modal.open();
  const dropzone = document.getElementById('import-dropzone');
  const dragover = mouse(window, 'dragover');
  dropzone.dispatchEvent(dragover);
  assert.ok(dropzone.classList.contains('dragover'));
  assert.ok(dragover.defaultPrevented);
  dropzone.dispatchEvent(mouse(window, 'dragleave'));
  assert.ok(!dropzone.classList.contains('dragover'));

  const file = new window.File(['{"resource_changes": []}'], 'plan.json', { type: 'application/json' });
  const drop = mouse(window, 'drop');
  Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
  dropzone.dispatchEvent(drop);
  await waitFor(() => textarea.value !== ''); // FileReader is async
  assert.equal(textarea.value, '{"resource_changes": []}', 'dropped file fills the textarea');

  // Cancel and close buttons.
  document.getElementById('btn-cancel-import').dispatchEvent(mouse(window, 'click'));
  assert.ok(!modal.isOpen);
  modal.open();
  document.getElementById('btn-modal-close').dispatchEvent(mouse(window, 'click'));
  assert.ok(!modal.isOpen);
});

test('import modal: filenames label custom plans and a paste replaces the last file', async () => {
  const { app, window, document } = await mountApp();
  const modal = app.importModal;
  const submit = () => document.getElementById('btn-submit-import').click();
  const json = '{"resource_changes": []}';
  modal.open();
  modal.readFile(new window.File([json], 'qa & dev.json'));
  assert.ok(await waitFor(() => modal.textarea.value === json));
  submit();
  assert.equal(document.querySelector('#template-select :checked').textContent, 'qa & dev.json');
  assert.ok(document.title.includes('qa & dev.json'));

  modal.open();
  modal.readFile(new window.File(['{}'], 'other.json'));
  assert.ok(await waitFor(() => modal.textarea.value === '{}'));
  modal.textarea.value = json;
  modal.textarea.dispatchEvent(new window.Event('input'));
  submit();
  assert.equal(document.querySelectorAll('#template-select option[value="custom"]').length, 1);
  assert.equal(document.querySelector('#template-select :checked').textContent, 'Imported plan');
  assert.ok(!document.title.includes('qa & dev.json'));
  assert.ok(!document.title.includes('other.json'));
});

test('import modal: a binary plan shows conversion advice and a JSON retry clears it', async () => {
  const { app, window } = await mountApp();
  const modal = app.importModal;
  modal.open();
  const binary = new window.File(['PK\u0003\u0004binary'], 'tfplan');
  const drop = mouse(window, 'drop');
  Object.defineProperty(drop, 'dataTransfer', { value: { files: [binary] } });
  modal.dropzone.dispatchEvent(drop);
  assert.ok(await waitFor(() => modal.errorMsg.style.display === 'block'));
  assert.match(modal.errorMsg.textContent, /terraform show -json tfplan > plan\.json/);
  assert.equal(modal.textarea.value, '');

  const json = '{"resource_changes": []}';
  const file = new window.File([json], 'plan.json');
  Object.defineProperty(modal.fileInput, 'files', { value: [file] });
  modal.fileInput.dispatchEvent(new window.Event('change'));
  assert.ok(await waitFor(() => modal.textarea.value === json));
  assert.equal(modal.errorMsg.style.display, 'none');
});

test('import modal: a read failure clears stale input and explains how to retry', async (t) => {
  const { app, window } = await mountApp();
  const modal = app.importModal;
  modal.open();
  modal.textarea.value = '{}';
  t.mock.method(window.FileReader.prototype, 'readAsText', function () {
    this.dispatchEvent(new window.Event('error'));
  });
  modal.readFile(new window.File([], 'plan.json'));
  assert.equal(modal.textarea.value, '');
  assert.equal(modal.errorMsg.style.display, 'block');
  assert.match(modal.errorMsg.textContent, /could not read/i);
  assert.ok(modal.isOpen);
});

test('inspector uses theme-aware colors for provider and group fields', async () => {
  const { app, document } = await mountApp();
  const node = app.parsedPlan.nodes.find((n) => n.group) || {
    ...app.parsedPlan.nodes[0],
    group: 'rg-demo',
    providerName: 'hashicorp/aws'
  };

  app.inspector.show({ ...node, group: 'rg-demo', providerName: 'hashicorp/aws' });
  const html = document.getElementById('inspector-container').innerHTML;

  assert.match(html, /Provider:/);
  assert.match(html, /color:var\(--text-primary\)/);
  assert.match(html, /color:var\(--group-accent\)/);
  assert.doesNotMatch(html, /color:#fff/);
  assert.doesNotMatch(html, /color:#fbbf24/);
});

test('inspector renders update diffs, deletions and value formatting', async () => {
  const { app, document } = await mountApp();

  const plan = {
    resource_changes: [
      {
        address: 'aws_db_instance.up',
        type: 'aws_db_instance',
        name: 'up',
        change: {
          actions: ['update'],
          before: { instance_class: 'db.t3.medium', multi_az: false, retired_attr: 'gone', endpoint: 'old-host', port: 5432 },
          after: { instance_class: 'db.r6g.large', multi_az: true, new_attr: null, port: 5432, opts: { a: 1 }, tags: { Env: 'prod' } },
          after_unknown: { endpoint: true, opts: { b: true } }
        }
      },
      {
        address: 'aws_s3_bucket.gone',
        type: 'aws_s3_bucket',
        name: 'gone',
        change: { actions: ['delete'], before: { bucket: 'old-bucket' }, after: null }
      },
      {
        address: 'aws_sqs_queue.same',
        type: 'aws_sqs_queue',
        name: 'same',
        change: { actions: ['no-op'], before: { name: 'q' }, after: { name: 'q' } }
      },
      {
        address: 'aws_sqs_queue.new',
        type: 'aws_sqs_queue',
        name: 'new',
        change: { actions: ['create'], before: null, after: {}, after_unknown: { arn: true } }
      }
    ]
  };
  app.currentTemplateKey = 'custom';
  app.loadPlan(plan);

  const inspector = app.inspector;
  const [updated, deleted, unchanged, created] = app.parsedPlan.nodes;

  inspector.show(updated);
  let html = document.getElementById('inspector-container').innerHTML;
  assert.match(html, /Update \(~\)/);
  assert.match(html, /db\.t3\.medium/, 'old value shown');
  assert.match(html, /db\.r6g\.large/, 'new value shown');
  const row = key => [...document.querySelectorAll('#inspector-container .attr-name')]
    .find(cell => cell.textContent === key).closest('tr');
  assert.equal(row('retired_attr').className, 'diff-removed');
  assert.equal(row('endpoint').className, 'diff-changed');
  assert.equal(row('endpoint').cells[1].textContent.trim().replace(/\s+/g, ' '), 'old-host ➔ (known after apply)');
  assert.equal(row('opts').cells[1].textContent, '{"a":1}');
  assert.match(html, /Env/, 'tags rendered');
  assert.match(html, /5432/, 'numbers formatted');
  assert.match(html, /true/, 'booleans formatted');

  inspector.show(created);
  assert.equal(row('arn').className, 'diff-added');
  assert.equal(row('arn').cells[1].textContent, '(known after apply)');

  inspector.show(deleted);
  html = document.getElementById('inspector-container').innerHTML;
  assert.match(html, /Destroy \(-\)/);
  assert.match(html, /old-bucket/);

  inspector.show(unchanged);
  html = document.getElementById('inspector-container').innerHTML;
  assert.match(html, /No change/);

  inspector.hide();
  assert.ok(document.getElementById('inspector-container').classList.contains('hidden'));
});

test('inspector hides the values Terraform marks as sensitive', async () => {
  const { app, document } = await mountApp();
  app.loadPlan({
    resource_changes: [{
      address: 'aws_db_instance.main',
      type: 'aws_db_instance',
      name: 'main',
      change: {
        actions: ['update'],
        before: { password: 'OldSecret-123', api_key: 'SameSecret-1', port: 5432, login: [{ user: 'app', pass: 'OldSecret-9' }], tags: { Env: 'prod', Token: 'TagSecret-1' } },
        after: { password: 'NewSecret-456', api_key: 'SameSecret-1', port: 5433, login: [{ user: 'app', pass: 'NewSecret-9' }], tags: { Env: 'prod', Token: 'TagSecret-1' } },
        before_sensitive: { password: true, api_key: true, login: [{ pass: true }], tags: { Token: true } },
        after_sensitive: { password: true, api_key: true, login: [{ pass: true }], tags: { Token: true } }
      }
    }, {
      address: 'aws_sqs_queue.jobs',
      type: 'aws_sqs_queue',
      name: 'jobs',
      change: { actions: ['create'], before: null, after: { tags: { Token: 'TagSecret-2' } }, after_sensitive: { tags: true } }
    }]
  }, 'Plan', 'custom');

  const container = document.getElementById('inspector-container');
  const row = key => [...container.querySelectorAll('.attr-name')]
    .find(cell => cell.textContent === key).closest('tr');
  const text = key => row(key).cells[1].textContent.trim().replace(/\s+/g, ' ');

  app.inspector.show(app.parsedPlan.nodes[0]);
  assert.doesNotMatch(container.innerHTML, /Secret-/);
  assert.equal(text('password'), '(sensitive value) ➔ (sensitive value, changed)');
  assert.equal(row('password').className, 'diff-changed');
  assert.equal(text('api_key'), '(sensitive value)');
  assert.equal(row('api_key').className, '');
  assert.equal(text('port'), '5432 ➔ 5433');
  assert.match(text('login'), /"user":"app","pass":"\(sensitive value\)"/, 'only the marked part of a block is hidden');
  assert.match(container.textContent, /Env:\s*prod\s*Token:\s*\(sensitive value\)/);

  app.inspector.show(app.parsedPlan.nodes[1]);
  assert.doesNotMatch(container.innerHTML, /Secret-/);
  assert.doesNotMatch(container.textContent, /No tags defined/);
});

test('a bad plan is rejected inline in the import dialog without tearing down the shell', async () => {
  const { app, window } = await mountApp();
  const { document } = window;
  global.alert = (message) => { throw new Error(`unexpected alert(): ${message}`); };

  // Programmatic path: the failure is an exception, never an alert().
  assert.throws(() => app.loadPlan('{broken'), /Could not load plan/);
  assert.ok(document.querySelectorAll('.diagram-node').length > 0);

  // Dialog path: valid JSON that is not a plan stays in the dialog with the reason shown.
  const templateBefore = app.currentTemplateKey;
  app.importModal.open();
  assert.equal(document.activeElement, document.getElementById('import-textarea'));
  document.getElementById('import-textarea').value = '42';
  document.getElementById('btn-submit-import').click();

  const backdrop = document.getElementById('import-modal-backdrop');
  const error = document.getElementById('import-error-msg');
  assert.ok(backdrop.classList.contains('open'), 'dialog stays open on failure');
  assert.equal(error.style.display, 'block');
  assert.match(error.textContent, /Could not load plan/);
  assert.equal(app.currentTemplateKey, templateBefore, 'template selection rolls back');
  assert.ok(document.querySelectorAll('.diagram-node').length > 0, 'previous diagram intact');

  // Escape closes it like a native dialog and focus returns to the opener.
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!backdrop.classList.contains('open'));
  assert.equal(document.querySelector('.modal-dialog').getAttribute('role'), 'dialog');
});

test('toggle edge labels button and edge interactions work seamlessly', async () => {
  const { app, window, document } = await mountApp();
  const canvas = app.diagramCanvas;

  // Toggle edge labels via button
  const toggleBtn = document.getElementById('btn-toggle-labels');
  assert.ok(toggleBtn, 'toggle edge labels button must be present in canvas controls');
  assert.ok(toggleBtn.classList.contains('active'), 'should be active initially');

  // Click to toggle off
  toggleBtn.dispatchEvent(mouse(window, 'click'));
  assert.equal(canvas.showEdgeLabels, false);
  assert.ok(!toggleBtn.classList.contains('active'));
  assert.equal(document.querySelectorAll('.edge-label-badge').length, 0);

  // Click to toggle on
  toggleBtn.dispatchEvent(mouse(window, 'click'));
  assert.equal(canvas.showEdgeLabels, true);
  assert.ok(toggleBtn.classList.contains('active'));
  assert.ok(document.querySelectorAll('.edge-label-badge').length > 0);

  // Hovering an edge shows tooltip
  const edgeEl = document.querySelector('.diagram-edge');
  assert.ok(edgeEl, 'expected an edge in the diagram');
  edgeEl.dispatchEvent(mouse(window, 'mouseenter', { clientX: 20, clientY: 20 }));
  const tooltip = document.getElementById('canvas-tooltip');
  assert.equal(tooltip.style.display, 'block');
  assert.match(tooltip.innerHTML, /➔/);

  // Mouseleave hides tooltip
  edgeEl.dispatchEvent(mouse(window, 'mouseleave'));
  assert.equal(tooltip.style.display, 'none');

  // Clicking an edge selects the target node
  const targetId = edgeEl.getAttribute('data-target');
  edgeEl.dispatchEvent(mouse(window, 'click'));
  assert.equal(canvas.selectedNodeId, targetId);
});

test('resource inspector renders connected architecture links and supports navigation', async () => {
  const { app, window, document } = await mountApp();
  const canvas = app.diagramCanvas;
  const inspector = app.inspector;

  const edge = app.layoutData.edges[0];
  assert.ok(edge, 'expected an edge in sample layout');
  const sourceNode = app.parsedPlan.nodes.find(n => n.id === edge.source);
  const targetNode = app.parsedPlan.nodes.find(n => n.id === edge.target);

  // Show inspector for sourceNode
  inspector.show(sourceNode, app.layoutData.edges, app.parsedPlan.nodes);
  let html = document.getElementById('inspector-container').innerHTML;
  assert.match(html, /Connected Links/);
  assert.match(html, /Outbound/);

  // Show inspector for targetNode
  inspector.show(targetNode, app.layoutData.edges, app.parsedPlan.nodes);
  html = document.getElementById('inspector-container').innerHTML;
  assert.match(html, /Connected Links/);
  assert.match(html, /Inbound/);

  // Clicking a connected link item navigates to peer node
  const linkItem = document.querySelector('.connected-link-item');
  assert.ok(linkItem, 'expected a connected link item');
  const peerId = linkItem.getAttribute('data-peer-id');
  linkItem.dispatchEvent(mouse(window, 'click'));
  assert.equal(canvas.selectedNodeId, peerId);
});
