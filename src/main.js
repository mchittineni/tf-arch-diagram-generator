import './index.css';
import { App } from './app.js';
import { initTheme } from './theme.js';

// Apply the persisted theme before the app mounts to reduce startup flash.
initTheme();

/** Browser entry point. */
window.addEventListener('DOMContentLoaded', () => {
  new App();
});
