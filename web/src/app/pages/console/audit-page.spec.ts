import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { Alert } from '../../core/alerts';
import { ConsoleAlerts } from '../../core/alerts';
import { Auth } from '../../core/auth';
import { adminSpace } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { buttonIn, nextTask, screenOf } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { withoutSpace } from '../../testing/users';
import { ConsoleAuditPage } from './audit-page';

// The list is in core/audit-table.spec.ts, and the alerts in core/alerts.spec.ts.
describe('The audit of the console', () => {
  it('has the rows of everything, the spaces to choose from and, only while there are any, the alerts over them', async () => {
    const http = httpTestBed(provideRouter([]));
    TestBed.inject(Auth).user.set(withoutSpace({ superadmin: true }));
    const fixture = TestBed.createComponent(ConsoleAuditPage);
    const el = fixture.nativeElement as HTMLElement;
    const show = async (): Promise<void> => {
      fixture.detectChanges();
      await nextTask();
      fixture.detectChanges();
    };
    await show();
    http.expectOne('/api/admin/audit').flush({ items: [], next: null, tableBytes: 16384 });
    http.expectOne('/api/admin/audit/actors').flush([]);
    http.expectOne('/api/admin/spaces').flush([adminSpace('norte'), adminSpace('sur')]);
    await show();

    expect(textOf(el.querySelector('h1'))).toBe('Auditoría');
    expect(textOf(el)).toContain('La tabla de auditoría ocupa 16 KB');
    expect(el.querySelector('[data-alerts]')).toBeNull();
    const { offers } = screenOf(() => el, () => fixture.detectChanges());
    expect(offers('audit-space')).toEqual(['Toda la instalación (sin espacio)', 'Equipo Norte', 'Equipo Sur']);

    // The frame of the console asks for them.
    void TestBed.inject(ConsoleAlerts).refresh();
    const entered: Alert = { id: 3, createdAt: '2026-12-16T15:00:00.000Z', kind: 'space.entered', text: '«raiz» entró como superadmin al espacio «Equipo Sur», del que no es miembro.', space: null, unread: true };
    http.expectOne('/api/admin/alerts').flush({ items: [entered], unread: 1 });
    await show();
    expect(textOf(el.querySelector('[data-alerts] h2'))).toBe('Alertas de seguridad (1)');
    expect(textOf(el.querySelector('[data-alert]'))).toContain('entró como superadmin');
    // Its button says what it marks: the title of the section.
    const read = buttonIn(el, 'Marcar como leídas');
    expect(textOf(el.querySelector(`#${read.getAttribute('aria-describedby')}`))).toBe('Alertas de seguridad (1)');
    http.verify();
  });
});
