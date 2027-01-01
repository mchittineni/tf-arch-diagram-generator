import { escapeXml } from '../canvas/svgRenderer.js';
import { SAMPLE_PLANS, SAMPLE_GROUPS } from '../data/samplePlans.js';

function themeToggleMarkup(theme) {
  const nextTheme = theme === 'dark' ? 'light' : 'dark';
  const icon = theme === 'dark'
    ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2.5M12 19.5V22M4.22 4.22l1.77 1.77M17.01 17.01l1.77 1.77M2 12h2.5M19.5 12H22M4.22 19.78l1.77-1.77M17.01 6.99l1.77-1.77"></path></svg><span class="btn-label">Light mode</span>'
    : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3c.2 0 .4 0 .6.02A7 7 0 0 0 21 12.17c0 .21.01.41 0 .62z"></path></svg><span class="btn-label">Dark mode</span>';
  return { nextTheme, icon };
}

export function updateThemeToggleButton(button, theme) {
  if (!button) return;
  const { nextTheme, icon } = themeToggleMarkup(theme);
  button.innerHTML = icon;
  button.setAttribute('aria-label', `Switch to ${nextTheme} mode`);
  button.setAttribute('title', `Switch to ${nextTheme} mode`);
}

/**
 * Header bar: brand, plan change statistics, detected cloud providers,
 * template switcher, import and export actions.
 */
export function renderNavbar(container, {
  stats,
  providers = [],
  currentTemplate,
  customTitle,
  theme = 'dark',
  onTemplateChange,
  onImportClick,
  onExportClick,
  onToggleSidebar,
  onToggleTheme
}) {
  const providerBadges = providers.map(p => `
    <span class="nav-provider-badge" style="color:var(--provider-label-color, ${escapeXml(p.accentColor)});">
      <span class="provider-dot" style="width:8px;height:8px;border-radius:50%;background:${escapeXml(p.accentColor)};"></span>
      ${escapeXml(p.shortName)}
    </span>
  `).join('');

  const templateOptions = SAMPLE_GROUPS
    .filter(group => group.keys.length > 0)
    .map(group => `
      <optgroup label="${escapeXml(group.label)}">
        ${group.keys.map(key => `
          <option value="${escapeXml(key)}" ${currentTemplate === key ? 'selected' : ''}>
            ${escapeXml(SAMPLE_PLANS[key].name)}
          </option>
        `).join('')}
      </optgroup>
    `).join('');

  const customOption = customTitle
    ? `<option value="custom" ${currentTemplate === 'custom' ? 'selected' : ''}>${escapeXml(customTitle)}</option>`
    : '';

  const { nextTheme, icon } = themeToggleMarkup(theme);

  container.innerHTML = `
    <header class="navbar">
      <div class="brand-section">
        <button id="btn-toggle-sidebar" class="control-btn" title="Toggle Sidebar">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="3" y1="12" x2="21" y2="12"></line>
            <line x1="3" y1="6" x2="21" y2="6"></line>
            <line x1="3" y1="18" x2="21" y2="18"></line>
          </svg>
        </button>

        <div class="brand-logo">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
          </svg>
        </div>

        <div class="brand-title">
          <h1>Terraform Architecture Visualizer</h1>
          <span>AWS · Google Cloud · Azure</span>
        </div>
      </div>

      <div class="nav-stats-bar" id="plan-stats-bar">
        <div class="stat-pill create" title="Resources to create">
          <span>+</span> <span id="stat-create">${stats?.create || 0} to add</span>
        </div>
        <div class="stat-pill update" title="Resources to update">
          <span>~</span> <span id="stat-update">${stats?.update || 0} to change</span>
        </div>
        <div class="stat-pill replace" title="Resources to destroy and create again">
          <span>±</span> <span id="stat-replace">${stats?.replace || 0} to replace</span>
        </div>
        <div class="stat-pill delete" title="Resources to destroy">
          <span>-</span> <span id="stat-delete">${stats?.delete || 0} to destroy</span>
        </div>
        <div class="nav-provider-badges" title="Cloud providers detected in this plan">${providerBadges}</div>
      </div>

      <div class="nav-actions">
        <button id="btn-toggle-theme" class="btn btn-secondary" type="button" aria-label="Switch to ${nextTheme} mode" title="Switch to ${nextTheme} mode">
          ${icon}
        </button>
        <select id="template-select" class="template-selector" title="Choose a plan" aria-label="Choose a plan">
          ${templateOptions}
          ${customOption}
        </select>

        <button id="btn-import-plan" class="btn btn-secondary">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
          <span class="btn-label">Import Plan</span>
        </button>

        <button id="btn-export-diagram" class="btn btn-primary">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
          </svg>
          <span class="btn-label">Export SVG</span>
        </button>
      </div>
    </header>
  `;

  const select = container.querySelector('#template-select');
  select.addEventListener('change', (e) => onTemplateChange(e.target.value));
  container.querySelector('#btn-import-plan').addEventListener('click', () => onImportClick());
  container.querySelector('#btn-export-diagram').addEventListener('click', () => onExportClick());
  container.querySelector('#btn-toggle-sidebar').addEventListener('click', () => onToggleSidebar());
  const themeToggle = container.querySelector('#btn-toggle-theme');
  if (themeToggle && onToggleTheme) themeToggle.addEventListener('click', () => onToggleTheme());
}
