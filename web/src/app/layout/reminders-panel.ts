import { A11yModule } from '@angular/cdk/a11y';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, inject, output, signal } from '@angular/core';
import { Router } from '@angular/router';
import { AlertItems, Alerts } from '../core/alerts';
import { Announcer } from '../core/announcer';
import type { Ticket } from '../core/api';
import { Auth } from '../core/auth';
import { focusAfterRender } from '../core/focus';
import { Icon } from '../core/icon';
import { Notices } from '../core/notices';
import type { Notice } from '../core/notices';
import { Reminders } from '../core/reminders';
import { SoftDisabled } from '../core/soft-disabled';
import { SpaceSession } from '../core/space';
import { Toast } from '../core/toast';
import { PROMISE_CLASS, formatDateTime, formatDay, formatHours, promiseText, timeAgo } from '../core/ui';
import { ReminderCard } from './reminder-card';

/**
 * Drawer opened by the bell: delivery promises due, then forgotten cases, then cases past their SLA deadline.
 * Before them, for who administers the space, the alerts of its security, and then the cases somebody else
 * assigned to the person (see Notices), each while there are any.
 */
@Component({
  selector: 'app-reminders-panel',
  imports: [A11yModule, AlertItems, ReminderCard, Icon, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'closed.emit()' },
  template: `
    <div class="panel-backdrop" (click)="closed.emit()" aria-hidden="true"></div>
    <div
      class="overlay fixed inset-y-0 right-0 z-40 w-full max-w-md border-l border-line bg-surface shadow-2xl"
      role="dialog"
      aria-modal="true"
      aria-label="Avisos"
      cdkTrapFocus
      [cdkTrapFocusAutoCapture]="true"
    >
      <header class="flex items-center gap-2 border-b border-line px-4 py-3">
        <app-icon name="bell-outline" class="text-xl text-primary" />
        <h2 class="font-semibold">Avisos</h2>
        <button type="button" class="btn btn-ghost btn-icon ml-auto px-2" (click)="closed.emit()" aria-label="Cerrar" cdkFocusInitial>
          <app-icon name="close" class="text-lg" />
        </button>
      </header>

      <div class="overlay-body space-y-5 p-4">
        @if (alerts.items().length) {
          <section data-alerts>
            <h3 id="bell-alerts-title" class="section-title flex items-center gap-1.5">
              <app-icon name="shield-alert-outline" class="text-base text-danger" />
              Alertas de seguridad ({{ alerts.unread() }})
            </h3>
            <p class="mt-1 text-2xs text-muted">Las de los últimos 30 días. Lo que pasó está en Configuración &gt; Auditoría.</p>
            <app-alert-list class="mt-2" [feed]="alerts" describedBy="bell-alerts-title" />
          </section>
        }

        @if (notices.items().length) {
          <section data-notices>
            <h3 id="bell-notices-title" class="section-title flex items-center gap-1.5">
              <app-icon name="account-outline" class="text-base text-primary" />
              Asignados a ti ({{ notices.unread() }})
            </h3>
            <p class="mt-1 text-2xs text-muted">Casos en los que otra persona te puso como responsable.</p>
            <ul class="mt-2 space-y-2">
              @for (n of notices.items(); track n.id) {
                <li>
                  <button
                    type="button"
                    appReminderCard
                    [ticket]="n.ticket"
                    [reason]="n.actor ? n.actor + ' te asignó' : 'Te asignaron'"
                    [reasonClass]="n.readAt ? 'text-muted' : 'text-primary'"
                    [tag]="n.readAt ? '' : 'Nuevo'"
                    [detail]="timeAgo(n.createdAt)"
                    (click)="openNotice(n)"
                  ></button>
                </li>
              }
            </ul>
            @if (notices.unread()) {
              <!-- Described by its title: the one of the alerts above is named almost the same («Marcar como leídas»). -->
              <button type="button" class="btn btn-soft mt-2" aria-describedby="bell-notices-title" [appSoftDisabled]="markingNotices()" (click)="markNoticesRead()">
                <app-icon name="check" /> Marcar como leídos
              </button>
            }
          </section>
        }

        <section>
          <h3 class="section-title flex items-center gap-1.5">
            <app-icon name="calendar-clock-outline" class="text-base text-danger" />
            Promesas de entrega ({{ reminders.promises().length }})
          </h3>
          <p class="mt-1 text-2xs text-muted">
            Casos abiertos con fecha prometida vencida o para hoy{{ reminders.promiseSoonDays() ? ', y los que vencen en los próximos ' + reminders.promiseSoonDays() + ' día(s)' : '' }}.
            El aviso se quita al resolver el caso o cambiar la fecha prometida.
          </p>
          <ul class="mt-2 space-y-2">
            @for (t of reminders.promises(); track t.id) {
              <li>
                <button
                  type="button"
                  appReminderCard
                  [ticket]="t"
                  [reason]="promiseText(t.promisedDate)"
                  [reasonClass]="promiseClass[t.promiseState ?? 'later']"
                  [detail]="'Prometido: ' + formatDay(t.promisedDate)"
                  (click)="open(t)"
                ></button>
              </li>
            } @empty {
              <li class="rounded-control bg-elevated px-3 py-4 text-center text-xs text-muted">Ninguna promesa de entrega por atender.</li>
            }
          </ul>
        </section>

        <section>
          <h3 class="section-title flex items-center gap-1.5">
            <app-icon name="bell-ring-outline" class="text-base text-warning" />
            Casos olvidados ({{ reminders.stale().length }})
          </h3>
          @if (reminders.staleHours() === 0) {
            <p class="mt-2 text-xs text-muted">Los recordatorios están apagados. {{ turnOn() }}</p>
          } @else {
            <p class="mt-1 text-2xs text-muted">
              Abiertos y sin movimiento desde hace más de {{ formatHours(reminders.staleHours()) }}. Una observación o cualquier cambio en el caso quita el aviso.
            </p>
            <ul class="mt-2 space-y-2">
              @for (t of reminders.stale(); track t.id) {
                <li>
                  <button type="button" appReminderCard [ticket]="t" [reason]="timeAgo(t.lastActivityAt)" reasonClass="text-warning" (click)="open(t)"></button>
                </li>
              } @empty {
                <li class="rounded-control bg-elevated px-3 py-4 text-center text-xs text-muted">Ningún caso olvidado.</li>
              }
            </ul>
          }
        </section>

        @if (reminders.overdue().length) {
          <section>
            <h3 class="section-title flex items-center gap-1.5">
              <app-icon name="clock-alert-outline" class="text-base text-danger" />
              Vencidos por SLA ({{ reminders.overdue().length }})
            </h3>
            <ul class="mt-2 space-y-2">
              @for (t of reminders.overdue(); track t.id) {
                <li>
                  <button type="button" appReminderCard [ticket]="t" [reason]="'venció ' + formatDateTime(t.dueAt)" reasonClass="text-danger" (click)="open(t)"></button>
                </li>
              }
            </ul>
          </section>
        }
      </div>

      @if (reminders.promises().length || reminders.stale().length) {
        <!-- On a short screen side by side, their text on more lines: one on top of the other, they took a third of it. -->
        <footer class="flex flex-wrap gap-2 border-t border-line px-4 py-3">
          @if (reminders.promises().length) {
            <button type="button" class="btn btn-soft flex-1 short:whitespace-normal" (click)="openList({ promesa: 'due' })">
              <app-icon name="calendar-clock-outline" /> Ver promesas en la lista
            </button>
          }
          @if (reminders.stale().length) {
            <button type="button" class="btn btn-soft flex-1 short:whitespace-normal" (click)="openList({ olvidados: 1 })">
              <app-icon name="format-list-bulleted" /> Ver olvidados en la lista
            </button>
          }
        </footer>
      }
    </div>
  `,
})
export class RemindersPanel {
  protected readonly reminders = inject(Reminders);
  protected readonly alerts = inject(Alerts);
  protected readonly notices = inject(Notices);
  private readonly router = inject(Router);
  private readonly auth = inject(Auth);
  private readonly space = inject(SpaceSession);
  private readonly announcer = inject(Announcer);
  private readonly toast = inject(Toast);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly closed = output<void>();

  protected readonly promiseClass = PROMISE_CLASS;
  protected readonly promiseText = promiseText;
  protected readonly formatDay = formatDay;
  protected readonly timeAgo = timeAgo;
  protected readonly formatHours = formatHours;
  protected readonly formatDateTime = formatDateTime;
  protected readonly markingNotices = signal(false);
  /** Who turns the forgotten cases on: an agent does not have the tab Configuración > Recordatorios. */
  protected readonly turnOn = computed(() =>
    this.auth.can('config.sla') ? 'Se activan en Configuración > Recordatorios.' : 'Un administrador puede activarlos en Configuración > Recordatorios.',
  );

  /** Opens the case in the list screen, which shows its detail panel. */
  protected open(ticket: Ticket): void {
    this.closed.emit();
    void this.router.navigate([this.space.link('/casos')], { queryParams: { caso: ticket.code } });
  }

  /**
   * Opens the case of a notice, which is read from then on. A notice the server no longer has (its
   * case was deleted or taken from the person meanwhile) is no mistake of the person: the bell was
   * behind, and is asked for again without a word. One of an archived case is still there: it is
   * marked read, and leaves the list.
   */
  protected openNotice(notice: Notice): void {
    this.open(notice.ticket);
    if (notice.readAt) return;
    this.notices.markOne(notice.id).catch((error: unknown) => {
      if (error instanceof HttpErrorResponse && error.status === 404) void this.notices.refresh();
      else this.toast.error(error);
    });
  }

  /** Every notice up to the newest on screen is read. One that came since is still new. */
  protected async markNoticesRead(): Promise<void> {
    const [newest] = this.notices.items();
    if (this.markingNotices() || !newest) return;
    this.markingNotices.set(true);
    try {
      await this.notices.markRead(newest.id);
    } catch (error) {
      this.toast.error(error);
      return;
    } finally {
      this.markingNotices.set(false);
    }
    this.announcer.say('Avisos marcados como leídos');
    // The button goes with the last new one: to the newest notice, where the person was reading. Not
    // once the drawer was closed meanwhile: there is no screen of it to draw, nor anything in it to focus.
    if (this.destroyRef.destroyed) return;
    focusAfterRender(this.injector, () => this.host.querySelector<HTMLElement>('[data-notices] button[appReminderCard]'));
  }

  /** Opens the list of cases with one of its filters turned on. */
  protected openList(queryParams: { olvidados?: number; promesa?: string }): void {
    this.closed.emit();
    void this.router.navigate([this.space.link('/casos')], { queryParams });
  }
}
