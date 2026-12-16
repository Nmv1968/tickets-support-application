import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import type { AssistantCredentials } from '../../core/admin-api';
import { Confirm } from '../../core/confirm';
import { Icon } from '../../core/icon';
import { Toast } from '../../core/toast';
import { copyText, downloadBlob } from '../../core/ui';
import { ConsoleDialog } from './console-dialog';

/**
 * The file an MCP server reads them from: the one SUPPORT_ENV_FILE of mcp/server.mjs names. It takes the first
 * two, which are enough while its user is in a single space; MCP_SPACE is for phase 7 (docs/multi-tenant.md).
 */
export function envFile({ username, password, space }: AssistantCredentials): string {
  return `# Asistente MCP del espacio ${space} de Soporte. Es una contraseña: no compartas este archivo.\nMCP_USERNAME=${username}\nMCP_PASSWORD=${password}\nMCP_SPACE=${space}\n`;
}

/**
 * What an MCP server logs in with, just made: the one time anybody sees the password. To copy it, or as the
 * file its server reads, made here: nothing else of it leaves this dialog. Closed with neither done, it asks.
 */
@Component({
  selector: 'app-assistant-credentials-dialog',
  imports: [ConsoleDialog, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog title="Contraseña del asistente" icon="key-outline" (closed)="close()">
      <div class="overlay-body space-y-3 p-4">
        <p class="rounded-control bg-warning/10 px-3 py-2">
          <strong class="font-semibold">Guárdala ahora: no se vuelve a mostrar.</strong> Si la pierdes, tendrás que poner otra.
        </p>
        <dl class="grid gap-x-4 gap-y-2 xs:grid-cols-[auto_1fr]">
          <dt class="text-muted">Usuario</dt>
          <dd class="font-mono">{{ credentials().username }}</dd>
          <dt class="text-muted">Contraseña</dt>
          <dd class="font-mono break-all select-all" data-password>{{ credentials().password }}</dd>
          <dt class="text-muted">Espacio</dt>
          <dd class="font-mono">{{ credentials().space }}</dd>
        </dl>
        <p class="text-muted">
          El archivo <span class="break-all text-ink">{{ fileName() }}</span> trae los tres datos. Ponlo en el equipo del servidor MCP, fuera de carpetas compartidas, y escribe su ruta en la variable SUPPORT_ENV_FILE de ese servidor.
        </p>
      </div>
      <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
        <button type="button" class="btn btn-ghost mr-auto" (click)="close()">Cerrar</button>
        <button type="button" class="btn btn-soft" (click)="copy()"><app-icon [name]="copied() ? 'check' : 'content-copy'" /> {{ copied() ? 'Copiada' : 'Copiar contraseña' }}</button>
        <button type="button" cdkFocusInitial class="btn btn-primary" (click)="download()"><app-icon name="download-outline" /> Descargar archivo</button>
      </footer>
    </app-console-dialog>
  `,
})
export class AssistantCredentialsDialog {
  private readonly toast = inject(Toast);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);

  readonly credentials = input.required<AssistantCredentials>();
  readonly closed = output<void>();

  protected readonly fileName = computed(() => `soporte-${this.credentials().space}.env`);
  protected readonly copied = signal(false);
  /** The password is somewhere else by now: the dialog may go. */
  private kept = false;

  protected async copy(): Promise<void> {
    if (!(await copyText(this.credentials().password))) return this.toast.error('No se pudo copiar. Selecciona la contraseña y usa Ctrl+C.');
    this.kept = true;
    this.copied.set(true);
    this.toast.ok('Contraseña copiada');
  }

  protected download(): void {
    downloadBlob(new Blob([envFile(this.credentials())], { type: 'text/plain' }), this.fileName());
    this.kept = true;
    this.toast.ok(`${this.fileName()} descargado`);
  }

  protected async close(): Promise<void> {
    const question = { title: '¿Cerrar sin guardar la contraseña?', message: 'No la copiaste ni descargaste el archivo, y no se vuelve a mostrar.', confirmLabel: 'Cerrar', cancelLabel: 'Volver', danger: true };
    if (this.kept || (await this.confirm.ask(question, this.destroyRef))) this.closed.emit();
  }
}
