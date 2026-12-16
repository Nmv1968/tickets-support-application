import type { Permission } from './api';
import type { IconName } from './icons';

/** A screen of a space. */
export interface Screen {
  /** Its address in an installation with a single space. */
  path: string;
  label: string;
  icon: IconName;
  /** What it shows is only for who may do this. Null for Configuración, where everybody has their own account. */
  needs: Permission | null;
}

/** The screens of a space, in the order of the menu. Whoever has no use for the first one lands on the next they may see. */
export const SCREENS: readonly Screen[] = [
  { path: '/casos', label: 'Casos', icon: 'format-list-bulleted', needs: 'casos.ver' },
  { path: '/tablero', label: 'Tablero', icon: 'view-column-outline', needs: 'casos.ver' },
  { path: '/dashboard', label: 'Dashboard', icon: 'chart-box-outline', needs: 'dashboard.ver' },
  { path: '/configuracion', label: 'Configuración', icon: 'cog-outline', needs: null },
];
