import test from 'node:test';
import assert from 'node:assert/strict';

import { parseTerraformPlan } from '../src/parser/tfPlanParser.js';
import { hideSensitiveValues, planForViewer } from '../src/parser/sensitiveValues.js';
import { SAMPLE_PLANS } from '../src/data/samplePlans.js';
import { planWithSecrets } from './fixtures/planWithSecrets.js';

const HIDDEN = '(sensitive value)';
const CHANGED = '(sensitive value, changed)';

/** What the diagram is built from, without the plan itself. */
const graph = ({ raw, ...parsed }) => JSON.parse(JSON.stringify(parsed));

test('the parsed nodes hold no sensitive value, and the plan stays as it was', () => {
  const plan = planWithSecrets();
  const parsed = parseTerraformPlan(plan);
  assert.doesNotMatch(JSON.stringify(graph(parsed)), /Secret-/);
  assert.equal(parsed.nodes[0].after.password, CHANGED);
  assert.equal(parsed.nodes[0].after.instance_class, 'db.t3.medium');
  assert.deepEqual(plan, planWithSecrets());
});

test('sensitive values of a state are hidden, child modules included', () => {
  const { resource_changes: _, ...state } = planWithSecrets();
  const { nodes } = parseTerraformPlan(state);
  assert.doesNotMatch(JSON.stringify(nodes), /Secret-/);
  assert.equal(nodes.find(n => n.type === 'aws_elasticache_cluster').after.auth[0].token, HIDDEN);
});

test('planForViewer removes every copy of a secret and keeps the diagram the same', () => {
  const plan = planWithSecrets();
  assert.doesNotMatch(JSON.stringify(planForViewer(plan)), /Secret-/);

  const { resource_changes: _, ...state } = plan;
  const plans = [plan, state, ...Object.values(SAMPLE_PLANS).map(sample => sample.data)];
  for (const each of plans) {
    const sent = JSON.parse(JSON.stringify(planForViewer(each)));
    assert.deepEqual(graph(parseTerraformPlan(sent)), graph(parseTerraformPlan(each)));
  }
});

test('planForViewer passes on malformed plans for the parser to handle', () => {
  assert.equal(planForViewer(null), null);
  const odd = {
    resource_changes: [null, 'x', { address: 'a.b', change: null }],
    planned_values: { root_module: { resources: [null], child_modules: [null] } },
    prior_state: 'x',
    configuration: { root_module: { resources: [null], outputs: { a: null }, module_calls: { b: null } } }
  };
  assert.equal(parseTerraformPlan(planForViewer(odd)).nodes.length, 1);
});

test('a mark on either side hides both, so a changed mark does not reveal the secret', () => {
  assert.deepEqual(
    hideSensitiveValues({ a: 'x' }, { a: 'x' }, { a: true }, {}), [{ a: HIDDEN }, { a: HIDDEN }]);
  assert.deepEqual(
    hideSensitiveValues({ a: 'x' }, { a: 'y' }, false, { a: true }), [{ a: HIDDEN }, { a: CHANGED }]);
});

test('null and missing values stay as they are, and falsy secrets are hidden', () => {
  assert.deepEqual(
    hideSensitiveValues({ a: null, b: false }, { a: 'x', b: 0 }, { a: true, b: true, c: true }, { a: true }),
    [{ a: null, b: HIDDEN }, { a: HIDDEN, b: CHANGED }]);
});

test('a value that does not fit its mask is hidden whole', () => {
  assert.deepEqual(hideSensitiveValues({ a: 'x' }, { a: ['x'] }, null, { a: { b: true } }), [{ a: HIDDEN }, { a: CHANGED }]);

  let mask = true;
  let value = 'x';
  for (let i = 0; i < 500; i += 1) {
    mask = { a: mask };
    value = { a: value };
  }
  assert.doesNotMatch(JSON.stringify(hideSensitiveValues(null, value, null, mask)), /"x"/);
});

test('a resource that is sensitive as a whole still lists its attributes', () => {
  const [node] = parseTerraformPlan({
    resource_changes: [{ address: 'x.y', type: 'x', name: 'y', change: { actions: ['create'], after: { a: 1, b: 2 }, after_sensitive: true } }]
  }).nodes;
  assert.deepEqual(node.after, { a: HIDDEN, b: HIDDEN });
});

test('hidden values are never read as a name, an id or a place', () => {
  const queue = (name, after) => ({
    address: `aws_sqs_queue.${name}`, type: 'aws_sqs_queue', name,
    change: { actions: ['create'], after, after_sensitive: { name: true, id: true, queue_name: true, region: true } }
  });
  const { nodes, edges } = parseTerraformPlan({
    resource_changes: [queue('a', { name: 'one', id: 'one' }), queue('b', { queue_name: 'two', region: 'eu-west-1' })]
  });
  assert.deepEqual(edges, []);
  assert.equal(nodes[1].region, null);
});
