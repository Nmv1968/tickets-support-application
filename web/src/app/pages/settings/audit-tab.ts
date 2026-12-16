import { ChangeDetectionStrategy, Component } from '@angular/core';
import { AuditTable } from '../../core/audit-table';

/** Who did what in the space, for its administrators. Nothing of another space, nor of the installation: that is in the console. */
@Component({
  selector: 'app-audit-tab',
  imports: [AuditTable],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <p class="text-muted">
        Quién hizo qué y cuándo: usuarios, roles, catálogos, configuración, importaciones, exportaciones e ingresos fallidos. Los cambios de un caso están en su propio historial. Nadie
        puede cambiar ni borrar estos eventos.
      </p>
      <app-audit-table scope="space" />
    </div>
  `,
})
export class AuditTab {}
