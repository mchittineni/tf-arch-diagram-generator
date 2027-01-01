import {
  getIconForType,
  getProviderForType,
  getProvider,
  readFirstAttr
} from '../providers/index.js';
import { planStatus } from './planStatus.js';
import { hideInChange, hideInState, isHiddenValue } from './sensitiveValues.js';

/**
 * Parses Terraform Plan JSON (`terraform show -json tfplan`) or planned-state
 * JSON into a provider-agnostic graph of nodes, containers and edges.
 *
 * Resources from AWS, Google Cloud and Azure can appear in the same plan; each
 * resource is resolved through its own provider definition, so multi-cloud
 * plans render as multiple network hierarchies in one diagram.
 *
 * Values that Terraform marks as sensitive are hidden first, so no node, label
 * or link can show them. `raw` is the plan as it was given.
 */
export function parseTerraformPlan(planData) {
  let json = planData;
  if (typeof planData === 'string') {
    try {
      json = JSON.parse(planData);
    } catch (e) {
      throw new Error(`Invalid JSON format: ${e.message}`);
    }
  }

  if (!json || typeof json !== 'object') {
    throw new Error('Plan JSON must be an object produced by `terraform show -json`.');
  }

  const stats = { create: 0, update: 0, replace: 0, delete: 0, noop: 0, total: 0 };
  const allNodes = [];

  const resourceChanges = Array.isArray(json.resource_changes) ? json.resource_changes : [];

  resourceChanges.forEach((rc, index) => {
    // A hand-edited or truncated plan can carry nulls or partial entries;
    // skip what cannot be a resource and default what merely lacks a field.
    if (!rc || typeof rc !== 'object') return;
    const actions = Array.isArray(rc.change?.actions) ? rc.change.actions : ['no-op'];
    let action = 'noop';
    // Terraform lists a replacement as both actions; the order says which comes first.
    if (actions.includes('create') && actions.includes('delete')) action = 'replace';
    else if (actions.includes('create')) action = 'create';
    else if (actions.includes('delete')) action = 'delete';
    else if (actions.includes('update')) action = 'update';

    const change = hideInChange(rc.change);
    const type = typeof rc.type === 'string' && rc.type ? rc.type : 'unknown';
    const address = typeof rc.address === 'string' && rc.address
      ? rc.address
      : `${type}.${rc.name || `resource_${index}`}`;

    allNodes.push(buildNode({
      address,
      // A deposed object is the old copy of a resource being replaced; it
      // shares the address with its successor, so give it a distinct id.
      id: rc.deposed ? `${address}#deposed-${rc.deposed}` : address,
      name: rc.name,
      index: rc.index,
      type,
      providerNameRaw: rc.provider_name,
      action,
      before: change?.before || {},
      after: change?.after || {},
      afterUnknown: change?.after_unknown || {},
      module: rc.module_address || null
    }));
    stats[action] += 1;
    stats.total += 1;
  });

  // Fall back to planned/prior state when the plan carries no resource_changes.
  if (allNodes.length === 0) {
    for (const r of collectStateResources(json)) {
      allNodes.push(buildNode({
        address: r.address,
        name: r.name,
        index: r.index,
        type: r.type,
        providerNameRaw: r.provider_name,
        action: 'create',
        before: {},
        after: hideInState(r).values || {},
        module: r.module_address || null
      }));
      stats.create += 1;
      stats.total += 1;
    }
  }

  const networkNodes = [];
  const subnetNodes = [];
  const otherNodes = [];

  allNodes.forEach(node => {
    const { hierarchy } = node.provider;
    if (hierarchy.networkTypes.includes(node.type)) networkNodes.push(node);
    else if (hierarchy.subnetTypes.includes(node.type)) subnetNodes.push(node);
    else otherNodes.push(node);
  });

  // `terraform show -json` only carries resolved values: on create, a
  // subnet_id that points at another planned resource is absent from `after`
  // (listed in `after_unknown`), so the containment hierarchy is recovered
  // from the configuration's expression references instead.
  const configReferences = collectConfigurationReferences(json.configuration);
  allNodes.forEach(node => {
    node.configReferences = configReferences.get(stripIndexes(node.address))?.targets || null;
  });

  resolveSubnetParents(subnetNodes, networkNodes, configReferences);
  resolveResourceParents(otherNodes, subnetNodes, networkNodes);

  const nodes = [...networkNodes, ...subnetNodes, ...otherNodes];
  const { edges, truncated: edgesTruncated } = inferEdges(nodes);

  const providerIds = Array.from(new Set(nodes.map(n => n.providerId)));

  return {
    nodes,
    networkNodes,
    subnetNodes,
    edges,
    edgesTruncated,
    stats,
    ...planStatus(json),
    providerIds,
    providers: providerIds.map(id => {
      const p = getProvider(id);
      return { id: p.id, name: p.name, shortName: p.shortName, accentColor: p.accentColor };
    }),
    raw: json
  };
}

/** Walks `planned_values` / `prior_state` root and child modules for resources. */
function collectStateResources(json) {
  const roots = [
    json.planned_values?.root_module,
    json.prior_state?.values?.root_module,
    json.values?.root_module
  ].filter(Boolean);

  const out = [];
  const walk = (module) => {
    (module.resources || []).forEach(r => out.push(r));
    (module.child_modules || []).forEach(walk);
  };
  roots.forEach(walk);
  return out;
}

function formatIndex(index) {
  if (typeof index === 'number') return `[${index}]`;
  if (typeof index === 'string') return `[${JSON.stringify(index)}]`;
  return '';
}

function buildNode({ address, id = address, name, index, type, providerNameRaw, action, before, after, afterUnknown = {}, module }) {
  const provider = getProviderForType(type);
  const { hierarchy } = provider;
  const values = [after, before];

  return {
    id,
    address,
    name: name || address,
    index: index !== undefined && index !== null ? index : null,
    displayName: `${name || address}${formatIndex(index)}`,
    type,
    providerId: provider.id,
    provider,
    providerName: providerNameRaw || provider.id,
    module,
    action,
    icon: getIconForType(type),
    before: before || {},
    after: after || {},
    afterUnknown,
    parentNetworkId: null,
    parentSubnetId: null,
    zone: stringifyRef(readFirstAttr(values, hierarchy.zoneKeys)),
    region: stringifyRef(readFirstAttr(values, hierarchy.regionKeys)),
    cidr: stringifyRef(readFirstAttr(values, hierarchy.cidrKeys)),
    group: stringifyRef(readFirstAttr(values, hierarchy.groupKeys)),
    tags: readFirstAttr(values, hierarchy.tagKeys) || {},
    dependencies: [],
    configReferences: null
  };
}

/** `module.m["a"].aws_instance.web[0]` → `module.m.aws_instance.web` */
function stripIndexes(address) {
  // Linear scan rather than /\[[^\]]*\]/g: addresses come from the plan, and
  // a run of unmatched '[' makes that regex quadratic. Same semantics — an
  // unterminated '[' is kept verbatim.
  const text = String(address || '');
  let out = '';
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('[', i);
    if (open === -1) { out += text.slice(i); break; }
    const close = text.indexOf(']', open + 1);
    if (close === -1) { out += text.slice(i); break; }
    out += text.slice(i, open);
    i = close + 1;
  }
  return out;
}

/**
 * `aws_subnet.private[0].id`, `aws_subnet.private.id`, `aws_subnet.private`
 * and `data.aws_vpc.main.id` → the resource address without index/attribute.
 */
function referenceBase(reference) {
  const parts = stripIndexes(reference).split('.');
  const keep = parts[0] === 'data' ? 3 : 2;
  if (parts.length < keep || parts.some(p => !p)) return null;
  return parts.slice(0, keep).join('.');
}

/** Calls `onReference` for every reference in an expression, nested blocks included. */
function visitReferences(value, onReference, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 32) return;
  if (Array.isArray(value)) {
    value.forEach(v => visitReferences(v, onReference, depth + 1));
    return;
  }
  if (Array.isArray(value.references)) {
    value.references.forEach(r => { if (typeof r === 'string') onReference(r); });
  }
  Object.values(value).forEach(v => visitReferences(v, onReference, depth + 1));
}

/** The value of an own key: names come from the plan, so `constructor` must not hit the prototype. */
function ownValue(object, key) {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

/**
 * Follows an expression to the resources it refers to. `var.x` leads to what the
 * calling module passes in and `module.m.x` to that module's output, so a
 * reference is found across any number of modules. References are relative to
 * the module they are written in; the returned addresses are absolute.
 *
 * Terraform leaves locals and `each` out of the plan. A trail that reaches one
 * stops there, and `opaqueModules` records the module it stopped in.
 */
function resolveReferences(expression, scope) {
  const targets = new Set();
  const opaqueModules = new Set();
  const seen = new Set();
  const pending = [{ expression, scope }];

  // A work list, not recursion: a plan can chain more modules than the stack holds.
  while (pending.length > 0) {
    const current = pending.pop();
    const { prefix, call, parent, children } = current.scope;

    visitReferences(current.expression, (reference) => {
      const [head, name, output] = stripIndexes(reference).split('.');
      const key = `${prefix}|${head}.${name}.${head === 'module' ? output : ''}`;

      if (head === 'var') {
        if (!parent || seen.has(key)) return;
        seen.add(key);
        pending.push({ expression: ownValue(call.expressions, name), scope: parent });
      } else if (head === 'module') {
        // Terraform lists `module.m` next to `module.m.x`; only the latter says which output.
        const child = children.get(name);
        if (!child || !output || seen.has(key)) return;
        seen.add(key);
        pending.push({ expression: ownValue(child.module.outputs, output)?.expression, scope: child });
      } else if (head === 'local' || head === 'each') {
        opaqueModules.add(prefix);
      } else {
        const base = referenceBase(reference);
        if (base) targets.add(prefix ? `${prefix}.${base}` : base);
      }
    });
  }

  return { targets, opaqueModules };
}

/**
 * Maps every configured resource address to the resources its expressions refer
 * to (`targets`), and keeps what is needed to do the same for one attribute.
 */
function collectConfigurationReferences(configuration) {
  const refs = new Map();
  if (!configuration || typeof configuration !== 'object') return refs;

  const visitModule = (module, prefix, call, parent) => {
    if (!module || typeof module !== 'object') return null;
    const scope = { prefix, module, call, parent, children: new Map() };
    Object.entries(module.module_calls || {}).forEach(([name, childCall]) => {
      const childPrefix = prefix ? `${prefix}.module.${name}` : `module.${name}`;
      const child = visitModule(childCall?.module, childPrefix, childCall, scope);
      if (child) scope.children.set(name, child);
    });
    (module.resources || []).forEach(resource => {
      if (!resource || typeof resource !== 'object' || typeof resource.address !== 'string') return;
      const address = prefix ? `${prefix}.${resource.address}` : resource.address;
      refs.set(address, { expressions: resource.expressions, scope, targets: null });
    });
    return scope;
  };

  visitModule(configuration.root_module, '', null, null);
  // Only now are all modules known, so outputs of later siblings resolve too.
  refs.forEach(entry => {
    const { targets } = resolveReferences(entry.expressions, entry.scope);
    if (targets.size > 0) entry.targets = targets;
  });
  return refs;
}

/** Groups nodes by provider once, with a lookup table each, so matching is linear, not n × candidates. */
function groupByProvider(nodes) {
  const groups = new Map();
  nodes.forEach(n => {
    if (!groups.has(n.providerId)) groups.set(n.providerId, { nodes: [] });
    groups.get(n.providerId).nodes.push(n);
  });
  groups.forEach(group => { group.index = buildReferenceIndex(group.nodes); });
  return groups;
}

/**
 * Finds the container a node belongs to: first by the attribute value Terraform
 * resolved (address, self-link, cloud id), then by the configuration reference
 * when the value is only known after apply.
 */
function findParent(node, ref, container) {
  if (!container) return null;
  const [match] = findReferenced(container.index, ref);
  if (match) return match;
  if (node.configReferences) {
    return container.nodes.find(c => node.configReferences.has(stripIndexes(c.address))) || null;
  }
  return null;
}

/** A hidden value says nothing about a resource, and two of them are not the same id. */
function stringifyRef(value) {
  if (value === undefined || value === null || isHiddenValue(value)) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return null;
}

/** Ids that say what they point at: ARNs, paths, self-links and `vpc-0bbb2222`, unlike an id that is just a name. */
const UNIQUE_ID = /[:/]|-[0-9a-f]{8,}$/;

/**
 * Lookup tables from the values that identify a resource to the resources that
 * have them. `ids` holds values that are unmistakable wherever they appear;
 * `names` holds the rest, which another resource or setting can share.
 */
function buildReferenceIndex(nodes) {
  const index = { ids: new Map(), names: new Map() };
  const add = (map, value, node) => {
    const key = value.toLowerCase();
    if (!key) return; // the last segment of an id that ends in `/`
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(node);
  };

  nodes.forEach(node => {
    add(index.ids, node.address, node);
    [node.after, node.before].forEach(values => {
      [values?.id, values?.arn, values?.self_link].map(stringifyRef).filter(Boolean)
        .forEach(id => {
          add(UNIQUE_ID.test(id) ? index.ids : index.names, id, node);
          // Self-links and ARM ids are path-like and end in the resource's name.
          if (id.includes('/') && !id.startsWith('arn:')) add(index.names, id.split('/').pop(), node);
        });
      const name = stringifyRef(values?.name);
      if (name) add(index.names, name, node);
    });
  });
  return index;
}

/**
 * The resources a value refers to. Only whole values count: `vnet-app` is not a
 * reference to `vnet-app-dr`. `acceptsName` decides whether a resource that
 * only shares its name with the value is meant.
 */
function findReferenced(index, ref, acceptsName = () => true) {
  if (!ref || isHiddenValue(ref)) return [];
  const value = String(ref).toLowerCase();
  const byId = index.ids.get(value);
  if (byId) return [...byId];
  if (value.includes('arn:')) return findByArn(index, value);

  const named = index.names.get(value) || index.names.get(value.split('/').pop());
  return named ? [...named].filter(acceptsName) : [];
}

/** Most parts an ARN can have after the resource's own ARN, as in `arn:aws:s3:::logs/2026/*`. */
const MAX_ARN_SUFFIX_PARTS = 16;

/**
 * ARNs also appear inside longer values, such as a policy document or an
 * invocation URI, and can go on after the resource (`<bucket arn>/*`).
 */
function findByArn(index, value) {
  const found = new Set();
  value.split(/(?=arn:)/).forEach(part => {
    let arn = part.slice(0, 2048).split(/[\s"'\\,]/, 1)[0];
    for (let i = 0; i <= MAX_ARN_SUFFIX_PARTS && arn; i++) {
      const nodes = index.ids.get(arn);
      if (nodes) {
        nodes.forEach(n => found.add(n));
        return;
      }
      arn = arn.slice(0, Math.max(arn.lastIndexOf('/'), arn.lastIndexOf(':'), 0));
    }
  });
  return [...found];
}

/** Words of an argument name that say how it refers to a resource, not to which kind. */
const REFERENCE_WORDS = new Set(['id', 'identifier', 'name', 'arn', 'self', 'link']);

/**
 * Whether an argument refers to resources of a type: `security_groups` and
 * `vpc_security_group_ids` do for `aws_security_group`, `tenancy` does not.
 */
function argumentNamesType(argument, type) {
  const words = text => text.toLowerCase().split(/[^a-z]+/).filter(Boolean)
    .map(word => word.replace(/ies$/, 'y').replace(/s$/, ''));
  const wanted = words(argument).filter(word => !REFERENCE_WORDS.has(word));
  if (wanted.length === 0) return false;

  const argumentText = ` ${wanted.join(' ')}`;
  const typeText = ` ${words(type).slice(1).join(' ')}`; // without the provider prefix
  return argumentText.endsWith(typeText) || typeText.endsWith(argumentText);
}

function resolveSubnetParents(subnetNodes, networkNodes, configReferences) {
  const networksByProvider = groupByProvider(networkNodes);

  subnetNodes.forEach(subnet => {
    const networks = networksByProvider.get(subnet.providerId);
    const parent = networks && findSubnetNetwork(subnet, networks, configReferences);
    if (parent) subnet.parentNetworkId = parent.id;
  });
}

/**
 * The network a subnet belongs to, or null when it names one that is not in the
 * plan. Only a subnet that names no network at all falls back to the first one.
 */
function findSubnetNetwork(subnet, { nodes: networks, index }, configReferences) {
  const { networkRefKeys } = subnet.provider.hierarchy;
  const ref = readFirstAttr([subnet.after, subnet.before], networkRefKeys);
  const [byValue] = findReferenced(index, ref);
  if (byValue) return byValue;

  let namesNetwork = Boolean(ref);
  const opaqueModules = new Set();
  // A subnet can name its network through another resource, for example
  // `aws_vpc_ipv4_cidr_block_association.extra.vpc_id`, so follow those too.
  const addresses = new Set([stripIndexes(subnet.address)]);
  for (const address of addresses) {
    const entry = configReferences.get(address);
    if (!entry) continue;
    const expressions = networkRefKeys.map(key => ownValue(entry.expressions, key));
    visitReferences(expressions, () => { namesNetwork = true; });
    const { targets, opaqueModules: opaque } = resolveReferences(expressions, entry.scope);

    const match = pickInstance(networks.filter(n => targets.has(stripIndexes(n.address))), subnet);
    if (match) return match;
    targets.forEach(target => addresses.add(target));
    opaque.forEach(module => opaqueModules.add(module));
  }

  if (ref || (namesNetwork && opaqueModules.size === 0)) return null;

  // Another argument can still tell, such as a range cut from the network's own.
  const hinted = pickInstance(
    networks.filter(n => subnet.configReferences?.has(stripIndexes(n.address))), subnet);
  if (hinted) return hinted;
  if (!namesNetwork) return networks[0] || null;

  // The name went through a local, which the plan does not show. That module's
  // own network is the only sensible reading, provided there is just one.
  const local = networks.filter(n => opaqueModules.has(stripIndexes(n.module)));
  const isSingle = new Set(local.map(n => stripIndexes(n.address))).size === 1;
  return isSingle ? pickInstance(local, subnet) : null;
}

/** Of several instances of one network, prefers the one in the subnet's own module instance. */
function pickInstance(networks, subnet) {
  return networks.find(n => n.module === subnet.module) || networks[0] || null;
}

function resolveResourceParents(otherNodes, subnetNodes, networkNodes) {
  const subnetsByProvider = groupByProvider(subnetNodes);
  const networksByProvider = groupByProvider(networkNodes);

  otherNodes.forEach(node => {
    const { hierarchy } = node.provider;
    const values = [node.after, node.before];
    const sameProviderSubnets = subnetsByProvider.get(node.providerId);
    const sameProviderNetworks = networksByProvider.get(node.providerId);

    const subnet = findParent(node, readFirstAttr(values, hierarchy.subnetRefKeys), sameProviderSubnets);
    if (subnet) {
      node.parentSubnetId = subnet.id;
      node.parentNetworkId = subnet.parentNetworkId;
    }

    if (!node.parentNetworkId) {
      const network = findParent(node, readFirstAttr(values, hierarchy.networkRefKeys), sameProviderNetworks);
      if (network) node.parentNetworkId = network.id;
    }
  });
}

/**
 * Upper bound on inferred edges. Provider heuristics connect resources by
 * type (every instance to every bucket it might use), which is quadratic in
 * the worst case: a 5,000-resource plan produced ~400k edges, a 400 MB SVG
 * and an out-of-memory crash at 20k. Past this bound edges are counted, not
 * drawn, and the CLI/viewer say so.
 */
export const MAX_EDGES = 5000;

/**
 * Builds architecture edges by:
 * 1. Extracting real reference links from Terraform configuration expressions
 *    and attribute values (e.g. security groups, KMS keys, target groups, IAM roles).
 * 2. Delegating high-level architectural flows to each provider present in the plan.
 */
function inferEdges(nodes) {
  const edges = [];
  const edgeSet = new Set();
  let truncated = 0;

  const addEdge = (sourceId, targetId, label = '', type = 'solid') => {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const key = `${sourceId}->${targetId}`;
    if (edgeSet.has(key)) return;
    edgeSet.add(key);
    if (edges.length >= MAX_EDGES) {
      truncated += 1;
      return;
    }
    edges.push({ id: `edge-${edges.length + 1}`, source: sourceId, target: targetId, label, type, relation: type });
  };

  inferReferenceEdges(nodes, addEdge);

  const byProvider = new Map();
  nodes.forEach(n => {
    if (!byProvider.has(n.providerId)) byProvider.set(n.providerId, []);
    byProvider.get(n.providerId).push(n);
  });

  byProvider.forEach((providerNodes, providerId) => {
    getProvider(providerId).inferEdges(providerNodes, addEdge);
  });

  return { edges, truncated };
}

/**
 * Extracts architectural edges from explicit Terraform expressions and attributes.
 */
function inferReferenceEdges(nodes, addEdge) {
  const byAddressBase = new Map();
  nodes.forEach(n => {
    byAddressBase.set(stripIndexes(n.address), n);
  });

  const byProvider = groupByProvider(nodes);

  nodes.forEach(source => {
    // 1. Configuration expression references
    if (source.configReferences && source.configReferences.size > 0) {
      source.configReferences.forEach(targetAddressBase => {
        const target = byAddressBase.get(targetAddressBase);
        if (!target || target.id === source.id) return;
        if (target.providerId !== source.providerId) return;

        // Skip parent container containment (already rendered as visual boxes)
        if (target.id === source.parentSubnetId || target.id === source.parentNetworkId) return;
        if (source.id === target.parentSubnetId || source.id === target.parentNetworkId) return;

        const { label, type, reverse } = classifyRelation(source, target);
        if (reverse) {
          addEdge(target.id, source.id, label, type);
        } else {
          addEdge(source.id, target.id, label, type);
        }
      });
    }

    // 2. Resolved attribute references in values (after / before)
    findAttributeMatches(source, byProvider.get(source.providerId).index, (target, attrKey) => {
      if (!target || target.id === source.id) return;
      if (target.id === source.parentSubnetId || target.id === source.parentNetworkId) return;
      if (source.id === target.parentSubnetId || source.id === target.parentNetworkId) return;

      const { label, type, reverse } = classifyRelation(source, target, attrKey);
      if (reverse) {
        addEdge(target.id, source.id, label, type);
      } else {
        addEdge(source.id, target.id, label, type);
      }
    });
  });
}

function findAttributeMatches(source, index, onMatch) {
  const values = [source.after, source.before];
  const seenTargets = new Set();

  const scan = (val, keyPath = '', depth = 0) => {
    if (!val || depth > 16) return;
    if (typeof val === 'string' || typeof val === 'number') {
      const candidates = findReferenced(index, val, c => argumentNamesType(keyPath, c.type));
      for (const candidate of candidates) {
        if (candidate.id === source.id || seenTargets.has(candidate.id)) continue;
        seenTargets.add(candidate.id);
        onMatch(candidate, keyPath);
      }
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => scan(item, `${keyPath}.${idx}`, depth + 1));
      return;
    }
    if (typeof val === 'object') {
      Object.entries(val).forEach(([k, v]) => {
        // Skip tags or huge metadata blobs
        if (k === 'tags' || k === 'labels' || k === 'tags_all') return;
        scan(v, k, depth + 1);
      });
    }
  };

  values.forEach(v => scan(v));
}

function classifyRelation(source, target, attrKey = '') {
  const sType = source.type.toLowerCase();
  const tType = target.type.toLowerCase();
  const key = String(attrKey).toLowerCase();

  // KMS / Encryption
  if (tType.includes('kms') || key.includes('kms') || key.includes('encryption')) {
    return { label: 'KMS', type: 'security', reverse: false };
  }
  if (sType.includes('kms')) {
    return { label: 'KMS', type: 'security', reverse: true };
  }

  // Security Groups / Firewalls / NSG
  if (tType.includes('security_group') || tType.includes('firewall') || tType.includes('_nsg') || key.includes('security_group') || key.includes('nsg')) {
    return { label: 'Secured By', type: 'security', reverse: false };
  }

  // IAM Role / Identity / Secrets
  if (tType.includes('iam_role') || tType.includes('service_account') || key.includes('role_arn') || key.includes('role')) {
    return { label: 'IAM Role', type: 'security', reverse: false };
  }
  if (tType.includes('secret') || key.includes('secret') || tType.includes('key_vault')) {
    return { label: 'Secrets', type: 'security', reverse: false };
  }

  // Load balancing & listeners
  if ((sType.includes('listener') || sType.includes('lb_rule')) && (tType.includes('target_group') || tType.includes('backend'))) {
    return { label: 'Forward', type: 'traffic', reverse: false };
  }
  if (sType.includes('lb') && (tType.includes('target_group') || tType.includes('backend'))) {
    return { label: 'Routes To', type: 'traffic', reverse: false };
  }
  if ((tType.includes('lb') || tType.includes('load_balancer')) && (sType.includes('listener') || sType.includes('target_group'))) {
    return { label: 'Forward', type: 'traffic', reverse: true };
  }
  if (tType.includes('target_group') && (sType.includes('instance') || sType.includes('ecs') || sType.includes('app'))) {
    return { label: 'Target', type: 'traffic', reverse: true };
  }

  // Container registries
  if (tType.includes('ecr') || tType.includes('artifact_registry') || tType.includes('container_registry')) {
    return { label: 'Image Pull', type: 'dependency', reverse: false };
  }

  // Peering & gateways
  if (tType.includes('peering') || sType.includes('peering')) {
    return { label: 'VPC Peering', type: 'peering', reverse: false };
  }
  if (tType.includes('transit_gateway') || sType.includes('transit_gateway')) {
    return { label: 'TGW', type: 'peering', reverse: false };
  }
  if (sType.includes('route') && (tType.includes('gateway') || tType.includes('nat'))) {
    return { label: 'Route', type: 'dependency', reverse: false };
  }

  // DNS & Edge
  if (sType.includes('route53') || sType.includes('dns')) {
    return { label: 'DNS', type: 'traffic', reverse: false };
  }
  if (tType.includes('route53') || tType.includes('dns')) {
    return { label: 'DNS', type: 'traffic', reverse: true };
  }

  // Databases & Storage
  if (tType.includes('db') || tType.includes('rds') || tType.includes('sql') || tType.includes('cosmos') || tType.includes('spanner')) {
    return { label: 'Data', type: 'solid', reverse: false };
  }
  if (tType.includes('s3') || tType.includes('storage') || tType.includes('bucket')) {
    return { label: 'Storage', type: 'solid', reverse: false };
  }
  if (tType.includes('queue') || tType.includes('topic') || tType.includes('sqs') || tType.includes('sns') || tType.includes('pubsub')) {
    return { label: 'Messaging', type: 'solid', reverse: false };
  }

  return { label: 'References', type: 'solid', reverse: false };
}

