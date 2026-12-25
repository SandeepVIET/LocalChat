import { Component, inject, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, IS_APP } from './api';

@Component({
  selector: 'app-login',
  imports: [FormsModule],
  template: `
    <div class="login-bg">
      <div class="login-card">
        <div class="brand">
          <div class="brand-logo">
            <svg viewBox="0 0 24 24" width="34" height="34"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2zm3 5v2h10V9H7zm0 4v2h7v-2H7z"/></svg>
          </div>
          <h1>LocalChat</h1>
          <p class="muted">Secure, encrypted chat on your own network</p>
        </div>

        @if (step() === 'server') {
          <form (ngSubmit)="saveServer()">
            <label>Server address</label>
            <input name="server" [(ngModel)]="serverUrl" inputmode="url" autocomplete="off" placeholder="192.168.10.62:3000" autofocus />
            <p class="hint">PC par chal rahe LocalChat server ka address. Phone aur PC ek hi Wi-Fi par hone chahiye.</p>
            <button class="btn-primary" [disabled]="busy() || !serverUrl.trim()">{{ busy() ? 'Checking…' : 'Connect' }}</button>
          </form>
        }

        @if (step() === 'phone') {
          @if (isApp) {
            <p class="server-line">Server: {{ api.server() }} · <a (click)="editServer()">change</a></p>
          }
          <form (ngSubmit)="sendOtp()">
            <label>Mobile number</label>
            <div class="phone-row">
              <span class="cc">+91</span>
              <input name="phone" [(ngModel)]="phone" inputmode="tel" autocomplete="tel" placeholder="98765 43210" autofocus />
            </div>
            <p class="hint">Dusre desh ka number ho to country code ke saath likhein (jaise 1 555 123 4567).</p>
            <button class="btn-primary" [disabled]="busy()">{{ busy() ? 'Bhej rahe hain…' : 'OTP bhejein' }}</button>
          </form>
        }

        @if (step() === 'otp') {
          <form (ngSubmit)="verify()">
            <label>{{ shownPhone() }} par bheja gaya 6-digit OTP</label>
            <input class="otp" name="code" [(ngModel)]="code" inputmode="numeric" maxlength="6" placeholder="••••••" autofocus />
            @if (devOtp()) {
              <div class="dev-otp">Local mode (SMS gateway nahi hai) — aapka OTP: <b>{{ devOtp() }}</b></div>
            }
            <button class="btn-primary" [disabled]="busy()">{{ busy() ? 'Check ho raha hai…' : 'Verify' }}</button>
            <button type="button" class="btn-link" (click)="step.set('phone'); code = ''">Number badlein</button>
          </form>
        }

        @if (step() === 'name') {
          <form (ngSubmit)="saveName()">
            <label>Aapka naam</label>
            <input name="name" [(ngModel)]="name" maxlength="50" placeholder="Jaise: Kapil" autofocus />
            <p class="hint">Ye naam aapke contacts ko dikhega.</p>
            <button class="btn-primary" [disabled]="busy() || !name.trim()">Aage badhein</button>
          </form>
        }

        @if (error()) { <div class="error">{{ error() }}</div> }
        <p class="lock"><svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 0 1 6 0v3H9z"/></svg>
          Chats are AES-256 encrypted and deleted after 24 hours</p>
        @if (!isApp && apkAvailable()) {
          <a class="apk-btn" [href]="api.base + '/download/LocalChat.apk'" download>
            <svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M17.6 9.48l1.84-3.18a.4.4 0 0 0-.69-.4l-1.86 3.22a11.4 11.4 0 0 0-9.78 0L5.25 5.9a.4.4 0 0 0-.69.4L6.4 9.48A10.8 10.8 0 0 0 1 18h22a10.8 10.8 0 0 0-5.4-8.52zM7 15.25a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5zm10 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5z"/></svg>
            Download Android app (APK)
          </a>
        }
      </div>
    </div>
  `,
})
export class Login {
  readonly api = inject(Api);
  readonly loggedIn = output<void>();
  readonly isApp = IS_APP;
  apkAvailable = signal(false);
  serverUrl = this.api.server() || '';

  step = signal<'server' | 'phone' | 'otp' | 'name'>(IS_APP && !this.api.server() ? 'server' : 'phone');

  constructor() {
    // show the APK button only if the server has an APK to offer
    if (!IS_APP)
      fetch(this.api.base + '/api/config')
        .then((r) => r.json())
        .then((c) => this.apkAvailable.set(!!c.apkAvailable))
        .catch(() => {});
  }

  editServer() {
    this.serverUrl = this.api.server();
    this.error.set('');
    this.step.set('server');
  }

  saveServer() {
    return this.run(async () => {
      await this.api.testServer(this.serverUrl);
      this.api.setServer(this.serverUrl);
      this.step.set('phone');
    });
  }
  busy = signal(false);
  error = signal('');
  devOtp = signal('');
  shownPhone = signal('');
  phone = '';
  code = '';
  name = '';

  private async run(fn: () => Promise<void>) {
    this.error.set('');
    this.busy.set(true);
    try {
      await fn();
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  sendOtp() {
    return this.run(async () => {
      const r = await this.api.requestOtp(this.phone);
      this.shownPhone.set(r.phone);
      this.devOtp.set(r.devOtp || '');
      this.code = '';
      this.step.set('otp');
    });
  }

  verify() {
    return this.run(async () => {
      const r = await this.api.verifyOtp(this.phone, this.code);
      this.api.setToken(r.token);
      if (r.isNew || !r.user.name) this.step.set('name');
      else this.loggedIn.emit();
    });
  }

  saveName() {
    return this.run(async () => {
      await this.api.updateMe({ name: this.name.trim() });
      this.loggedIn.emit();
    });
  }
}
