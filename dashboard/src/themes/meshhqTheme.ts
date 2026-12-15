import { defineTheme } from '@astryxdesign/core/theme';
import { defaultThemeSlug, themes } from '../astryx-themes';

/**
 * MeshHQ V2 Neutral Observability Theme.
 * Extends `@astryxdesign/theme-neutral` via the generated `src/astryx-themes.ts` module.
 * - Restrained true-neutral grays & crisp 1px hairlines
 * - Burnt-orange for active write locks & warnings
 * - Cobalt blue for verification, CI passes & primary telemetry accents
 * - Muted emerald for merged states
 * - Crimson strictly for conflicts & stalls
 */
export const meshhqTheme = defineTheme({
  name: 'meshhq-neutral',
  extends: themes[defaultThemeSlug],
  tokens: {
    '--border-width': '1px',
    '--color-accent': ['#1D4ED8', '#60A5FA'],
    '--color-text-accent': ['#1D4ED8', '#60A5FA'],
    '--color-icon-accent': ['#1D4ED8', '#60A5FA'],
    '--color-info': ['#1D4ED8', '#3B82F6'],
    '--color-text-info': ['#1E40AF', '#93C5FD'],
    '--color-warning': ['#C2410C', '#EA580C'],
    '--color-text-warning': ['#9A3412', '#FDBA74'],
    '--color-icon-warning': ['#C2410C', '#FB923C'],
    '--color-success': ['#15803D', '#22C55E'],
    '--color-text-success': ['#166534', '#86EFAC'],
    '--color-icon-success': ['#15803D', '#4ADE80'],
    '--color-error': ['#B91C1C', '#EF4444'],
    '--color-text-error': ['#991B1B', '#FCA5A5'],
    '--color-icon-error': ['#B91C1C', '#F87171'],
    '--color-data-categorical-orange': ['#C2410C', '#FB923C'],
    '--color-data-categorical-blue': ['#1D4ED8', '#60A5FA'],
    '--color-data-categorical-green': ['#15803D', '#4ADE80'],
    '--color-data-categorical-red': ['#B91C1C', '#F87171'],
    '--color-data-categorical-teal': ['#0F766E', '#2DD4BF'],
    '--color-data-categorical-purple': ['#6D28D9', '#A78BFA'],
    '--font-family-code':
      "'JetBrains Mono', 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  },
});
