import { Injectable, inject } from '@angular/core';
import type { CanDeactivateFn } from '@angular/router';
import { Auth, needsSpace } from './auth';

/** Asks the person, when there is something to lose, and resolves to whether what is on screen can be left. */
type LeaveCheck = () => Promise<boolean>;

/**
 * Work on screen that is not saved yet: the draft of the case form. Whatever holds some says
 * here how it asks before it is left. The form asks by itself on its own ways out (its button,
 * Escape…). This is for the ones it cannot see, which take the whole screen away: the Back
 * button of the browser or of a phone, and a link to another screen.
 */
@Injectable({ providedIn: 'root' })
export class UnsavedChanges {
  private readonly holders = new Set<LeaveCheck>();

  /** Registers the check of something that is on screen. Returns what takes it back, for when it goes. */
  watch(mayLeave: LeaveCheck): () => void {
    this.holders.add(mayLeave);
    return () => this.holders.delete(mayLeave);
  }

  /** Whether the screen can be left: every holder says so, each one asking the person if it has to. */
  async mayLeave(): Promise<boolean> {
    for (const mayLeave of [...this.holders]) {
      if (!(await mayLeave())) return false;
    }
    return true;
  }
}

/**
 * Keeps a screen from being left while the person would rather go on with what it holds unsaved.
 * Not once the session has ended, the space is not there for them any more, their role no longer lets
 * them see the cases or they have to change their password first: nothing can be saved, and the way to
 * the login, to another space, to the screens they have or to the new password stays open.
 */
export const unsavedChangesGuard: CanDeactivateFn<unknown> = () => {
  const auth = inject(Auth);
  const user = auth.user();
  return !user || needsSpace(user) || !auth.can('casos.ver') || user.mustChangePassword || inject(UnsavedChanges).mayLeave();
};
