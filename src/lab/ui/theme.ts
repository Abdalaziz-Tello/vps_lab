// xterm theme that follows the lab element's dark/light variables (defined on :host in lab.css).
import type { ITheme } from '@xterm/xterm';

const DARK_ANSI = {
  black: '#1e1e1e', red: '#e06c6c', green: '#7ec27e', yellow: '#e3c58f', blue: '#6c9bff', magenta: '#c792ea', cyan: '#56c8d8', white: '#d4d7de',
  brightBlack: '#6f7686', brightRed: '#ff8585', brightGreen: '#98e098', brightYellow: '#f5dca8', brightBlue: '#8fb3ff', brightMagenta: '#dcaaf5', brightCyan: '#7edbe8', brightWhite: '#ffffff',
};
const LIGHT_ANSI = {
  black: '#10141c', red: '#b3261e', green: '#1b7a3a', yellow: '#8a6100', blue: '#1f4fd8', magenta: '#8a2fb0', cyan: '#0b7285', white: '#4e5869',
  brightBlack: '#6a7385', brightRed: '#c9332a', brightGreen: '#12602c', brightYellow: '#6e4c00', brightBlue: '#163db0', brightMagenta: '#6f2290', brightCyan: '#085a6a', brightWhite: '#10141c',
};

/**
 * Whether the lab element shows the light theme: its `data-theme` attribute (`light` | `dark`), else the visitor's
 * colour-scheme preference.
 */
export function isLight(host: Element): boolean {
  const t = host.getAttribute('data-theme');
  if (t === 'light' || t === 'dark') return t === 'light';
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches;
}

/**
 * Reads the current theme of `host` (the <vps-lab> element) and its CSS variables; also sets --lab-term-bg on `paint`
 * (the lab's container inside the shadow root, so the page's own markup is not touched).
 */
export function termTheme(host: HTMLElement, paint: HTMLElement = host): ITheme {
  const light = isLight(host);
  const cs = getComputedStyle(host);
  const bg = (light ? cs.getPropertyValue('--surface') : cs.getPropertyValue('--bg')).trim() || (light ? '#ffffff' : '#0a0d14');
  const fg = cs.getPropertyValue('--text').trim() || (light ? '#10141c' : '#edeff5');
  const accent = cs.getPropertyValue('--accent').trim() || '#4d7dff';
  paint.style.setProperty('--lab-term-bg', bg);
  return {
    background: bg, foreground: fg, cursor: accent, cursorAccent: bg,
    selectionBackground: light ? '#c3d3ff' : '#2c3d73',
    ...(light ? LIGHT_ANSI : DARK_ANSI),
  };
}
