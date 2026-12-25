import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

export interface User {
  id: number;
  phone: string;
  name: string;
  about: string;
  lastSeen: number | null;
  online: boolean;
  /** false = number was added as a contact but the person has not logged in yet */
  registered: boolean;
  /** name I saved for this contact ('' if none) */
  savedName: string;
}
export interface FileInfo {
  id: number;
  name: string;
  mime: string;
  size: number;
}
export interface Message {
  id: number;
  conversationId: number;
  senderId: number;
  text: string | null;
  file: FileInfo | null;
  createdAt: number;
  deliveredAt: number | null;
  readAt: number | null;
  /** set by the app: server run id + message id (unique across server restarts) */
  key?: string;
  boot?: string;
}
export interface Conversation {
  id: number;
  other: User;
  lastMessage: Message | null;
  unread: number;
  updatedAt: number;
}

/** true inside the Android app (Capacitor) */
export const IS_APP = !!(globalThis as any).Capacitor?.isNativePlatform?.();

// Web: in dev (ng serve on :4200) the API runs on :3000; otherwise the Node server serves the app itself (same origin).
// Android app: the user enters the PC server address once (e.g. http://192.168.10.62:3000).
const WEB_DEFAULT = location.port === '4200' ? `${location.protocol}//${location.hostname}:3000` : '';
const TOKEN_KEY = 'lc_token';
const SERVER_KEY = 'lc_server';

/** "192.168.1.5:3000" -> "http://192.168.1.5:3000" (no trailing slash) */
export function normalizeServerUrl(raw: string): string {
  let s = raw.trim().replace(/\/+$/, '');
  if (s && !/^https?:\/\//i.test(s)) s = 'http://' + s;
  if (s && !/:\d+$/.test(s.replace(/^https?:\/\//i, '')) && !/^https:/i.test(s)) s += ':3000';
  return s;
}

@Injectable({ providedIn: 'root' })
export class Api {
  private http = inject(HttpClient);
  readonly token = signal<string | null>(localStorage.getItem(TOKEN_KEY));
  /** server address; '' on the web means "same origin" */
  readonly server = signal<string>(localStorage.getItem(SERVER_KEY) || (IS_APP ? '' : WEB_DEFAULT));

  get base() {
    return this.server();
  }

  setServer(url: string) {
    const s = normalizeServerUrl(url);
    localStorage.setItem(SERVER_KEY, s);
    this.server.set(s);
  }

  /** check that a LocalChat server answers at this address */
  async testServer(url: string): Promise<void> {
    const s = normalizeServerUrl(url);
    try {
      const r = await fetch(s + '/api/config', { signal: AbortSignal.timeout(6000) });
      if (!r.ok || !('messageTtlMs' in (await r.json()))) throw new Error();
    } catch {
      throw new Error(`No LocalChat server found at ${s}. Check the address and that the phone is on the same Wi-Fi as the PC`);
    }
  }

  setToken(t: string | null) {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
    this.token.set(t);
  }

  private headers() {
    const t = this.token();
    return t ? new HttpHeaders({ Authorization: 'Bearer ' + t }) : new HttpHeaders();
  }

  /** readable English message when the server did not send one */
  static describe(status: number): string {
    if (status === 0) return 'Cannot connect to the server. Please check that it is running';
    if (status === 404) return 'This action is not available on the server (404). Please restart the server and try again';
    if (status === 413) return 'File is too large (max 25 MB)';
    if (status >= 500) return 'Something went wrong on the server. Please try again';
    return `Request failed (error ${status}). Please try again`;
  }

  private async call<T>(method: string, url: string, body?: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.request<T>(method, this.base + '/api' + url, { body, headers: this.headers() })
      );
    } catch (e) {
      if (e instanceof HttpErrorResponse) {
        if (e.status === 401 && this.token()) this.setToken(null);
        throw new Error(e.error?.error || Api.describe(e.status));
      }
      throw e;
    }
  }

  requestOtp(phone: string) {
    return this.call<{ ok: boolean; phone: string; devOtp?: string }>('POST', '/auth/request-otp', { phone });
  }
  verifyOtp(phone: string, code: string) {
    return this.call<{ token: string; user: User; isNew: boolean }>('POST', '/auth/verify-otp', { phone, code });
  }
  me() { return this.call<User>('GET', '/me'); }
  config() { return this.call<{ messageTtlMs: number; bootId: string }>('GET', '/config'); }
  updateMe(data: { name?: string; about?: string }) { return this.call<User>('PUT', '/me', data); }
  users() { return this.call<User[]>('GET', '/users'); }
  addContact(phone: string, name: string) { return this.call<User>('POST', '/contacts', { phone, name }); }
  conversations() { return this.call<Conversation[]>('GET', '/conversations'); }
  openConversation(data: { userId?: number; phone?: string }) { return this.call<Conversation>('POST', '/conversations', data); }
  messages(convId: number, before?: number) {
    return this.call<Message[]>('GET', `/conversations/${convId}/messages${before ? '?before=' + before : ''}`);
  }
  send(convId: number, text: string) { return this.call<Message>('POST', `/conversations/${convId}/messages`, { text }); }
  markRead(convId: number) { return this.call<{ ok: boolean }>('POST', `/conversations/${convId}/read`); }

  sendFile(convId: number, file: File, text = '') {
    const fd = new FormData();
    fd.append('file', file);
    if (text) fd.append('text', text);
    return this.call<Message>('POST', `/conversations/${convId}/files`, fd);
  }

  async fileBlob(id: number): Promise<Blob> {
    return firstValueFrom(this.http.get(this.base + '/api/files/' + id, { headers: this.headers(), responseType: 'blob' }));
  }
}
