import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseTerraformPlan } from '../src/parser/tfPlanParser.js';
import { computeArchitectureLayout } from '../src/canvas/layoutEngine.js';
import { renderStandaloneSvg, embedIcon, ICON_SIZE } from '../src/canvas/svgRenderer.js';
import { SAMPLE_PLANS } from '../src/data/samplePlans.js';
import { getIconForType, getProviderForType } from '../src/providers/index.js';

test('every built-in sample parses, lays out and renders', () => {
  for (const [key, sample] of Object.entries(SAMPLE_PLANS)) {
    const parsed = parseTerraformPlan(sample.data);
    assert.ok(parsed.nodes.length > 0, `${key}: expected resources`);
    assert.equal(parsed.stats.total, parsed.nodes.length, `${key}: stats must match node count`);

    const layout = computeArchitectureLayout(parsed);
    const unplaced = layout.nodes.filter(n => n.x === undefined && !n.renderedAsContainer);
    assert.equal(unplaced.length, 0, `${key}: unplaced nodes ${unplaced.map(n => n.id).join(', ')}`);

    const svg = renderStandaloneSvg(layout, { title: sample.name });
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${key}: expected an SVG document`);
    assert.ok(svg.includes('</svg>'), `${key}: SVG must be closed`);
  }
});

test('resource types resolve to the owning provider', () => {
  const cases = [
    ['aws_instance', 'aws'],
    ['aws_dynamodb_table', 'aws'],
    ['google_compute_instance', 'gcp'],
    ['google_sql_database_instance', 'gcp'],
    ['azurerm_kubernetes_cluster', 'azure'],
    ['azuread_service_principal', 'azure'],
    ['random_pet', 'unknown']
  ];
  for (const [type, expected] of cases) {
    assert.equal(getProviderForType(type).id, expected, type);
    assert.equal(getIconForType(type).providerId, expected, type);
  }
});

test('unmapped resource types fall back to the provider generic icon', () => {
  const icon = getIconForType('aws_some_future_service');
  assert.equal(icon.providerId, 'aws');
  assert.ok(icon.svg.includes('<svg'));
});

test('AWS hierarchy: subnets attach to their VPC and instances to their subnet', () => {
  const parsed = parseTerraformPlan(SAMPLE_PLANS.threeTier.data);
  const vpc = parsed.networkNodes[0];
  assert.ok(vpc, 'expected a VPC');
  assert.ok(parsed.subnetNodes.length > 0, 'expected subnets');
  assert.ok(parsed.subnetNodes.every(s => s.parentNetworkId === vpc.id));

  const instance = parsed.nodes.find(n => n.type === 'aws_instance');
  if (instance) assert.ok(instance.parentSubnetId, 'EC2 instance should resolve to a subnet');
});

test('GCP hierarchy: nested network_interface subnetwork references resolve', () => {
  const parsed = parseTerraformPlan(SAMPLE_PLANS.gcpWebPlatform.data);
  const bastion = parsed.nodes.find(n => n.address === 'google_compute_instance.bastion');
  assert.ok(bastion, 'expected the bastion instance');
  assert.equal(bastion.parentSubnetId, 'google_compute_subnetwork.public_us_central1');
  assert.equal(bastion.zone, 'us-central1-a');

  const subnet = parsed.subnetNodes.find(s => s.name === 'private_us_central1');
  assert.equal(subnet.parentNetworkId, 'google_compute_network.core');
  assert.equal(subnet.cidr, '10.20.16.0/20');
});

test('Azure hierarchy: subnet ids, address prefixes and locations resolve', () => {
  const parsed = parseTerraformPlan(SAMPLE_PLANS.azureAks.data);
  const cluster = parsed.nodes.find(n => n.type === 'azurerm_kubernetes_cluster');
  assert.equal(cluster.parentSubnetId, 'azurerm_subnet.aks_system');
  assert.equal(cluster.region, 'westeurope');
  assert.equal(cluster.group, 'rg-platform-weu');

  const dataSubnet = parsed.subnetNodes.find(s => s.name === 'data');
  assert.equal(dataSubnet.cidr, '10.40.32.0/24');
});

test('a multi-cloud plan keeps each cloud separate', () => {
  const parsed = parseTerraformPlan(SAMPLE_PLANS.multiCloud.data);
  assert.deepEqual(parsed.providerIds, ['aws', 'gcp', 'azure']);

  // No inferred edge may cross provider boundaries.
  const providerOf = new Map(parsed.nodes.map(n => [n.id, n.providerId]));
  for (const edge of parsed.edges) {
    assert.equal(providerOf.get(edge.source), providerOf.get(edge.target),
      `edge ${edge.source} -> ${edge.target} crosses clouds`);
  }

  const layout = computeArchitectureLayout(parsed);
  const bands = layout.containers.filter(c => c.type === 'cloud');
  assert.equal(bands.length, 3, 'expected one band per cloud');

  // Bands must not overlap vertically.
  const sorted = [...bands].sort((a, b) => a.y - b.y);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(sorted[i].y >= sorted[i - 1].y + sorted[i - 1].height,
      'cloud bands must be stacked without overlap');
  }
});

test('plan actions map to diff stats', () => {
  const plan = {
    resource_changes: [
      { address: 'aws_s3_bucket.a', type: 'aws_s3_bucket', name: 'a', change: { actions: ['create'], after: {} } },
      { address: 'aws_s3_bucket.b', type: 'aws_s3_bucket', name: 'b', change: { actions: ['update'], before: { acl: 'private' }, after: { acl: 'public-read' } } },
      { address: 'aws_s3_bucket.c', type: 'aws_s3_bucket', name: 'c', change: { actions: ['delete'], before: {} } },
      { address: 'aws_s3_bucket.d', type: 'aws_s3_bucket', name: 'd', change: { actions: ['no-op'], after: {} } },
      { address: 'aws_s3_bucket.e', type: 'aws_s3_bucket', name: 'e', change: { actions: ['delete', 'create'], before: {}, after: {} } }
    ]
  };
  const { stats } = parseTerraformPlan(plan);
  assert.deepEqual(stats, { create: 1, update: 1, replace: 1, delete: 1, noop: 1, total: 5 });
});

test('a replacement is not shown as a create, whichever half comes first', () => {
  const instance = (name, actions, extra) => ({
    address: `aws_instance.${name}`, type: 'aws_instance', name, change: { actions, before: {}, after: {} }, ...extra
  });
  const parsed = parseTerraformPlan({
    resource_changes: [
      instance('destroy_first', ['delete', 'create']),
      instance('create_first', ['create', 'delete']),
      // What an interrupted create_before_destroy left behind is only destroyed.
      instance('create_first', ['delete'], { deposed: 'abc123' }),
      instance('new', ['create'])
    ]
  });
  assert.deepEqual(Object.fromEntries(parsed.nodes.map(n => [n.id, n.action])), {
    'aws_instance.destroy_first': 'replace',
    'aws_instance.create_first': 'replace',
    'aws_instance.create_first#deposed-abc123': 'delete',
    'aws_instance.new': 'create'
  });
  assert.deepEqual(parsed.stats, { create: 1, update: 0, replace: 2, delete: 1, noop: 0, total: 4 });

  const svg = renderStandaloneSvg(computeArchitectureLayout(parsed));
  assert.match(svg, />Replace \(±\)</);
  assert.match(svg, /1 to create, 0 to update, 2 to replace, 1 to destroy, 0 unchanged\. Destroy: aws_instance\.create_first; Replace: aws_instance\.destroy_first, aws_instance\.create_first; Create: aws_instance\.new\./);

  const many = { resource_changes: Array.from({ length: 22 }, (_, i) => instance(`i${i}`, ['delete', 'create'])) };
  assert.match(renderStandaloneSvg(computeArchitectureLayout(parseTerraformPlan(many))), /aws_instance\.i19; and 2 more\./);
});

test('planned-state-only plans are supported, including child modules', () => {
  const plan = {
    planned_values: {
      root_module: {
        resources: [
          { address: 'google_storage_bucket.root', type: 'google_storage_bucket', name: 'root', values: { name: 'root-bucket' } }
        ],
        child_modules: [
          {
            resources: [
              { address: 'module.db.azurerm_mssql_server.main', type: 'azurerm_mssql_server', name: 'main', values: { name: 'sql-main', location: 'eastus' } }
            ]
          }
        ]
      }
    }
  };
  const parsed = parseTerraformPlan(plan);
  assert.equal(parsed.nodes.length, 2);
  assert.equal(parsed.stats.create, 2);
  assert.deepEqual(parsed.providerIds.sort(), ['azure', 'gcp']);
});

test('accepts a JSON string and rejects malformed input', () => {
  const parsed = parseTerraformPlan(JSON.stringify(SAMPLE_PLANS.serverless.data));
  assert.ok(parsed.nodes.length > 0);

  assert.throws(() => parseTerraformPlan('{not json'), /Invalid JSON format/);
  assert.throws(() => parseTerraformPlan(null), /must be an object/);
});

test('an empty plan produces an empty but valid diagram', () => {
  const parsed = parseTerraformPlan({ format_version: '1.2', resource_changes: [] });
  assert.equal(parsed.nodes.length, 0);
  const layout = computeArchitectureLayout(parsed);
  assert.ok(layout.bounds.width > 0 && layout.bounds.height > 0);
  assert.match(renderStandaloneSvg(layout, { title: 'Empty' }), /<svg/);
});

test('a narrow diagram shortens only the visible title and keeps the full accessible name', () => {
  const plan = {
    resource_changes: ['aws_sns_topic', 'aws_sqs_queue'].map(type => ({
      address: `${type}.events`, type, name: 'events',
      change: { actions: ['create'], after: {} }
    }))
  };
  const layout = computeArchitectureLayout(parseTerraformPlan(plan));
  const title = 'Terraform Architecture — notifications-production.plan.json';
  const svg = renderStandaloneSvg(layout, { title });
  const [, x, heading] = svg.match(/<text x="(\d+)"[^>]*>([^<]+)<\/text>/);
  assert.ok(heading.endsWith('…'));
  assert.ok(title.startsWith(heading.slice(0, -1)));
  assert.ok(2 * Number(x) + heading.length * 10 <= layout.bounds.width);
  const titleId = svg.match(/aria-labelledby="([^"]+)"/)[1];
  assert.ok(svg.includes(`<title id="${titleId}">${title}</title>`));
  assert.ok(svg.includes(`aria-label="${title}"`));

  const short = renderStandaloneSvg(layout, { title: 'Topics & queues' });
  assert.match(short, /<text [^>]*>Topics &amp; queues<\/text>/);
});

test('standalone headings account for wide letters and never split surrogate pairs', () => {
  const layout = { bounds: { width: 500, height: 200 }, nodes: [], edges: [], containers: [] };
  const heading = title => renderStandaloneSvg(layout, { title }).match(/<text [^>]*>([^<]+)<\/text>/)[1];

  const wide = heading('W'.repeat(48));
  assert.match(wide, /^W+…$/);
  assert.ok(wide.length * 18 <= layout.bounds.width - 80);

  // Vary the prefix so the cutoff crosses both halves of a supplementary character.
  for (let length = 20; length <= 42; length++) {
    assert.ok(heading('a'.repeat(length) + '🚀' + 'x'.repeat(30)).isWellFormed());
  }
});

test('resource names are escaped in rendered SVG', () => {
  const plan = {
    resource_changes: [{
      address: 'aws_s3_bucket.xss',
      type: 'aws_s3_bucket',
      name: '<script>alert(1)</script>',
      change: { actions: ['create'], after: { name: 'x' } }
    }]
  };
  const svg = renderStandaloneSvg(computeArchitectureLayout(parseTerraformPlan(plan)), { title: '<b>t</b>' });
  assert.ok(!svg.includes('<script>'), 'node names must be escaped');
  assert.ok(!svg.includes('<b>t</b>'), 'title must be escaped');
});

test('embedded icons always carry an explicit viewport size', () => {
  // A nested <svg> without width/height means "100% of the current viewport",
  // which scales each icon up to fill the whole diagram.
  for (const [key, sample] of Object.entries(SAMPLE_PLANS)) {
    const layout = computeArchitectureLayout(parseTerraformPlan(sample.data));
    const svg = renderStandaloneSvg(layout, { title: sample.name });

    const nested = (svg.match(/<svg\b[^>]*>/g) || []).slice(1); // skip the root element
    assert.ok(nested.length > 0, `${key}: expected embedded icons`);
    for (const tag of nested) {
      assert.match(tag, /\swidth="\d+(\.\d+)?"/, `${key}: icon missing width -> ${tag}`);
      assert.match(tag, /\sheight="\d+(\.\d+)?"/, `${key}: icon missing height -> ${tag}`);
    }
  }
});

test('embedIcon replaces any pre-existing size and is idempotent', () => {
  const once = embedIcon('<svg width="999" height="999" viewBox="0 0 64 64"><rect/></svg>', 34);
  assert.match(once, /width="34"/);
  assert.ok(!once.includes('999'), 'the original size must be dropped');
  assert.equal(embedIcon(once, 34), once, 'embedding twice must not stack attributes');
});

test('icons fit inside their node card', () => {
  const layout = computeArchitectureLayout(parseTerraformPlan(SAMPLE_PLANS.threeTier.data));
  const node = layout.nodes.find(n => !n.renderedAsContainer && n.height);
  assert.ok(ICON_SIZE < node.height, 'icon must be shorter than the card');
  assert.ok(ICON_SIZE < node.width / 2, 'icon must leave room for the labels');
});

/**
 * Real `terraform show -json` output never carries Terraform addresses as
 * attribute values: on create the reference is unresolved (listed under
 * `after_unknown`, absent from `after`) and the link lives only in
 * `configuration`; on no-op/update it is the cloud id (`subnet-0f9e…`).
 */
test('hierarchy resolves on a real-shaped create plan via configuration references', () => {
  const parsed = parseTerraformPlan({
    format_version: '1.2',
    resource_changes: [
      { address: 'aws_vpc.main', type: 'aws_vpc', name: 'main', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], before: null, after: { cidr_block: '10.0.0.0/16' }, after_unknown: { id: true } } },
      { address: 'aws_subnet.private[0]', type: 'aws_subnet', name: 'private', index: 0, provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], before: null, after: { cidr_block: '10.0.1.0/24' }, after_unknown: { id: true, vpc_id: true } } },
      { address: 'aws_instance.web', type: 'aws_instance', name: 'web', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], before: null, after: { instance_type: 't3.micro' }, after_unknown: { id: true, subnet_id: true } } },
      { address: 'module.db.aws_db_instance.main', module_address: 'module.db', type: 'aws_db_instance', name: 'main', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], before: null, after: { engine: 'postgres' }, after_unknown: { id: true, db_subnet_group_name: true } } },
      { address: 'module.db.aws_db_subnet_group.main', module_address: 'module.db', type: 'aws_db_subnet_group', name: 'main', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], before: null, after: {}, after_unknown: { id: true, subnet_ids: true } } }
    ],
    configuration: {
      root_module: {
        resources: [
          { address: 'aws_vpc.main', type: 'aws_vpc', name: 'main', expressions: { cidr_block: { constant_value: '10.0.0.0/16' } } },
          { address: 'aws_subnet.private', type: 'aws_subnet', name: 'private',
            expressions: { vpc_id: { references: ['aws_vpc.main.id', 'aws_vpc.main'] } }, count_expression: { constant_value: 1 } },
          { address: 'aws_instance.web', type: 'aws_instance', name: 'web',
            expressions: { subnet_id: { references: ['aws_subnet.private[0].id', 'aws_subnet.private[0]', 'aws_subnet.private'] } } }
        ],
        module_calls: {
          db: {
            expressions: { subnet_ids: { references: ['aws_subnet.private[*].id', 'aws_subnet.private'] } },
            module: {
              resources: [
                { address: 'aws_db_subnet_group.main', type: 'aws_db_subnet_group', name: 'main',
                  expressions: { subnet_ids: { references: ['var.subnet_ids'] } } },
                { address: 'aws_db_instance.main', type: 'aws_db_instance', name: 'main',
                  expressions: { db_subnet_group_name: { references: ['aws_db_subnet_group.main.name', 'aws_db_subnet_group.main'] } } }
              ]
            }
          }
        }
      }
    }
  });

  const byId = Object.fromEntries(parsed.nodes.map(n => [n.id, n]));
  assert.equal(byId['aws_subnet.private[0]'].parentNetworkId, 'aws_vpc.main');
  assert.equal(byId['aws_instance.web'].parentSubnetId, 'aws_subnet.private[0]');
  assert.equal(byId['aws_instance.web'].parentNetworkId, 'aws_vpc.main');
  // Module-relative references are resolved against module-prefixed addresses.
  assert.ok(byId['module.db.aws_db_instance.main'].configReferences.has('module.db.aws_db_subnet_group.main'));
});

test('hierarchy resolves on a real-shaped no-op plan via cloud ids', () => {
  const parsed = parseTerraformPlan({
    format_version: '1.2',
    resource_changes: [
      { address: 'aws_vpc.main', type: 'aws_vpc', name: 'main', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['no-op'], before: { id: 'vpc-0a1b2c3d4e5f60789' }, after: { id: 'vpc-0a1b2c3d4e5f60789' } } },
      { address: 'aws_subnet.app', type: 'aws_subnet', name: 'app', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['no-op'], before: { id: 'subnet-0f9e8d7c6b5a43210', vpc_id: 'vpc-0a1b2c3d4e5f60789' }, after: { id: 'subnet-0f9e8d7c6b5a43210', vpc_id: 'vpc-0a1b2c3d4e5f60789' } } },
      { address: 'aws_instance.web', type: 'aws_instance', name: 'web', provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['update'], before: { subnet_id: 'subnet-0f9e8d7c6b5a43210' }, after: { subnet_id: 'subnet-0f9e8d7c6b5a43210', instance_type: 't3.small' } } },
      { address: 'azurerm_virtual_network.vnet', type: 'azurerm_virtual_network', name: 'vnet', provider_name: 'registry.terraform.io/hashicorp/azurerm',
        change: { actions: ['no-op'], before: null, after: { id: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet', location: 'westeurope' } } },
      { address: 'azurerm_subnet.app', type: 'azurerm_subnet', name: 'app', provider_name: 'registry.terraform.io/hashicorp/azurerm',
        change: { actions: ['no-op'], before: null, after: { id: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet/subnets/app', virtual_network_name: 'vnet' } } },
      { address: 'azurerm_linux_virtual_machine.vm', type: 'azurerm_linux_virtual_machine', name: 'vm', provider_name: 'registry.terraform.io/hashicorp/azurerm',
        change: { actions: ['no-op'], before: null, after: { network_interface_ids: ['/subscriptions/0/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/nic'] } } }
    ]
  });
  const byId = Object.fromEntries(parsed.nodes.map(n => [n.id, n]));
  assert.equal(byId['aws_subnet.app'].parentNetworkId, 'aws_vpc.main');
  assert.equal(byId['aws_instance.web'].parentSubnetId, 'aws_subnet.app');
  assert.equal(byId['azurerm_subnet.app'].parentNetworkId, 'azurerm_virtual_network.vnet');
});

test('malformed resource_changes entries are skipped or defaulted, deposed objects get unique ids', () => {
  const parsed = parseTerraformPlan({
    resource_changes: [
      null,
      'not an object',
      { address: 'aws_instance.old', type: 'aws_instance', name: 'old', deposed: 'a1b2c3d4', change: { actions: ['delete'], before: { id: 'i-1' }, after: null } },
      { address: 'aws_instance.old', type: 'aws_instance', name: 'old', change: { actions: ['create'], before: null, after: {} } },
      { name: 'orphan', change: { actions: 'create' } },
      { address: 'aws_s3_bucket.logs', type: 'aws_s3_bucket', name: 'logs', change: null }
    ]
  });
  const ids = parsed.nodes.map(n => n.id);
  assert.deepEqual(new Set(ids).size, ids.length, 'ids must be unique');
  assert.ok(ids.includes('aws_instance.old#deposed-a1b2c3d4'));
  assert.ok(ids.includes('aws_instance.old'));
  assert.ok(ids.includes('unknown.orphan'));
  assert.equal(parsed.stats.total, 4);
  assert.equal(parsed.stats.delete, 1);
  assert.equal(parsed.stats.noop, 2); // non-array actions and null change both mean no-op
});

test('edge inference is capped and reports how many relationships were dropped', async () => {
  const { MAX_EDGES } = await import('../src/parser/tfPlanParser.js');
  const resource_changes = [];
  for (let i = 0; i < 150; i += 1) {
    resource_changes.push({ address: `aws_instance.i${i}`, type: 'aws_instance', name: `i${i}`, change: { actions: ['create'], after: {} } });
  }
  for (let i = 0; i < 60; i += 1) {
    resource_changes.push({ address: `aws_s3_bucket.b${i}`, type: 'aws_s3_bucket', name: `b${i}`, change: { actions: ['create'], after: {} } });
  }
  const parsed = parseTerraformPlan({ resource_changes });
  assert.equal(parsed.edges.length, MAX_EDGES);
  assert.ok(parsed.edgesTruncated > 0, 'excess pairs are counted, not drawn');
  // Still renders in bounded time/space.
  const svg = renderStandaloneSvg(computeArchitectureLayout(parsed), { title: 'big' });
  assert.ok(svg.length < 50 * 1024 * 1024);
});

test('reference-based edge extraction extracts links from configuration expressions and attributes', () => {
  const plan = {
    resource_changes: [
      {
        address: 'aws_kms_key.app_key',
        type: 'aws_kms_key',
        name: 'app_key',
        provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], after: { arn: 'arn:aws:kms:us-east-1:123456789012:key/test-key-id' } }
      },
      {
        address: 'aws_s3_bucket.secure_data',
        type: 'aws_s3_bucket',
        name: 'secure_data',
        provider_name: 'registry.terraform.io/hashicorp/aws',
        change: {
          actions: ['create'],
          after: {
            server_side_encryption_configuration: {
              rule: { apply_server_side_encryption_by_default: { kms_master_key_id: 'arn:aws:kms:us-east-1:123456789012:key/test-key-id' } }
            }
          }
        }
      },
      {
        address: 'aws_lb.web',
        type: 'aws_lb',
        name: 'web',
        provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], after: { arn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/web/123' } }
      },
      {
        address: 'aws_lb_target_group.app',
        type: 'aws_lb_target_group',
        name: 'app',
        provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], after: { arn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/app/456' } }
      }
    ],
    configuration: {
      root_module: {
        resources: [
          {
            address: 'aws_lb.web',
            type: 'aws_lb',
            name: 'web',
            expressions: {
              default_target_group_arn: {
                references: ['aws_lb_target_group.app.arn', 'aws_lb_target_group.app']
              }
            }
          }
        ]
      }
    }
  };

  const parsed = parseTerraformPlan(plan);
  const kmsEdge = parsed.edges.find(e => e.source === 'aws_s3_bucket.secure_data' && e.target === 'aws_kms_key.app_key');
  assert.ok(kmsEdge, 'should infer edge from S3 bucket to KMS key via attribute ARN match');
  assert.equal(kmsEdge.relation, 'security');

  const lbEdge = parsed.edges.find(e => e.source === 'aws_lb.web' && e.target === 'aws_lb_target_group.app');
  assert.ok(lbEdge, 'should infer edge from ALB to Target Group via configuration references');
  assert.equal(lbEdge.relation, 'traffic');
});

test('layout engine routes edges snapping to node perimeter with arrowhead clearance', () => {
  const plan = {
    resource_changes: [
      {
        address: 'aws_instance.web',
        type: 'aws_instance',
        name: 'web',
        provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], after: {} }
      },
      {
        address: 'aws_s3_bucket.data',
        type: 'aws_s3_bucket',
        name: 'data',
        provider_name: 'registry.terraform.io/hashicorp/aws',
        change: { actions: ['create'], after: {} }
      }
    ],
    configuration: {
      root_module: {
        resources: [
          {
            address: 'aws_instance.web',
            type: 'aws_instance',
            name: 'web',
            expressions: {
              bucket: { references: ['aws_s3_bucket.data.bucket'] }
            }
          }
        ]
      }
    }
  };

  const parsed = parseTerraformPlan(plan);
  const layout = computeArchitectureLayout(parsed);
  assert.equal(layout.edges.length, 1);

  const edge = layout.edges[0];
  const sourceNode = layout.nodes.find(n => n.id === edge.source);
  const targetNode = layout.nodes.find(n => n.id === edge.target);

  // Target anchor should snap to card perimeter, not card center (targetNode.x + targetNode.width / 2)
  const targetCenterX = targetNode.x + targetNode.width / 2;
  const targetCenterY = targetNode.y + targetNode.height / 2;
  const isAtCenter = Math.abs(edge.x2 - targetCenterX) < 1 && Math.abs(edge.y2 - targetCenterY) < 1;
  assert.ok(!isAtCenter, 'connector endpoint must snap to perimeter, not node center');
  assert.ok(edge.x1 !== undefined && edge.y1 !== undefined && edge.x2 !== undefined && edge.y2 !== undefined);
});

test('subnet group titles reflect zone, region fallback, or missing zone', () => {
  // 1. GCP example: regional subnets use Region: <region>, not Zone: <region>
  const gcpPlan = JSON.parse(readFileSync(new URL('../examples/gcp-web-platform.plan.json', import.meta.url), 'utf8'));
  const gcpLayout = computeArchitectureLayout(parseTerraformPlan(gcpPlan));
  const gcpTitles = gcpLayout.containers.filter(c => c.type === 'zone').map(c => c.title);
  assert.ok(gcpTitles.includes('Region: us-central1'), `expected Region: us-central1, got ${JSON.stringify(gcpTitles)}`);
  assert.ok(gcpTitles.includes('Region: us-east1'), `expected Region: us-east1, got ${JSON.stringify(gcpTitles)}`);
  assert.ok(gcpTitles.every(t => !t.startsWith('Zone: ')), `unexpected Zone label for regional subnets: ${JSON.stringify(gcpTitles)}`);

  // 2. Azure examples: no "Default Availability Zone"
  for (const file of ['azure-three-tier.plan.json', 'azure-aks.plan.json']) {
    const azPlan = JSON.parse(readFileSync(new URL(`../examples/${file}`, import.meta.url), 'utf8'));
    const azLayout = computeArchitectureLayout(parseTerraformPlan(azPlan));
    const azTitles = azLayout.containers.filter(c => c.type === 'zone').map(c => c.title);
    assert.ok(azTitles.length > 0, `expected zone containers in ${file}`);
    assert.ok(azTitles.every(t => !t.includes('Default Availability Zone')), `unexpected Default Availability Zone in ${file}: ${JSON.stringify(azTitles)}`);
    assert.ok(azTitles.includes('No zone in the plan'), `expected "No zone in the plan" in ${file}, got ${JSON.stringify(azTitles)}`);
  }

  // 3. AWS three-tier example: still shows its two availability zones
  const awsPlan = JSON.parse(readFileSync(new URL('../examples/aws-three-tier.plan.json', import.meta.url), 'utf8'));
  const awsLayout = computeArchitectureLayout(parseTerraformPlan(awsPlan));
  const awsTitles = awsLayout.containers.filter(c => c.type === 'zone').map(c => c.title);
  assert.ok(awsTitles.filter(t => t.startsWith('Availability Zone: ')).length >= 2, `expected >=2 AWS Availability Zone titles, got ${JSON.stringify(awsTitles)}`);

  // 4. Synthetic AWS subnet with region only (zone unknown until apply) -> Region: eu-west-1
  const synthPlan = {
    format_version: '1.2',
    planned_values: {
      root_module: {
        resources: [
          {
            address: 'aws_vpc.main',
            type: 'aws_vpc',
            name: 'main',
            provider_name: 'registry.terraform.io/hashicorp/aws',
            values: { id: 'vpc-1', cidr_block: '10.0.0.0/16' }
          },
          {
            address: 'aws_subnet.regional',
            type: 'aws_subnet',
            name: 'regional',
            provider_name: 'registry.terraform.io/hashicorp/aws',
            values: { id: 'subnet-1', vpc_id: 'vpc-1', cidr_block: '10.0.1.0/24', region: 'eu-west-1' }
          }
        ]
      }
    }
  };
  const synthLayout = computeArchitectureLayout(parseTerraformPlan(synthPlan));
  const synthTitles = synthLayout.containers.filter(c => c.type === 'zone').map(c => c.title);
  assert.deepEqual(synthTitles, ['Region: eu-west-1']);
});

test('exported SVG legend wraps to stay within narrow diagrams and shows only present entries', () => {
  const layout = {
    bounds: { width: 420, height: 300 },
    containers: [],
    nodes: [
      {
        id: 'aws_lb.web',
        name: 'web',
        type: 'aws_lb',
        action: 'create',
        x: 40,
        y: 60,
        width: 170,
        height: 76,
        icon: { svg: '<svg viewBox="0 0 64 64"></svg>', name: 'ALB', categoryColor: '#38bdf8' }
      },
      {
        id: 'aws_instance.app',
        name: 'app',
        type: 'aws_instance',
        action: 'update',
        x: 220,
        y: 60,
        width: 170,
        height: 76,
        icon: { svg: '<svg viewBox="0 0 64 64"></svg>', name: 'EC2', categoryColor: '#f59e0b' }
      }
    ],
    edges: [
      { id: 'e1', source: 'aws_lb.web', target: 'aws_instance.app', label: 'Forward', type: 'traffic', srcPos: { x: 210, y: 98 }, tgtPos: { x: 220, y: 98 } },
      { id: 'e2', source: 'aws_lb.web', target: 'aws_instance.app', label: 'Secured By', type: 'security', srcPos: { x: 210, y: 108 }, tgtPos: { x: 220, y: 108 } },
      { id: 'e3', source: 'aws_lb.web', target: 'aws_instance.app', label: 'Route', type: 'dependency', srcPos: { x: 210, y: 118 }, tgtPos: { x: 220, y: 118 } },
      { id: 'e4', source: 'aws_lb.web', target: 'aws_instance.app', label: 'VPC Peering', type: 'peering', srcPos: { x: 210, y: 128 }, tgtPos: { x: 220, y: 128 } },
      { id: 'e5', source: 'aws_lb.web', target: 'aws_instance.app', label: 'Data', type: 'solid', srcPos: { x: 210, y: 138 }, tgtPos: { x: 220, y: 138 } }
    ]
  };

  const svg = renderStandaloneSvg(layout, { title: 'Narrow VPC' });
  const widthMatch = svg.match(/<svg[^>]*width="(\d+)"/);
  assert.ok(widthMatch, 'SVG should declare width');
  const svgWidth = Number(widthMatch[1]);

  const legendMatch = svg.match(/<g class="legend">([\s\S]*?)<\/g>/);
  assert.ok(legendMatch, 'SVG should include legend group');
  const legendMarkup = legendMatch[1];

  // Present actions & link types appear; absent actions do not
  assert.match(legendMarkup, /Create \(\+\)/);
  assert.match(legendMarkup, /Modify \(~\)/);
  assert.doesNotMatch(legendMarkup, /Destroy \(-\)/);
  assert.doesNotMatch(legendMarkup, /Unchanged/);

  assert.match(legendMarkup, /Traffic Flow/);
  assert.match(legendMarkup, /Security\/Access/);
  assert.match(legendMarkup, /Dependency/);
  assert.match(legendMarkup, /Peering/);
  assert.match(legendMarkup, /Reference/);

  // Every legend text item must fit inside the SVG width (with estimated text width)
  const textMatches = [...legendMarkup.matchAll(/<text x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)"[^>]*>([^<]+)<\/text>/g)];
  assert.ok(textMatches.length >= 7, 'should render all present legend labels');
  const distinctYs = new Set(textMatches.map(m => m[2]));
  assert.ok(distinctYs.size >= 2, 'narrow diagram legend should wrap onto multiple rows');
  for (const [, xStr, , label] of textMatches) {
    const x = Number(xStr);
    const estRight = x + label.length * 6.2;
    assert.ok(estRight <= svgWidth, `legend label "${label}" extends past SVG width (${estRight} > ${svgWidth})`);
  }

  // Traffic edges render in blue matching the Traffic Flow legend entry
  const trafficEdgeMatch = svg.match(/<g class="diagram-edge edge-traffic[\s\S]*?<path class="edge-path"[^>]*stroke="([^"]+)"/);
  assert.ok(trafficEdgeMatch, 'should render traffic edge');
  assert.match(trafficEdgeMatch[1], /rgba\(56,\s*189,\s*248,/);

  // Legend link entries match edge colors and dash styles
  assert.match(legendMarkup, /stroke="#38bdf8"[^>]*\/>\s*<text[^>]*>Traffic Flow/);
  assert.match(legendMarkup, /stroke="#f59e0b"[^>]*stroke-dasharray="5 3"[^>]*\/>\s*<text[^>]*>Security\/Access/);
  assert.match(legendMarkup, /stroke="#818cf8"[^>]*stroke-dasharray="6 4"[^>]*\/>\s*<text[^>]*>Dependency/);
  assert.match(legendMarkup, /stroke="#c084fc"[^>]*\/>\s*<text[^>]*>Peering/);
  assert.match(legendMarkup, /stroke="#94a3b8"[^>]*\/>\s*<text[^>]*>Reference/);
});

/** One planned resource; `unknown` lists the arguments only known after apply. */
function planned(address, { after = {}, unknown = [] } = {}) {
  const parts = address.replace(/\[[^\]]*\]/g, '').split('.');
  const module = address.match(/^((?:module\.\w+(?:\[[^\]]*\])?\.)+)/)?.[1].slice(0, -1);
  return {
    address,
    ...(module ? { module_address: module } : {}),
    type: parts.at(-2),
    name: parts.at(-1),
    provider_name: 'registry.terraform.io/hashicorp/aws',
    change: {
      actions: ['create'], before: null, after,
      after_unknown: Object.fromEntries(['id', ...unknown].map(key => [key, true]))
    }
  };
}

/** One configured resource, with the references of each argument. */
function configured(address, references = {}) {
  return {
    address,
    expressions: Object.fromEntries(
      Object.entries(references).map(([key, refs]) => [key, { references: refs }]))
  };
}

const parentOf = (parsed, id) => parsed.nodes.find(n => n.id === id).parentNetworkId;

test('references are followed from one module into another', () => {
  const parsed = parseTerraformPlan({
    resource_changes: [
      planned('aws_vpc.legacy'),
      planned('module.subnets.aws_subnet.app', { unknown: ['vpc_id'] }),
      planned('module.subnets.module.sg.aws_security_group.app', { unknown: ['vpc_id'] }),
      planned('module.vpc.aws_vpc.this'),
      planned('module.storage.aws_s3_bucket.data', { unknown: ['kms_key_id'] }),
      planned('aws_kms_key.main')
    ],
    configuration: {
      root_module: {
        resources: [configured('aws_vpc.legacy'), configured('aws_kms_key.main')],
        module_calls: {
          // Listed before the module whose output it uses.
          subnets: {
            expressions: { vpc_id: { references: ['module.vpc.vpc_id', 'module.vpc'] } },
            module: {
              resources: [configured('aws_subnet.app', { vpc_id: ['var.vpc_id'] })],
              module_calls: {
                sg: {
                  expressions: { network: { references: ['var.vpc_id'] } },
                  module: { resources: [configured('aws_security_group.app', { vpc_id: ['var.network'] })] }
                }
              }
            }
          },
          vpc: {
            module: {
              outputs: { vpc_id: { expression: { references: ['aws_vpc.this.id', 'aws_vpc.this'] } } },
              resources: [configured('aws_vpc.this')]
            }
          },
          storage: {
            expressions: { key: { references: ['aws_kms_key.main.arn', 'aws_kms_key.main'] } },
            module: { resources: [configured('aws_s3_bucket.data', { kms_key_id: ['var.key'] })] }
          }
        }
      }
    }
  });
  assert.equal(parentOf(parsed, 'module.subnets.aws_subnet.app'), 'module.vpc.aws_vpc.this');
  assert.equal(parentOf(parsed, 'module.subnets.module.sg.aws_security_group.app'), 'module.vpc.aws_vpc.this');
  assert.ok(parsed.edges.some(e =>
    [e.source, e.target].sort().join() === 'aws_kms_key.main,module.storage.aws_s3_bucket.data'),
  'a reference passed into a module is drawn as a connection');
});

test('a subnet that names a VPC outside the plan is not put in another one', () => {
  const plan = {
    resource_changes: [
      planned('aws_vpc.new'),
      planned('aws_subnet.existing', { after: { vpc_id: 'vpc-0existing99' } }),
      planned('aws_subnet.looked_up', { unknown: ['vpc_id'] }),
      planned('aws_subnet.unspecified'),
      planned('aws_instance.web', { unknown: ['subnet_id'] })
    ],
    configuration: {
      root_module: {
        resources: [
          configured('aws_subnet.looked_up', { vpc_id: ['data.aws_vpc.shared.id', 'data.aws_vpc.shared'] }),
          configured('aws_instance.web', { subnet_id: ['aws_subnet.existing.id', 'aws_subnet.existing'] })
        ]
      }
    }
  };
  const parsed = parseTerraformPlan(plan);
  assert.equal(parentOf(parsed, 'aws_subnet.existing'), null);
  assert.equal(parentOf(parsed, 'aws_subnet.looked_up'), null);
  assert.equal(parentOf(parsed, 'aws_subnet.unspecified'), 'aws_vpc.new', 'no reference at all keeps the fallback');

  // Outside any VPC still means on the canvas.
  const layout = computeArchitectureLayout(parsed);
  for (const id of ['aws_subnet.existing', 'aws_subnet.looked_up', 'aws_instance.web']) {
    const node = layout.nodes.find(n => n.id === id);
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), `${id} must be drawn`);
  }
});

test('a subnet whose VPC is outside the plan is drawn around its resources', () => {
  const inSubnet = { after: { subnet_id: 'subnet-0aa11' } };
  const layout = computeArchitectureLayout(parseTerraformPlan({
    resource_changes: [
      planned('aws_vpc.other', { after: { id: 'vpc-0other' } }),
      planned('aws_subnet.app', { after: { id: 'subnet-0aa11', vpc_id: 'vpc-0abc', cidr_block: '10.0.1.0/24' } }),
      planned('aws_subnet.data', { after: { id: 'subnet-0cc33', vpc_id: 'vpc-0abc' } }),
      planned('aws_subnet.empty', { after: { id: 'subnet-0bb22', vpc_id: 'vpc-0abc' } }),
      planned('aws_instance.web', inSubnet),
      planned('aws_instance.api', inSubnet),
      // Names a VPC from the plan as well; its subnet still decides where it goes.
      planned('aws_instance.both', { after: { subnet_id: 'subnet-0aa11', vpc_id: 'vpc-0other' } }),
      // Spans two subnets: drawn in the first one, with a line to the second.
      planned('aws_db_subnet_group.db', { after: { subnet_ids: ['subnet-0cc33', 'subnet-0aa11'] } }),
      planned('aws_s3_bucket.logs')
    ]
  }));
  const nodeOf = id => layout.nodes.find(n => n.id === id);
  const boxOf = id => layout.containers.find(c => c.id === id);
  const contains = (outer, inner) =>
    inner.x >= outer.x && inner.x + inner.width <= outer.x + outer.width &&
    inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height;
  const overlaps = (a, b) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  const app = boxOf('aws_subnet.app');
  assert.equal(app?.type, 'subnet');
  for (const id of ['aws_instance.web', 'aws_instance.api', 'aws_instance.both']) {
    assert.ok(contains(app, nodeOf(id)), `${id} must be inside its subnet`);
  }
  assert.ok(contains(boxOf('aws_subnet.data'), nodeOf('aws_db_subnet_group.db')));
  assert.ok(layout.edges.some(e => [e.source, e.target].sort().join() === 'aws_db_subnet_group.db,aws_subnet.app'),
    'a line to the subnet ends at its box');

  assert.equal(boxOf('aws_subnet.empty'), undefined, 'a subnet without resources stays a card');
  const separate = [
    app, boxOf('aws_subnet.data'), boxOf('aws_vpc.other'), nodeOf('aws_subnet.empty'), nodeOf('aws_s3_bucket.logs')
  ];
  separate.forEach((a, i) => separate.slice(i + 1).forEach(b =>
    assert.ok(!overlaps(a, b), `${a.id} and ${b.id} must not overlap`)));
});

test('a VPC named through a local or another resource is still found', () => {
  // The shape of terraform-aws-modules/vpc: `vpc_id = local.vpc_id`, and locals are not in the plan.
  const network = {
    resources: [
      configured('aws_vpc.this'),
      configured('aws_subnet.private', { vpc_id: ['local.vpc_id'] })
    ]
  };
  const parsed = parseTerraformPlan({
    resource_changes: [
      planned('aws_vpc.a'),
      planned('aws_vpc.b'),
      planned('aws_vpc_ipv4_cidr_block_association.extra', { unknown: ['vpc_id'] }),
      planned('aws_subnet.extra', { unknown: ['vpc_id'] }),
      planned('aws_subnet.ambiguous', { unknown: ['vpc_id'] }),
      planned('aws_subnet.hinted', { unknown: ['vpc_id'] }),
      planned('module.net["blue"].aws_vpc.this'),
      planned('module.net["green"].aws_vpc.this'),
      planned('module.net["green"].aws_subnet.private', { unknown: ['vpc_id'] })
    ],
    configuration: {
      root_module: {
        resources: [
          configured('aws_vpc_ipv4_cidr_block_association.extra', { vpc_id: ['aws_vpc.b.id', 'aws_vpc.b'] }),
          configured('aws_subnet.extra', {
            vpc_id: ['aws_vpc_ipv4_cidr_block_association.extra.vpc_id', 'aws_vpc_ipv4_cidr_block_association.extra']
          }),
          configured('aws_subnet.ambiguous', { vpc_id: ['local.vpc_id'] }),
          configured('aws_subnet.hinted', {
            vpc_id: ['local.vpc_id'], cidr_block: ['aws_vpc.b.cidr_block', 'aws_vpc.b']
          })
        ],
        module_calls: { net: { module: network } }
      }
    }
  });
  assert.equal(parentOf(parsed, 'aws_subnet.extra'), 'aws_vpc.b');
  assert.equal(parentOf(parsed, 'aws_subnet.hinted'), 'aws_vpc.b');
  assert.equal(parentOf(parsed, 'aws_subnet.ambiguous'), null, 'two VPCs to choose from: do not guess');
  assert.equal(parentOf(parsed, 'module.net["green"].aws_subnet.private'), 'module.net["green"].aws_vpc.this');
});

test('circular and very long module references do not hang or overflow', () => {
  const module_calls = {
    loop: {
      expressions: { x: { references: ['module.loop.x'] } },
      module: {
        outputs: { x: { expression: { references: ['var.x', 'var.constructor'] } } },
        resources: [configured('aws_subnet.app', { vpc_id: ['var.x', 'module.missing.id', 'var.missing'] })]
      }
    }
  };
  const depth = 20000;
  for (let i = 0; i < depth; i += 1) {
    module_calls[`m${i}`] = {
      expressions: { x: { references: [i ? `module.m${i - 1}.x` : 'aws_vpc.main.id'] } },
      module: { outputs: { x: { expression: { references: ['var.x'] } } } }
    };
  }
  const parsed = parseTerraformPlan({
    resource_changes: [
      planned('aws_vpc.main'),
      planned('aws_subnet.far', { unknown: ['vpc_id'] }),
      planned('module.loop.aws_subnet.app', { unknown: ['vpc_id'] })
    ],
    configuration: {
      root_module: {
        resources: [configured('aws_subnet.far', { vpc_id: [`module.m${depth - 1}.x`] })],
        module_calls
      }
    }
  });
  assert.equal(parentOf(parsed, 'aws_subnet.far'), 'aws_vpc.main');
  assert.equal(parentOf(parsed, 'module.loop.aws_subnet.app'), null);
});

/** Parses existing resources, given as `address: attributes`. */
function parseExisting(resources) {
  return parseTerraformPlan({
    resource_changes: Object.entries(resources).map(([address, values]) => {
      const [type, name] = address.split('.');
      return { address, type, name, change: { actions: ['no-op'], before: values, after: values } };
    })
  });
}

const edgesOf = (parsed) => parsed.edges.map(e => `${e.source} -> ${e.target}`);

test('a subnet is placed by the whole name or id of its network', () => {
  const azure = parseExisting({
    'azurerm_virtual_network.app': { name: 'vnet-app' },
    'azurerm_virtual_network.dr': { name: 'vnet-app-dr' },
    'azurerm_subnet.app': { name: 'snet-1', virtual_network_name: 'VNET-APP' },
    'azurerm_subnet.dr': { name: 'snet-2', virtual_network_name: 'vnet-app-dr' }
  });
  assert.equal(parentOf(azure, 'azurerm_subnet.app'), 'azurerm_virtual_network.app');
  assert.equal(parentOf(azure, 'azurerm_subnet.dr'), 'azurerm_virtual_network.dr');

  const aws = parseExisting({
    'aws_vpc.vpc': { id: 'vpc-0aaa1111' },
    'aws_subnet.own': { vpc_id: 'vpc-0aaa1111' },
    'aws_subnet.other': { vpc_id: 'vpc-0bbb2222' }
  });
  assert.equal(parentOf(aws, 'aws_subnet.own'), 'aws_vpc.vpc');
  assert.equal(parentOf(aws, 'aws_subnet.other'), null, 'its VPC is not in the plan');

  const gcp = parseExisting({
    'google_compute_network.main': { name: 'main', id: 'projects/p/global/networks/main' },
    'google_compute_subnetwork.app': { network: 'https://www.googleapis.com/compute/v1/projects/p/global/networks/main' }
  });
  assert.equal(parentOf(gcp, 'google_compute_subnetwork.app'), 'google_compute_network.main');
});

test('a value that only resembles a resource name is not a connection', () => {
  const parsed = parseExisting({
    'aws_instance.web': { tenancy: 'default', availability_zone: 'eu-west-1a' },
    'aws_security_group.default': { name: 'default', id: 'sg-0aaa1111' },
    'aws_iam_policy.invoke': {
      name: 'invoke',
      policy: '{"Statement":[{"Sid":"lambda","Effect":"Allow","Action":"lambda:InvokeFunction","Resource":"*"}]}'
    },
    'aws_iam_role.lambda': { name: 'lambda', id: 'lambda', arn: 'arn:aws:iam::123456789012:role/lambda' }
  });
  assert.deepEqual(edgesOf(parsed), []);
});

test('a name counts in an argument that refers to that type of resource', () => {
  const parsed = parseExisting({
    'aws_instance.web': { security_groups: ['default'] },
    'aws_security_group.default': { name: 'default', id: 'sg-0aaa1111' },
    'aws_placement_group.default': { name: 'default' },
    'aws_iam_role_policy.inline': { name: 'inline', role: 'worker' },
    'aws_iam_role.worker': { name: 'worker', id: 'worker' }
  });
  assert.deepEqual(edgesOf(parsed).sort(), [
    'aws_iam_role_policy.inline -> aws_iam_role.worker',
    'aws_instance.web -> aws_security_group.default'
  ]);
});

test('ARNs are found inside policies and invocation URIs', () => {
  const orders = 'arn:aws:lambda:eu-west-1:123456789012:function:orders';
  const parsed = parseExisting({
    'aws_iam_policy.read': {
      policy: '{"Statement":[{"Action":"s3:GetObject","Resource":["arn:aws:s3:::logs-archive/2026/*"]}]}'
    },
    'aws_s3_bucket.logs': { id: 'logs', arn: 'arn:aws:s3:::logs' },
    'aws_s3_bucket.archive': { id: 'logs-archive', arn: 'arn:aws:s3:::logs-archive' },
    'aws_lambda_permission.orders': {
      source_uri: `arn:aws:apigateway:eu-west-1:lambda:path/2015-03-31/functions/${orders}/invocations`
    },
    'aws_lambda_function.orders': { function_name: 'orders', arn: orders },
    'aws_lambda_function.orders_dlq': { function_name: 'orders-dlq', arn: `${orders}-dlq` }
  });
  const edges = edgesOf(parsed);
  assert.ok(edges.includes('aws_iam_policy.read -> aws_s3_bucket.archive'));
  assert.ok(!edges.includes('aws_iam_policy.read -> aws_s3_bucket.logs'));
  assert.ok(edges.includes('aws_lambda_permission.orders -> aws_lambda_function.orders'));
  assert.ok(!edges.includes('aws_lambda_permission.orders -> aws_lambda_function.orders_dlq'));
});

test('sample plans connect the EKS secret to its key and the AKS role assignment to its registry', () => {
  const example = (file) => JSON.parse(readFileSync(new URL(`../examples/${file}`, import.meta.url), 'utf8'));
  const cases = [
    [[SAMPLE_PLANS.eksCluster.data, example('aws-eks.plan.json')], 'aws_secretsmanager_secret.db_credentials', 'aws_kms_key.cmk'],
    [[SAMPLE_PLANS.azureAks.data, example('azure-aks.plan.json')], 'azurerm_role_assignment.acr_pull', 'azurerm_container_registry.platform']
  ];
  for (const [plans, source, target] of cases) {
    for (const plan of plans) {
      const { edges } = parseTerraformPlan(plan);
      assert.ok(edges.some((e) => e.source === source && e.target === target), `${source} -> ${target}`);
    }
  }
});

test('subnets are labelled public or private from the plan, then from their name', () => {
  const clouds = {
    aws: ['aws_vpc', 'aws_subnet', { vpc_id: 'net-1' }],
    google: ['google_compute_network', 'google_compute_subnetwork', { network: 'net-1' }],
    azurerm: ['azurerm_virtual_network', 'azurerm_subnet', { virtual_network_name: 'net-1' }]
  };
  const labelOf = (cloud, name, attrs) => {
    const [networkType, subnetType, reference] = clouds[cloud];
    const resource = (type, resourceName, after) => ({
      address: `${type}.${resourceName}`, type, name: resourceName, change: { actions: ['create'], after }
    });
    const parsed = parseTerraformPlan({
      resource_changes: [
        resource(networkType, 'main', { id: 'net-1', name: 'net-1' }),
        resource(subnetType, name, { ...reference, ...attrs })
      ]
    });
    const svg = renderStandaloneSvg(computeArchitectureLayout(parsed), parsed);
    return svg.match(/^\s*(?:(\w+) · )?Subnet(?:work)?: /m)[1];
  };

  const cases = [
    // The three subnets from the issue, and one that really is public.
    ['aws', 'private_db', { map_public_ip_on_launch: false, tags: { Name: 'private-db', Team: 'ledger' } }, 'private'],
    ['aws', 'private_app', { map_public_ip_on_launch: false, tags: { Repo: 'git@github.com:acme/infra-public.git' } }, 'private'],
    ['google', 'private', { name: 'private-db', private_ip_google_access: false }, 'private'],
    ['aws', 'a', { map_public_ip_on_launch: true, tags: { Name: 'public-a' } }, 'public'],

    // Only whole words of the name count, and "private" wins over the others.
    ['aws', 'db', { map_public_ip_on_launch: false, tags: { Name: 'ledger', Topic: 'knowledge' } }, 'private'],
    ['aws', 'knowledge', { tags: { Team: 'edge' } }, undefined],
    ['aws', 'edge', { tags: { Name: 'private-edge' } }, 'private'],
    ['azurerm', 'gw', { name: 'GatewaySubnet' }, 'public'],

    // `false` is also the default on public subnets, so the name decides.
    ['aws', 'public_1a', { map_public_ip_on_launch: false }, 'public'],

    // No label when the plan does not say.
    ['google', 'app', { name: 'app', private_ip_google_access: false }, undefined],
    ['azurerm', 'app', { name: 'app' }, undefined]
  ];
  for (const [cloud, name, attrs, expected] of cases) {
    assert.equal(labelOf(cloud, name, attrs), expected, `${cloud} ${name} ${JSON.stringify(attrs)}`);
  }
});

test('standalone diagrams describe resource totals and a bounded list of changes', () => {
  const resource = (type, name, action, address = `${type}.${name}`) => ({
    type, name, address,
    change: { actions: [action], before: {}, after: {} }
  });
  const plan = { resource_changes: [
    ...Array.from({ length: 21 }, (_, i) => resource('aws_s3_bucket', `bucket${i}`, 'create')),
    resource('aws_vpc', 'network', 'no-op'),
    resource('aws_instance', 'gone', 'delete', 'module.hr.aws_instance.<gone&>')
  ] };
  const layout = computeArchitectureLayout(parseTerraformPlan(plan));
  const svg = renderStandaloneSvg(layout, { title: 'Plan & changes' });
  const titleId = svg.match(/aria-labelledby="([^"]+)"/)?.[1];
  const descId = svg.match(/aria-describedby="([^"]+)"/)?.[1];
  assert.ok(titleId && descId && titleId !== descId);
  assert.ok(svg.includes(`<title id="${titleId}">Plan &amp; changes</title>`));
  const description = svg.match(/<desc id="([^"]+)">([^<]+)<\/desc>/);
  assert.equal(description?.[1], descId);
  const summary = description[2];
  assert.match(summary, /23 resources in 1 network\. 21 to create, 0 to update, 0 to replace, 1 to destroy, 1 unchanged\./);
  assert.match(summary, /Destroy: module\.hr\.aws_instance\.&lt;gone&amp;&gt;/);
  assert.ok(summary.indexOf('Destroy:') < summary.indexOf('Create:'));
  assert.match(summary, /aws_s3_bucket\.bucket18/);
  assert.doesNotMatch(summary, /aws_s3_bucket\.bucket19|aws_s3_bucket\.bucket20/);
  assert.match(summary, /and 2 more/);
  assert.doesNotMatch(summary, /aws_vpc\.network/);

  const second = renderStandaloneSvg(computeArchitectureLayout(parseTerraformPlan(plan)), { title: 'Plan & changes' });
  assert.equal(second.match(/aria-labelledby="([^"]+)"/)?.[1], titleId);
  assert.equal(second.match(/aria-describedby="([^"]+)"/)?.[1], descId);
  assert.equal(second, svg);
  const differentTitle = renderStandaloneSvg(layout, { title: 'Other plan' });
  assert.notEqual(differentTitle.match(/aria-labelledby="([^"]+)"/)?.[1], titleId);
  const differentPlan = { resource_changes: [...plan.resource_changes, resource('aws_instance', 'other', 'no-op')] };
  const differentSvg = renderStandaloneSvg(computeArchitectureLayout(parseTerraformPlan(differentPlan)), { title: 'Plan & changes' });
  assert.notEqual(differentSvg.match(/aria-labelledby="([^"]+)"/)?.[1], titleId);
  assert.notEqual(differentSvg.match(/aria-describedby="([^"]+)"/)?.[1], descId);
  const movedLayout = { ...layout, nodes: layout.nodes.map(node => node.x === undefined ? node : { ...node, x: node.x + 1 }) };
  const movedSvg = renderStandaloneSvg(movedLayout, { title: 'Plan & changes' });
  assert.equal(movedSvg.match(/<desc id="[^"]+">([^<]+)<\/desc>/)?.[1], summary);
  assert.notEqual(movedSvg.match(/aria-labelledby="([^"]+)"/)?.[1], titleId);
});

test('standalone empty diagrams describe zero resources without listing changes', () => {
  const layout = computeArchitectureLayout(parseTerraformPlan({ resource_changes: [] }));
  const svg = renderStandaloneSvg(layout);
  assert.match(svg, /<desc id="[^"]+">0 resources in 0 networks\. 0 to create, 0 to update, 0 to replace, 0 to destroy, 0 unchanged\.<\/desc>/);
});

test('standalone descriptions announce updates and use singular counts', () => {
  const plan = { resource_changes: [{
    type: 'aws_instance', name: 'web', address: 'aws_instance.web',
    change: { actions: ['update'], before: {}, after: {} }
  }] };
  const svg = renderStandaloneSvg(computeArchitectureLayout(parseTerraformPlan(plan)));
  assert.match(svg, /<desc id="[^"]+">1 resource in 0 networks\. 0 to create, 1 to update, 0 to replace, 0 to destroy, 0 unchanged\. Update: aws_instance\.web\.<\/desc>/);
});

test('networks and subnets show what the plan does to them', () => {
  const colors = { create: '#10b981', update: '#f59e0b', replace: '#a855f7', delete: '#ef4444', 'no-op': '#64748b' };
  const symbols = { create: '+', update: '~', replace: '±', delete: '-', 'no-op': '•' };
  const resource = (type, name, action, attrs) => ({
    address: `${type}.${name}`, type, name,
    change: { actions: action === 'replace' ? ['delete', 'create'] : [action], before: action === 'create' ? null : attrs, after: action === 'delete' ? null : attrs }
  });
  const boxOf = (svg, id) => svg.match(new RegExp(`<g class="container-\\w+" data-id="${id}"[^]*?</g>`))[0];

  for (const action of Object.keys(colors)) {
    // In both plans only one container changes.
    for (const changed of ['aws_vpc.main', 'aws_subnet.a']) {
      const actionOf = address => (address === changed ? action : 'no-op');
      const parsed = parseTerraformPlan({
        resource_changes: [
          resource('aws_vpc', 'main', actionOf('aws_vpc.main'), { id: 'vpc-1' }),
          resource('aws_subnet', 'a', actionOf('aws_subnet.a'), { id: 'subnet-a', vpc_id: 'vpc-1' }),
          resource('aws_subnet', 'b', 'no-op', { id: 'subnet-b', vpc_id: 'vpc-1' }),
          resource('aws_instance', 'web', 'no-op', { id: 'i-1', subnet_id: 'subnet-b' })
        ]
      });
      const svg = renderStandaloneSvg(computeArchitectureLayout(parsed), { title: 'Containers' });
      const box = boxOf(svg, changed);
      assert.match(box, new RegExp(`<circle [^>]*fill="${colors[action]}"`), `${changed} ${action}`);
      assert.equal(box.match(/font-weight="bold">(.)</)[1], symbols[action], `${changed} ${action}`);
      assert.match(boxOf(svg, 'aws_subnet.b'), /font-weight="bold">•</);

      const border = id => boxOf(svg, id).match(/stroke="([^"]+)"/)[1];
      if (changed === 'aws_subnet.a' && action !== 'no-op') {
        assert.notEqual(border('aws_subnet.a'), border('aws_subnet.b'), `the border of a subnet to ${action} stands out`);
      }
    }
  }
});
