import { NgTemplateOutlet } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, ElementRef, Injectable, Injector, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Announcer } from './announcer';
import { answer } from './api';
import type { SpaceSummary } from './api';
import { Auth } from './auth';
import { focusAfterRender } from './focus';
import { Icon } from './icon';
import { Live } from './live';
import { Latest } from './loading';
import { SoftDisabled } from './soft-disabled';
import { Toast } from './toast';
import { formatDateTime } from './ui';

/** Something of the security of the space or of the installation to know about, as the API says it (api/src/alerts/alert-reader.ts). */
export interface Alert {
  id: number;
  createdAt: string;
  kind: string;
  /** What happened, in Spanish. */
  text: string;
  /** Null for one of the whole installation. */
  space: Pick<SpaceSummary, 'id' | 'slug' | 'name'> | null;
  unread: boolean;
}

export interface AlertList {
  /** The latest ones, the newest first. */
  items: Alert[];
  /** How many are unread, also the ones that are not in `items`. */
  unread: number;
}

/** How often the console asks again, as the reminders do: it has no live updates. */
const REFRESH_MS = 120_000;

/** The alerts somebody may see, with what they have read of them, which the server keeps. */
export abstract class AlertFeed {
  private readonly http = inject(HttpClient);
  protected readonly auth = inject(Auth);
  private readonly data = signal<AlertList | null>(null);
  readonly items = computed(() => this.data()?.items ?? []);
  readonly unread = computed(() => this.data()?.unread ?? 0);

  private readonly turns = new Latest();
  /** The frame that shows them is on screen. */
  protected started = false;
  private readonly onFocus = (): void => void this.refresh();

  protected abstract readonly url: string;
  /** Whether they are for the person of the session: nothing is asked for anybody else. */
  protected abstract allowed(): boolean;

  /** Called by the frame that shows them, while it is on screen. */
  start(): void {
    this.started = true;
    void this.refresh();
    window.addEventListener('focus', this.onFocus);
  }

  stop(): void {
    this.started = false;
    window.removeEventListener('focus', this.onFocus);
    this.turns.end();
    this.data.set(null);
  }

  async refresh(): Promise<void> {
    const turn = this.turns.next();
    if (!this.allowed()) return this.data.set(null);
    try {
      this.data.set(await answer(this.http.get<AlertList>(this.url), turn.signal));
    } catch {
      // Keeps what it had; the next refresh tries again.
    }
  }

  /** Every one up to the newest on screen is read. One that came since is still new. */
  async markRead(): Promise<void> {
    const [newest] = this.items();
    if (!newest) return;
    const read = await answer(this.http.put<AlertList>(`${this.url}/read`, { id: newest.id }));
    // Over any answer on its way, which may have been taken before this.
    this.turns.end();
    this.data.set(read);
  }
}

/** The ones of the space of this tab, for its administrators: in the bell. */
@Injectable({ providedIn: 'root' })
export class Alerts extends AlertFeed {
  protected readonly url = '/api/alerts';

  constructor() {
    super();
    const live = inject(Live);
    // There is one more, or the person is an administrator of the space from now on, or no longer is.
    effect(() => {
      live.alerts();
      this.auth.isSpaceAdmin();
      if (this.started) untracked(() => void this.refresh());
    });
  }

  protected allowed(): boolean {
    return this.auth.isSpaceAdmin();
  }
}

/** The ones of the installation, and what the superadmins did in spaces that are not theirs: in the console. */
@Injectable({ providedIn: 'root' })
export class ConsoleAlerts extends AlertFeed {
  protected readonly url = '/api/admin/alerts';
  private timer: ReturnType<typeof setInterval> | undefined;

  protected allowed(): boolean {
    return !!this.auth.user()?.superadmin;
  }

  override start(): void {
    super.start();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
  }

  override stop(): void {
    super.stop();
    clearInterval(this.timer);
  }
}

/**
 * The alerts of `feed` under the title of whoever shows them, the bell or the console: the new ones, with a
 * button to leave them as read, and the rest closed under them. Nothing while there is none.
 */
@Component({
  selector: 'app-alert-list',
  imports: [Icon, NgTemplateOutlet, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block space-y-2' },
  template: `
    @if (fresh().length) {
      <ul class="space-y-2" aria-label="Alertas nuevas">
        @for (alert of fresh(); track alert.id) {
          <li class="card flex items-start gap-2 p-3"><ng-container [ngTemplateOutlet]="one" [ngTemplateOutletContext]="{ $implicit: alert, color: 'text-danger' }" /></li>
        }
      </ul>
      @if (feed().unread() > fresh().length) {
        <p class="text-xs text-muted">Hay {{ feed().unread() - fresh().length }} más sin leer. Lo que pasó está en la auditoría.</p>
      }
      <button type="button" class="btn btn-soft" [appSoftDisabled]="busy()" [attr.aria-describedby]="describedBy()" (click)="markRead()">
        <app-icon name="check" /> Marcar como leídas
      </button>
    }
    @if (old().length) {
      <details class="rounded-card border border-line px-3 py-2">
        <!-- 24 px high for a finger (WCAG 2.5.8); the margins keep the box as high as its text. -->
        <summary class="-my-1 cursor-pointer py-1 text-xs text-muted">Ya leídas ({{ old().length }})</summary>
        <ul class="mt-2 divide-y divide-line">
          @for (alert of old(); track alert.id) {
            <li class="flex items-start gap-2 py-2"><ng-container [ngTemplateOutlet]="one" [ngTemplateOutletContext]="{ $implicit: alert, color: 'text-muted' }" /></li>
          }
        </ul>
      </details>
    }

    <ng-template #one let-alert let-color="color">
      <app-icon name="shield-alert-outline" class="text-lg leading-5" [class]="color" />
      <div class="min-w-0 flex-1" [attr.data-alert]="alert.kind">
        <p>{{ alert.text }}</p>
        <time class="text-xs text-muted" [attr.datetime]="alert.createdAt">{{ formatDateTime(alert.createdAt) }}</time>
      </div>
    </ng-template>
  `,
})
export class AlertItems {
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly toast = inject(Toast);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly feed = input.required<AlertFeed>();
  /**
   * The id of the title they go under. The button that marks them points at it: in the bell, the one
   * of the cases assigned to the person is named almost the same («Marcar como leídos»).
   */
  readonly describedBy = input<string | null>(null);
  protected readonly fresh = computed(() => this.feed().items().filter(({ unread }) => unread));
  protected readonly old = computed(() => this.feed().items().filter(({ unread }) => !unread));
  protected readonly busy = signal(false);
  protected readonly formatDateTime = formatDateTime;

  protected async markRead(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.feed().markRead();
      this.announcer.say('Alertas marcadas como leídas');
      // The button goes with the new ones: to where they went.
      focusAfterRender(this.injector, () => this.host.querySelector('summary'));
    } catch (error) {
      this.toast.error(error);
    } finally {
      this.busy.set(false);
    }
  }
}
