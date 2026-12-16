import { Routes } from '@angular/router';
import { homeRedirect, legacySpaceRedirect, spaceGuard, spacesGuard } from './core/space-guards';
import { unsavedChangesGuard } from './core/unsaved-changes';

const loadShell = () => import('./layout/shell').then((m) => m.Shell);

/** The screens of a space, the same at `/casos` and at `/o/<slug>/casos`. */
const screens: Routes = [
  // The two screens that open the case form: not left with unsaved changes in it unless the person says so.
  {
    path: 'casos',
    title: 'Casos · Soporte',
    canDeactivate: [unsavedChangesGuard],
    loadComponent: () => import('./pages/tickets/tickets').then((m) => m.TicketsPage),
  },
  {
    path: 'tablero',
    title: 'Tablero · Soporte',
    canDeactivate: [unsavedChangesGuard],
    loadComponent: () => import('./pages/board').then((m) => m.BoardPage),
  },
  { path: 'dashboard', title: 'Dashboard · Soporte', loadComponent: () => import('./pages/dashboard').then((m) => m.DashboardPage) },
  {
    path: 'configuracion',
    title: 'Configuración · Soporte',
    loadComponent: () => import('./pages/settings/settings').then((m) => m.SettingsPage),
  },
];

export const routes: Routes = [
  { path: 'login', title: 'Ingresar · Soporte', loadComponent: () => import('./pages/login').then((m) => m.LoginPage) },
  {
    path: 'espacios',
    title: 'Espacios · Soporte',
    canActivate: [spacesGuard],
    loadComponent: () => import('./pages/spaces/space-selector').then((m) => m.SpaceSelectorPage),
  },
  { path: 'o/:slug', canActivate: [spaceGuard], loadComponent: loadShell, children: [{ path: '', pathMatch: 'full', redirectTo: 'casos' }, ...screens] },
  { path: '', pathMatch: 'full', canActivate: [homeRedirect], children: [] },
  // With a single space, which the address does not name.
  { path: '', canActivate: [legacySpaceRedirect], loadComponent: loadShell, children: screens },
  { path: '**', redirectTo: '' },
];
