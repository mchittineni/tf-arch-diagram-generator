/**
 * Pure SVG string builders shared by the interactive canvas and the headless
 * CLI renderer. Nothing here touches the DOM, so the same markup can be
 * produced in a browser or in Node.
 */

export const ACTION_COLORS = {
  create: '#10b981',
  update: '#f59e0b',
  delete: '#ef4444',
  noop: '#64748b'
};

const ACTION_SYMBOLS = { create: '+', update: '~', delete: '-', noop: '•' };

/** Rendered size of a service icon inside a node card, in user units. */
export const ICON_SIZE = 34;

const FONT_SANS = "'Plus Jakarta Sans', 'Segoe UI', system-ui, sans-serif";
const FONT_MONO = "'JetBrains Mono', ui-monospace, monospace";

/** Escapes text for safe inclusion in SVG/XML content and attributes. */
export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Embeds a provider icon into the diagram's SVG at an explicit size.
 *
 * The icon sets are standalone `<svg viewBox="0 0 64 64">` documents with no
 * width/height. Nested inside another SVG that means "100% of the current
 * viewport" — i.e. the entire canvas — so each icon must be given its own
 * viewport size here or it scales up to fill the diagram.
 */
export function embedIcon(svg, size = ICON_SIZE) {
  return String(svg).replace(/<svg\b([^>]*)>/, (_match, attrs) => {
    const cleaned = attrs.replace(/\s(?:width|height)="[^"]*"/g, '');
    return `<svg${cleaned} width="${size}" height="${size}">`;
  });
}

export function truncate(str, maxLen) {
  if (!str) return '';
  const s = String(str);
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function truncateMiddle(str, maxLen) {
  if (!str) return '';
  const s = String(str);
  if (s.length <= maxLen) return s;
  const stringBracket = s.endsWith('"]') ? s.lastIndexOf('["') : -1;
  const bracket = stringBracket > 0 ? stringBracket : s.lastIndexOf('[');
  if (bracket > 0) {
    const suffix = s.slice(bracket);
    if (suffix.length <= maxLen - 2) {
      return `${s.slice(0, maxLen - 1 - suffix.length)}…${suffix}`;
    }
    // A long for_each key needs room for both its beginning and ending.
    if (stringBracket === bracket) {
      const shortName = bracket === 1 ? s[0] : `${s[0]}…`;
      const budget = maxLen - shortName.length - 4; // bracket and quote characters
      if (budget >= 3) {
        const key = suffix.slice(2, -2);
        const tail = Math.ceil((budget - 1) / 2);
        const head = budget - 1 - tail;
        return `${shortName}["${key.slice(0, head)}…${key.slice(-tail)}"]`;
      }
    }
  }
  const tail = Math.ceil((maxLen - 1) / 2);
  const head = maxLen - 1 - tail;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

/**
 * Interaction styles shared by the live canvas and the exported SVG, so a
 * rendered file opened in a browser hovers and animates like the viewer.
 * Selectors are scoped to diagram classes; safe to inline in an HTML page.
 */
export const DIAGRAM_STYLE = `
  <style>
    .diagram-node { cursor: pointer; transition: opacity 0.25s ease; }
    .diagram-node .node-card { transition: stroke 0.2s ease, stroke-width 0.2s ease; }
    .diagram-node:hover .node-card { stroke: #38bdf8; stroke-width: 2.5px; }
    .diagram-edge { cursor: pointer; transition: opacity 0.25s ease; }
    .diagram-edge .edge-path { transition: stroke 0.2s ease, stroke-width 0.2s ease; }
    .diagram-edge .edge-flow {
      stroke-dasharray: 4 14;
      animation: tfarch-flow 1.6s linear infinite;
      pointer-events: none;
    }
    .diagram-edge:hover .edge-path,
    .diagram-edge.active .edge-path { stroke: #38bdf8; stroke-width: 2.4px; }
    .diagram-edge:hover .edge-flow,
    .diagram-edge.active .edge-flow { stroke: #7dd3fc; stroke-opacity: 0.9; animation-duration: 0.8s; }
    .diagram-edge.edge-inbound .edge-path { stroke: #38bdf8; stroke-width: 2.4px; marker-end: url(#arrowhead-inbound); }
    .diagram-edge.edge-inbound .edge-flow { stroke: #7dd3fc; stroke-opacity: 0.95; }
    .diagram-edge.edge-outbound .edge-path { stroke: #c084fc; stroke-width: 2.4px; marker-end: url(#arrowhead-outbound); }
    .diagram-edge.edge-outbound .edge-flow { stroke: #d8b4fe; stroke-opacity: 0.95; }
    .diagram-edge.edge-security .edge-path { stroke: #f59e0b; }
    .diagram-edge.edge-security .edge-flow { stroke: #fbbf24; }
    .diagram-edge.selected .edge-path { stroke: #38bdf8; stroke-width: 2.8px; }
    .diagram-node.dim, .diagram-edge.dim { opacity: 0.12; }
    @keyframes tfarch-flow { to { stroke-dashoffset: -18; } }
    @media (prefers-reduced-motion: reduce) {
      .diagram-edge .edge-flow { animation: none; }
    }
  </style>
`;

export const SVG_DEFS = `
  ${DIAGRAM_STYLE}
  <defs>
    <filter id="node-shadow" x="-10%" y="-10%" width="130%" height="130%">
      <feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#000" flood-opacity="0.45"/>
    </filter>
    <filter id="node-glow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="0" stdDeviation="8" flood-color="#38bdf8" flood-opacity="0.6"/>
    </filter>
    <marker id="arrowhead" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">
      <polygon points="0 0.5, 8 3.5, 0 6.5" fill="#94a3b8" />
    </marker>
    <marker id="arrowhead-active" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">
      <polygon points="0 0.5, 8 3.5, 0 6.5" fill="#38bdf8" />
    </marker>
    <marker id="arrowhead-inbound" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">
      <polygon points="0 0.5, 8 3.5, 0 6.5" fill="#38bdf8" />
    </marker>
    <marker id="arrowhead-outbound" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">
      <polygon points="0 0.5, 8 3.5, 0 6.5" fill="#c084fc" />
    </marker>
    <marker id="arrowhead-security" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">
      <polygon points="0 0.5, 8 3.5, 0 6.5" fill="#f59e0b" />
    </marker>
  </defs>
`;

/**
 * Renders the boxes around resources. Networks and subnets are resources too, so
 * like `renderNodes` this takes the canvas state, plus the `nodes` to filter by.
 */
export function renderContainers(containers = [], { nodes = [], ...state } = {}) {
  const nodesById = new Map(nodes.map(node => [node.id, node]));

  return containers.map(c => {
    if (c.type === 'cloud') return renderCloudBand(c);
    if (c.type === 'zone') return renderZone(c);

    const node = nodesById.get(c.id);
    const look = {
      isSelected: state.selectedNodeId === c.id,
      isDimmed: Boolean(node) && !matchesFilters(node, state)
    };
    if (c.type === 'network') return renderNetwork(c, look);
    if (c.type === 'subnet') return renderSubnet(c, look);
    return '';
  }).join('');
}

/** Whether a resource passes the filters and the search of the interactive canvas. */
function matchesFilters(node, { filterCategory = 'all', filterAction = 'all', filterProvider = 'all', searchTerm = '' }) {
  const needle = searchTerm.trim().toLowerCase();
  return (filterCategory === 'all' || node.icon.categoryKey === filterCategory) &&
    (filterAction === 'all' || node.action === filterAction) &&
    (filterProvider === 'all' || node.providerId === filterProvider) &&
    (!needle || [node.name, node.type, node.address].some(text => text.toLowerCase().includes(needle)));
}

/** The round `+`, `~`, `-` or `•` mark that tells what the plan does to a resource. */
function actionBadge(action, cx, cy) {
  return `<circle cx="${cx}" cy="${cy}" r="7" fill="${ACTION_COLORS[action] || ACTION_COLORS.noop}" />
        <text x="${cx}" y="${cy + 3.5}" text-anchor="middle" fill="#fff" font-size="10" font-weight="bold">${ACTION_SYMBOLS[action] || '•'}</text>`;
}

function renderCloudBand(c) {
  const accent = c.accentColor || '#64748b';
  return `
    <g class="container-cloud" data-id="${escapeXml(c.id)}">
      <rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="14"
        fill="${hexToRgba(accent, 0.03)}" stroke="${hexToRgba(accent, 0.45)}" stroke-width="1.5" />
      <rect x="${c.x}" y="${c.y}" width="${c.width}" height="30" rx="14" fill="${hexToRgba(accent, 0.16)}" />
      <text x="${c.x + 18}" y="${c.y + 20}" fill="${accent}" font-size="13" font-weight="800" font-family="${FONT_SANS}">
        ${escapeXml(c.title)}<tspan fill="#94a3b8" font-weight="400" font-size="11"> · ${escapeXml(c.subtitle || '')}</tspan>
      </text>
    </g>
  `;
}

function renderNetwork(c, { isSelected, isDimmed }) {
  const accent = c.accentColor || '#8c4fff';
  const actionColor = ACTION_COLORS[c.action] || accent;
  return `
    <g class="container-network${isSelected ? ' selected' : ''}" data-id="${escapeXml(c.id)}"${isDimmed ? ' opacity="0.2"' : ''}>
      <rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="12"
        fill="${hexToRgba(accent, 0.04)}" stroke="${isSelected ? '#38bdf8' : actionColor}" stroke-width="${isSelected ? 3 : 2}" stroke-dasharray="6 3" />
      <rect x="${c.x}" y="${c.y}" width="${c.width}" height="32" rx="12" fill="${hexToRgba(accent, 0.15)}" />
      <text x="${c.x + 16}" y="${c.y + 20}" fill="#e2e8f0" font-size="12" font-weight="700" font-family="${FONT_SANS}">
        ${escapeXml(c.title)}${c.subtitle ? `<tspan fill="#94a3b8" font-weight="400"> (${escapeXml(c.subtitle)})</tspan>` : ''}
      </text>
      ${actionBadge(c.action, c.x + c.width - 18, c.y + 16)}
    </g>
  `;
}

function renderZone(c) {
  return `
    <g class="container-zone" data-id="${escapeXml(c.id)}">
      <rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="8"
        fill="rgba(255,255,255,0.015)" stroke="rgba(255,255,255,0.1)" stroke-width="1.5" stroke-dasharray="4 2" />
      <text x="${c.x + 12}" y="${c.y + 18}" fill="#94a3b8" font-size="10" font-weight="600" font-family="${FONT_SANS}">
        ${escapeXml(c.title)}
      </text>
    </g>
  `;
}

function renderSubnet(c, { isSelected, isDimmed }) {
  const isPublic = c.tier === 'public';
  const isChanged = c.action !== 'noop' && Boolean(ACTION_COLORS[c.action]);
  let stroke = isPublic ? 'rgba(56, 189, 248, 0.4)' : 'rgba(148, 163, 184, 0.3)';
  if (isChanged) stroke = hexToRgba(ACTION_COLORS[c.action], 0.7);
  if (isSelected) stroke = '#38bdf8';
  const fill = isPublic ? 'rgba(56, 189, 248, 0.04)' : 'rgba(255, 255, 255, 0.02)';
  return `
    <g class="container-subnet${isSelected ? ' selected' : ''}" data-id="${escapeXml(c.id)}"${isDimmed ? ' opacity="0.2"' : ''}>
      <rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="6"
        fill="${fill}" stroke="${stroke}" stroke-width="${isSelected ? 2.5 : 1.5}" />
      <text x="${c.x + 10}" y="${c.y + 16}" fill="${isPublic ? '#38bdf8' : '#94a3b8'}" font-size="10" font-weight="600" font-family="${FONT_SANS}">
        ${c.tier ? `${c.tier} · ` : ''}${escapeXml(truncate(c.title, 30))}
      </text>
      ${c.subtitle ? `<text x="${c.x + 10}" y="${c.y + 30}" fill="#64748b" font-size="9" font-family="${FONT_MONO}">${escapeXml(c.subtitle)}</text>` : ''}
      ${actionBadge(c.action, c.x + c.width - 14, c.y + 28)}
    </g>
  `;
}

export function renderEdges(edges = [], state = {}) {
  const { showLabels = true, selectedEdgeId = null } = state;

  return edges.map(edge => {
    const { srcPos, tgtPos, label, type = 'solid', id } = edge;
    const dx = tgtPos.x - srcPos.x;
    const dy = tgtPos.y - srcPos.y;

    // Natural cubic Bezier curvature aligning with port exits/entries
    let c1x, c1y, c2x, c2y;
    if (Math.abs(dy) >= Math.abs(dx)) {
      c1x = srcPos.x;
      c1y = srcPos.y + dy * 0.45;
      c2x = tgtPos.x;
      c2y = tgtPos.y - dy * 0.45;
    } else {
      c1x = srcPos.x + dx * 0.45;
      c1y = srcPos.y;
      c2x = tgtPos.x - dx * 0.45;
      c2y = tgtPos.y;
    }

    const path = `M ${srcPos.x} ${srcPos.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${tgtPos.x} ${tgtPos.y}`;
    const midX = (srcPos.x + tgtPos.x) / 2;
    const midY = (srcPos.y + tgtPos.y) / 2;
    const labelWidth = Math.max(46, String(label || '').length * 5.6 + 12);

    const isTraffic = type === 'traffic';
    const isSecurity = type === 'security';
    const isDependency = type === 'dependency';
    const isPeering = type === 'peering';

    let strokeColor = 'rgba(148, 163, 184, 0.35)';
    let flowColor = '#94a3b8';
    let strokeDash = '';
    let marker = 'url(#arrowhead)';

    if (isTraffic) {
      strokeColor = 'rgba(56, 189, 248, 0.5)';
      flowColor = '#7dd3fc';
      marker = 'url(#arrowhead-active)';
    } else if (isSecurity) {
      strokeColor = 'rgba(245, 158, 11, 0.45)';
      flowColor = '#fbbf24';
      strokeDash = 'stroke-dasharray="5 3"';
      marker = 'url(#arrowhead-security)';
    } else if (isDependency) {
      strokeColor = 'rgba(129, 140, 248, 0.4)';
      flowColor = '#a5b4fc';
      strokeDash = 'stroke-dasharray="6 4"';
    } else if (isPeering) {
      strokeColor = 'rgba(192, 132, 252, 0.5)';
      flowColor = '#d8b4fe';
    }

    const isSelected = selectedEdgeId === id;

    return `
      <g class="diagram-edge ${type ? `edge-${type}` : ''} ${isSelected ? 'selected active' : ''}"
         data-id="${escapeXml(id || '')}"
         data-source="${escapeXml(edge.source)}"
         data-target="${escapeXml(edge.target)}"
         data-label="${escapeXml(label || '')}"
         data-type="${escapeXml(type)}">
        <title>${escapeXml(edge.source)} ➔ ${escapeXml(edge.target)}${label ? ` (${escapeXml(label)})` : ''}</title>
        <path class="edge-hit" d="${path}" fill="none" stroke="transparent" stroke-width="16"/>
        <path class="edge-path" d="${path}" fill="none" stroke="${strokeColor}" stroke-width="${isPeering ? '2.2' : '1.8'}" ${strokeDash} marker-end="${marker}"/>
        <path class="edge-flow" d="${path}" fill="none" stroke="${flowColor}" stroke-opacity="0.5" stroke-width="2.2" stroke-linecap="round"/>
        ${(showLabels && label) ? `
          <g class="edge-label-group edge-label-badge">
            <rect x="${midX - labelWidth / 2}" y="${midY - 9}" width="${labelWidth}" height="18" rx="4"
                  fill="rgba(15, 23, 42, 0.92)" stroke="${isSecurity ? 'rgba(245, 158, 11, 0.3)' : 'rgba(255, 255, 255, 0.12)'}"/>
            <text x="${midX}" y="${midY + 3}" text-anchor="middle" fill="${isSecurity ? '#fde68a' : '#cbd5e1'}" font-size="9" font-weight="600" font-family="${FONT_MONO}">${escapeXml(label)}</text>
          </g>
        ` : ''}
      </g>
    `;
  }).join('');
}

/**
 * Renders resource nodes. `state` optionally carries interactive-canvas state
 * (selection + filters); the CLI renderer passes nothing.
 */
export function renderNodes(nodes = [], state = {}) {
  const { selectedNodeId = null } = state;

  return nodes.map(node => {
    if (node.renderedAsContainer) return '';
    if (node.x === undefined || node.y === undefined) return '';

    const isDimmed = !matchesFilters(node, state);
    const isSelected = selectedNodeId === node.id;
    const actionColor = ACTION_COLORS[node.action] || ACTION_COLORS.noop;

    // Official GCP/Azure glyphs are designed for light surfaces, so they get a
    // light tile behind them; AWS icons carry their own gradient square.
    const tileSize = ICON_SIZE + 8;
    const tile = node.icon.backdrop
      ? `<rect x="10" y="${(node.height - tileSize) / 2}" width="${tileSize}" height="${tileSize}" rx="7" fill="${escapeXml(node.icon.backdrop)}"/>`
      : '';
    const iconSize = node.icon.backdrop ? ICON_SIZE - 6 : ICON_SIZE;
    const iconX = node.icon.backdrop ? 10 + (tileSize - iconSize) / 2 : 12;

    return `
      <g class="diagram-node${isSelected ? ' selected' : ''}"
         data-id="${escapeXml(node.id)}"
         transform="translate(${node.x}, ${node.y})"
         opacity="${isDimmed ? '0.2' : '1'}"
         style="cursor: pointer;">
        <title>${escapeXml(node.displayName || node.name)} — ${escapeXml(node.type)} (${escapeXml(node.action)})</title>
        <rect class="node-card" width="${node.width}" height="${node.height}" rx="10"
              fill="#111827"
              stroke="${isSelected ? '#38bdf8' : hexToRgba(actionColor, 0.5)}"
              stroke-width="${isSelected ? 2.5 : 1.5}"
              filter="${isSelected ? 'url(#node-glow)' : 'url(#node-shadow)'}"/>
        ${actionBadge(node.action, node.width - 14, 14)}
        ${tile}
        <g transform="translate(${iconX}, ${(node.height - iconSize) / 2})">${embedIcon(node.icon.svg, iconSize)}</g>
        <g transform="translate(56, 26)">
          <text fill="#f8fafc" font-size="12" font-weight="700" font-family="${FONT_SANS}">${escapeXml(node.index != null ? truncateMiddle(node.displayName || node.name, 14) : truncate(node.displayName || node.name, 14))}</text>
          <text y="16" fill="#94a3b8" font-size="9.5" font-family="${FONT_MONO}">${escapeXml(truncate(stripProviderPrefix(node.type), 16))}</text>
          <text y="30" fill="${node.icon.categoryColor}" font-size="8.5" font-weight="600" font-family="${FONT_SANS}">${escapeXml(truncate(node.icon.name, 18))}</text>
        </g>
      </g>
    `;
  }).join('');
}

function stripProviderPrefix(type) {
  return String(type).replace(/^(aws_|google_|azurerm_|azuread_)/, '');
}

/**
 * Builds a complete, standalone SVG document for a computed layout — used by
 * `tf-arch render` and by the in-app export.
 */
const LEGEND_ACTIONS = [
  ['create', 'Create (+)'],
  ['update', 'Modify (~)'],
  ['delete', 'Destroy (-)'],
  ['noop', 'Unchanged']
];

const LEGEND_LINK_TYPES = [
  ['traffic', '#38bdf8', 'Traffic Flow', ''],
  ['security', '#f59e0b', 'Security/Access', 'stroke-dasharray="5 3"'],
  ['dependency', '#818cf8', 'Dependency', 'stroke-dasharray="6 4"'],
  ['peering', '#c084fc', 'Peering', ''],
  ['reference', '#94a3b8', 'Reference', '']
];

function classifyEdgeLegendType(edge) {
  const type = edge?.type;
  if (type === 'traffic' || type === 'security' || type === 'dependency' || type === 'peering') {
    return type;
  }
  return 'reference';
}

function buildLegendLayout(nodes = [], containers = [], edges = [], padding = 40, svgWidth = 400) {
  const presentActions = new Set();
  for (const node of nodes) {
    if (node?.action && ACTION_COLORS[node.action]) presentActions.add(node.action);
  }
  for (const container of containers) {
    if (container?.action && ACTION_COLORS[container.action]) presentActions.add(container.action);
  }

  const presentLinks = new Set();
  for (const edge of edges) {
    presentLinks.add(classifyEdgeLegendType(edge));
  }

  const actionItems = LEGEND_ACTIONS
    .filter(([action]) => presentActions.has(action))
    .map(([action, label]) => ({
      kind: 'action',
      color: ACTION_COLORS[action],
      label,
      width: Math.ceil(16 + label.length * 6.5)
    }));

  const linkItems = LEGEND_LINK_TYPES
    .filter(([key]) => presentLinks.has(key))
    .map(([, color, label, dash]) => ({
      kind: 'link',
      color,
      label,
      dash,
      width: Math.ceil(28 + label.length * 6.5)
    }));

  const items = [...actionItems, ...linkItems];
  if (items.length === 0) {
    return { rows: 0, placed: [] };
  }

  const maxRight = Math.max(padding + 120, svgWidth - padding);
  const itemGap = 18;
  const groupGap = 14;
  const placed = [];
  let cursorX = padding;
  let row = 0;

  items.forEach((item, idx) => {
    const isLinkStart = item.kind === 'link' && idx > 0 && items[idx - 1].kind === 'action';
    if (isLinkStart && cursorX > padding) {
      cursorX += groupGap;
    }
    if (cursorX > padding && cursorX + item.width > maxRight) {
      cursorX = padding;
      row += 1;
    }
    placed.push({ ...item, x: cursorX, row });
    cursorX += item.width + itemGap;
  });

  return { rows: row + 1, placed };
}

// Node has no font metrics. Estimate the bold 18 px heading by glyph width,
// remembering the last whole code point that leaves room for an ellipsis.
function fitHeading(value, availableWidth) {
  const title = String(value ?? '');
  let width = 0;
  let end = 0;
  for (const char of title) {
    if (/[MWmw@]|[^\x00-\xff]/u.test(char)) width += 20;
    else if (/[A-Z]/.test(char)) width += 15;
    else if (/[ijlrtf .,:;!|]/.test(char)) width += 7;
    else width += 12;

    if (width > availableWidth) return `${title.slice(0, end)}…`;
    if (width + 18 <= availableWidth) end += char.length;
  }
  return title;
}

// Count nodes, not visible cards: networks and subnets rendered as containers
// are still Terraform resources, whereas cloud/zone boxes are not.
function describeDiagram(nodes, containers) {
  const networks = containers.filter(container => container.type === 'network').length;
  const counts = { create: 0, update: 0, delete: 0, noop: 0 };
  const changes = { delete: [], create: [], update: [] };
  for (const node of nodes) {
    const action = Object.hasOwn(counts, node.action) ? node.action : 'noop';
    counts[action] += 1;
    if (action !== 'noop' && changes[action].length < 20) {
      changes[action].push(node.address ?? node.name ?? node.id);
    }
  }
  const summary = `${nodes.length} resource${nodes.length === 1 ? '' : 's'} in ${networks} network${networks === 1 ? '' : 's'}. ` +
    `${counts.create} to create, ${counts.update} to update, ${counts.delete} to destroy, ${counts.noop} unchanged.`;
  const parts = [];
  let remaining = 20;
  for (const [action, label] of [['delete', 'Destroy'], ['create', 'Create'], ['update', 'Update']]) {
    const addresses = changes[action].slice(0, remaining);
    if (addresses.length) parts.push(`${label}: ${addresses.join(', ')}`);
    remaining -= addresses.length;
  }
  const more = counts.delete + counts.create + counts.update - (20 - remaining);
  if (more > 0) parts.push(`and ${more} more`);
  return parts.length ? `${summary} ${parts.join('; ')}.` : summary;
}

export function renderStandaloneSvg(layout, { title = 'Terraform Architecture', background = '#0b1120', legend = true } = {}) {
  const { bounds, containers, edges, nodes } = layout;
  const padding = 40;
  const width = bounds.width;
  const heading = fitHeading(title, width - 2 * padding);
  const rowHeight = 24;
  const legendLayout = legend ? buildLegendLayout(nodes, containers, edges, padding, width) : { rows: 0, placed: [] };
  const legendExtraHeight = legendLayout.rows > 0 ? 46 + (legendLayout.rows - 1) * rowHeight : 0;
  const height = bounds.height + legendExtraHeight;
  const legendStartY = bounds.height + 24;

  const escapedTitle = escapeXml(title);
  const description = escapeXml(describeDiagram(nodes, containers));
  const body = `
  ${SVG_DEFS}
  <rect width="${width}" height="${height}" fill="${background}"/>
  <text x="${padding}" y="36" fill="#f8fafc" font-size="18" font-weight="800" font-family="${FONT_SANS}">${escapeXml(heading)}</text>
  <g transform="translate(0, 26)">
    <g class="containers-layer">${renderContainers(containers)}</g>
    <g class="edges-layer">${renderEdges(edges)}</g>
    <g class="nodes-layer">${renderNodes(nodes)}</g>
  </g>
  ${legendLayout.rows > 0 ? renderLegend(legendLayout.placed, legendStartY, rowHeight) : ''}
</svg>`;
  // Hash the rendered content (including the accessible text), not the
  // input object or a random value, so independent exports are reproducible.
  // FNV-1a over UTF-8 is synchronous in both Node and browsers.
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(JSON.stringify([escapedTitle, description, width, height, body]))) {
    hash = Math.imul(hash ^ byte, 0x01000193);
  }
  const prefix = `tfarch-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapedTitle}" aria-labelledby="${prefix}-title" aria-describedby="${prefix}-desc">
  <title id="${prefix}-title">${escapedTitle}</title>
  <desc id="${prefix}-desc">${description}</desc>${body}`;
}

function renderLegend(placed, startY, rowHeight) {
  const parts = placed.map(item => {
    const y = startY + item.row * rowHeight;
    if (item.kind === 'action') {
      return `
      <circle cx="${item.x + 6}" cy="${y}" r="5" fill="${item.color}"/>
      <text x="${item.x + 16}" y="${y + 4}" fill="#94a3b8" font-size="11" font-family="${FONT_SANS}">${item.label}</text>
    `;
    }
    const dashAttr = item.dash ? ` ${item.dash}` : '';
    return `
      <line x1="${item.x}" y1="${y}" x2="${item.x + 22}" y2="${y}" stroke="${item.color}" stroke-width="2"${dashAttr}/>
      <text x="${item.x + 28}" y="${y + 4}" fill="#94a3b8" font-size="11" font-family="${FONT_SANS}">${item.label}</text>
    `;
  }).join('');

  return `<g class="legend">${parts}</g>`;
}

function hexToRgba(hex, alpha) {
  const normalized = String(hex).replace('#', '');
  if (normalized.length !== 6) return hex;
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
