import { Component, effect, inject, signal, untracked } from '@angular/core';
import { Api } from './api';
import { ChatStore } from './chat-store';
import { Login } from './login';
import { Chat } from './chat';

@Component({
  selector: 'app-root',
  imports: [Login, Chat],
  template: `
    @switch (phase()) {
      @case ('login') { <app-login (loggedIn)="start()" /> }
      @case ('ready') { <app-chat (logout)="logout()" /> }
      @default {
        <div class="splash">
          @if (error()) {
            <div>
              <p>{{ error() }}</p>
              <button class="btn-primary small" (click)="start()">Dobara koshish karein</button>
              <button class="btn-link" (click)="logout()">Logout</button>
            </div>
          } @else {
            Loading…
          }
        </div>
      }
    }
  `,
})
export class App {
  readonly api = inject(Api);
  private store = inject(ChatStore);
  // 'login' stays until the Login component says it is finished (incl. the "your name" step for new users)
  readonly phase = signal<'login' | 'loading' | 'ready'>(this.api.token() ? 'loading' : 'login');
  readonly error = signal('');

  constructor() {
    if (this.api.token()) this.start();
    // token cleared (expired / user deleted / logout) -> back to login
    effect(() => {
      if (!this.api.token()) untracked(() => { this.store.stop(); this.error.set(''); this.phase.set('login'); });
    });
  }

  async start() {
    this.error.set('');
    this.phase.set('loading');
    try {
      await this.store.start();
      this.phase.set('ready');
    } catch (e) {
      if (this.api.token()) this.error.set((e as Error).message);
    }
  }

  logout() {
    this.api.setToken(null);
  }
}
