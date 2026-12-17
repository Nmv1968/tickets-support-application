import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { AdminApi } from '../../core/admin-api';
import { AlertItems, ConsoleAlerts } from '../../core/alerts';
import { AuditTable } from '../../core/audit-table';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';

/** The audit of the whole installation, with what there is to be warned of in it. */
@Component({
  selector: 'app-console-audit',
  imports: [AlertItems, AuditTable, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto flex max-w-4xl flex-col gap-4 p-3 md:p-5">
      <h1 class="text-lg font-semibold">Auditoría</h1>

      @if (alerts.items().length) {
        <section aria-labelledby="console-alerts-title" data-alerts>
          <h2 id="console-alerts-title" class="section-title flex items-center gap-1.5">
            <app-icon name="shield-alert-outline" class="text-base text-danger" />
            Alertas de seguridad ({{ alerts.unread() }})
          </h2>
          <p class="mt-1 text-xs text-muted">Las de los últimos 30 días, de toda la instalación.</p>
          <app-alert-list class="mt-2" [feed]="alerts" describedBy="console-alerts-title" />
        </section>
      }

      <p class="text-muted">Quién hizo qué y cuándo, en todos los espacios y en la instalación. Nadie puede cambiar ni borrar estos eventos.</p>
      <app-audit-table scope="console" [spaces]="spaces.value() ?? []" />
    </div>
  `,
})
export class ConsoleAuditPage {
  private readonly api = inject(AdminApi);
  protected readonly alerts = inject(ConsoleAlerts);
  /** To choose from: without them the list still has the rows of every one. */
  protected readonly spaces = liveResource({ load: (_, abort) => this.api.spaces(abort), failed: () => undefined });
}
