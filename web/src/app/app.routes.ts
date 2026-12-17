import { Routes } from '@angular/router';
import { changePasswordGuard, homeRedirect, legacySpaceRedirect, permissionGuard, spaceGuard, spacesGuard, superadminGuard } from './core/space-guards';
import { unsavedChangesGuard } from './core/unsaved-changes';

const loadShell = () => import('./layout/shell').then((m) => m.Shell);

/** The screens of a space, the same at `/casos` and at `/o/<slug>/casos`. Each asks for what its link in the menu does (see SCREENS). */
const screens: Routes = [
  // The two screens that open the case form: not left with unsaved changes in it unless the person says so.
  {
    path: 'casos',
    title: 'Casos · Soporte',
    canActivate: [permissionGuard('casos.ver')],
    canDeactivate: [unsavedChangesGuard],
    loadComponent: () => import('./pages/tickets/tickets').then((m) => m.TicketsPage),
  },
  {
    path: 'tablero',
    title: 'Tablero · Soporte',
    canActivate: [permissionGuard('casos.ver')],
    canDeactivate: [unsavedChangesGuard],
    loadComponent: () => import('./pages/board').then((m) => m.BoardPage),
  },
  {
    path: 'dashboard',
    title: 'Dashboard · Soporte',
    canActivate: [permissionGuard('dashboard.ver')],
    loadComponent: () => import('./pages/dashboard').then((m) => m.DashboardPage),
  },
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
  {
    path: 'cambiar-contrasena',
    title: 'Cambia tu contraseña · Soporte',
    canActivate: [changePasswordGuard],
    loadComponent: () => import('./pages/change-password').then((m) => m.ChangePasswordPage),
  },
  // Of no space, also in an installation with several.
  {
    path: 'consola',
    canActivate: [superadminGuard],
    loadComponent: () => import('./layout/console-shell').then((m) => m.ConsoleShell),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'espacios' },
      { path: 'espacios', title: 'Espacios · Consola · Soporte', loadComponent: () => import('./pages/console/spaces-page').then((m) => m.ConsoleSpacesPage) },
      { path: 'espacios/importar', title: 'Importar instalación · Consola · Soporte', loadComponent: () => import('./pages/console/import-page').then((m) => m.ConsoleImportPage) },
      { path: 'usuarios', title: 'Usuarios · Consola · Soporte', loadComponent: () => import('./pages/console/users-page').then((m) => m.ConsoleUsersPage) },
      { path: 'asistentes', title: 'Asistentes · Consola · Soporte', loadComponent: () => import('./pages/console/assistants-page').then((m) => m.ConsoleAssistantsPage) },
      { path: 'auditoria', title: 'Auditoría · Consola · Soporte', loadComponent: () => import('./pages/console/audit-page').then((m) => m.ConsoleAuditPage) },
    ],
  },
  { path: 'o/:slug', canActivate: [spaceGuard], loadComponent: loadShell, children: [{ path: '', pathMatch: 'full', redirectTo: 'casos' }, ...screens] },
  { path: '', pathMatch: 'full', canActivate: [homeRedirect], children: [] },
  // With a single space, which the address does not name.
  { path: '', canActivate: [legacySpaceRedirect], loadComponent: loadShell, children: screens },
  { path: '**', redirectTo: '' },
];
