import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTerraformPlan } from '../src/parser/tfPlanParser.js';
import { computeArchitectureLayout } from '../src/canvas/layoutEngine.js';
import { renderStandaloneSvg, truncateMiddle } from '../src/canvas/svgRenderer.js';

function makePlan(changes) {
  return {
    format_version: '1.2',
    terraform_version: '1.8.0',
    resource_changes: changes.map(c => ({
      address: c.address,
      type: c.type,
      name: c.name,
      index: c.index,
      provider_name: 'registry.terraform.io/hashicorp/aws',
      change: { actions: c.actions, before: c.before || {}, after: c.after || {} }
    }))
  };
}

test('count and for_each instances produce distinct display names, tooltips, and container titles', () => {
  const plan = makePlan([
    { address: 'aws_vpc.net[0]', type: 'aws_vpc', name: 'net', index: 0, actions: ['create'], after: { cidr_block: '10.0.0.0/16' } },
    { address: 'aws_subnet.priv["eu-west-1a"]', type: 'aws_subnet', name: 'priv', index: 'eu-west-1a', actions: ['create'], after: { cidr_block: '10.0.1.0/24' } },
    { address: 'aws_instance.web[0]', type: 'aws_instance', name: 'web', index: 0, actions: ['delete'] },
    { address: 'aws_instance.web[1]', type: 'aws_instance', name: 'web', index: 1, actions: ['no-op'] },
    { address: 'aws_sqs_queue.q["orders"]', type: 'aws_sqs_queue', name: 'q', index: 'orders', actions: ['create'] },
    { address: 'aws_sqs_queue.q["billing"]', type: 'aws_sqs_queue', name: 'q', index: 'billing', actions: ['create'] },
    { address: 'aws_s3_bucket.plain', type: 'aws_s3_bucket', name: 'plain', actions: ['create'] },
  ]);

  const parsed = parseTerraformPlan(plan);
  const byAddr = new Map(parsed.nodes.map(n => [n.address, n]));

  assert.equal(byAddr.get('aws_instance.web[0]').name, 'web');
  assert.equal(byAddr.get('aws_instance.web[0]').index, 0);
  assert.equal(byAddr.get('aws_instance.web[0]').displayName, 'web[0]');
  assert.equal(byAddr.get('aws_instance.web[1]').displayName, 'web[1]');
  assert.equal(byAddr.get('aws_sqs_queue.q["orders"]').displayName, 'q["orders"]');
  assert.equal(byAddr.get('aws_sqs_queue.q["billing"]').displayName, 'q["billing"]');
  assert.equal(byAddr.get('aws_s3_bucket.plain').displayName, 'plain');

  const layout = computeArchitectureLayout(parsed);
  const svg = renderStandaloneSvg(layout);
  assert.match(svg, /<title>web\[0\] — aws_instance \(delete\)<\/title>/);
  assert.match(svg, /<title>web\[1\] — aws_instance \(noop\)<\/title>/);
  assert.match(svg, /<title>q\[&quot;orders&quot;\] — aws_sqs_queue \(create\)<\/title>/);
  assert.match(svg, /<title>q\[&quot;billing&quot;\] — aws_sqs_queue \(create\)<\/title>/);
  assert.ok(layout.containers.some(c => c.title.includes('net[0]')));
  assert.ok(layout.containers.some(c => c.title.includes('priv["eu-west-1a"]')));
});

test('keys with quotes and < are escaped and long keys stay distinct after truncation', () => {
  const plan = makePlan([
    { address: 'aws_sqs_queue.q["a<b"]', type: 'aws_sqs_queue', name: 'q', index: 'a<b', actions: ['create'] },
    { address: 'aws_instance.private_worker["region-eu-west-1a"]', type: 'aws_instance', name: 'private_worker', index: 'region-eu-west-1a', actions: ['create'] },
    { address: 'aws_instance.private_worker["region-eu-west-1b"]', type: 'aws_instance', name: 'private_worker', index: 'region-eu-west-1b', actions: ['create'] },
    { address: 'aws_instance.private_worker["orders-prod"]', type: 'aws_instance', name: 'private_worker', index: 'orders-prod', actions: ['create'] },
    { address: 'aws_instance.private_worker["billing-prod"]', type: 'aws_instance', name: 'private_worker', index: 'billing-prod', actions: ['create'] },
  ]);

  const parsed = parseTerraformPlan(plan);
  const svg = renderStandaloneSvg(computeArchitectureLayout(parsed));
  assert.ok(!svg.includes('a<b'));
  assert.ok(svg.includes('a&lt;b'));

  const labelA = truncateMiddle('private_worker["region-eu-west-1a"]', 14);
  const labelB = truncateMiddle('private_worker["region-eu-west-1b"]', 14);
  assert.notEqual(labelA, labelB);
  assert.ok(labelA.length <= 14 && labelB.length <= 14);

  const orders = truncateMiddle('private_worker["orders-prod"]', 14);
  const billing = truncateMiddle('private_worker["billing-prod"]', 14);
  assert.equal(orders, 'p…["ord…prod"]');
  assert.equal(billing, 'p…["bil…prod"]');
  assert.ok(orders.length <= 14 && billing.length <= 14);
  assert.ok(svg.includes('p…[&quot;ord…prod&quot;]'));
  assert.ok(svg.includes('p…[&quot;bil…prod&quot;]'));
});
