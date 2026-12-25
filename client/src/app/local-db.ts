import { Injectable } from '@angular/core';
import { Message, User } from './api';

/**
 * Encrypted chat storage on this device (IndexedDB inside the app / browser).
 *
 * - Every record is AES-256-GCM encrypted with a device key created by WebCrypto.
 *   The key is stored as a *non-extractable* CryptoKey, so it can be used but never read out.
 * - Data is grouped by the logged-in phone number, so two people sharing a device don't see each other's chats.
 * - Messages and files older than the message lifetime (24 h) are deleted by purge().
 *
 * WebCrypto needs a secure context (the Android app, or http://localhost). If it is not available
 * (e.g. a browser opening http://192.168.x.x) the local copy is simply switched off.
 */

export interface LocalMessage extends Message {
  /** server run id + message id, unique across server restarts */
  key: string;
  boot: string;
}
export interface LocalChat {
  phone: string; // other person's phone, e.g. +9198...
  other: User;
  updatedAt: number;
  lastMessage: LocalMessage | null;
}

const DB_NAME = 'localchat-secure';
const DB_VERSION = 1;

@Injectable({ providedIn: 'root' })
export class LocalDb {
  readonly supported = typeof indexedDB !== 'undefined' && !!globalThis.crypto?.subtle;
  private dbp?: Promise<IDBDatabase>;
  private keyp?: Promise<CryptoKey>;
  private ns = '';

  /** Select whose data we read/write (the logged-in phone number) */
  setOwner(phone: string) {
    this.ns = phone.replace(/\D/g, '');
  }

  // ---------- low level ----------
  private db(): Promise<IDBDatabase> {
    this.dbp ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('keys');
        const msgs = db.createObjectStore('msgs', { keyPath: 'k' });
        msgs.createIndex('chat', 'chat');
        msgs.createIndex('created', 'created');
        const chats = db.createObjectStore('chats', { keyPath: 'k' });
        chats.createIndex('ns', 'ns');
        const files = db.createObjectStore('files', { keyPath: 'k' });
        files.createIndex('created', 'created');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbp;
  }

  private tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
    return this.db().then(
      (db) =>
        new Promise<T>((resolve, reject) => {
          const t = db.transaction(store, mode);
          const r = fn(t.objectStore(store));
          t.oncomplete = () => resolve(r ? (r.result as T) : (undefined as T));
          t.onerror = () => reject(t.error);
        })
    );
  }

  private key(): Promise<CryptoKey> {
    this.keyp ??= (async () => {
      const existing = await this.tx<CryptoKey | undefined>('keys', 'readonly', (s) => s.get('master'));
      if (existing) return existing;
      const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await this.tx('keys', 'readwrite', (s) => s.put(k, 'master'));
      return k;
    })();
    return this.keyp;
  }

  private async seal(value: unknown): Promise<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = value instanceof ArrayBuffer ? value : new TextEncoder().encode(JSON.stringify(value));
    return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(), bytes) };
  }

  private async openRaw(rec: { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }): Promise<ArrayBuffer> {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, await this.key(), rec.data);
  }

  private async open<T>(rec: { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await this.openRaw(rec)));
  }

  private chatId(phone: string) {
    return `${this.ns}|${phone.replace(/\D/g, '')}`;
  }

  // ---------- messages ----------
  async putMessages(otherPhone: string, list: LocalMessage[]) {
    if (!this.supported || !this.ns || !list.length) return;
    const chat = this.chatId(otherPhone);
    const recs = await Promise.all(
      list.map(async (m) => ({ k: `${chat}|${m.key}`, chat, created: m.createdAt, ...(await this.seal(m)) }))
    );
    await this.tx('msgs', 'readwrite', (s) => void recs.forEach((r) => s.put(r)));
  }

  async getMessages(otherPhone: string): Promise<LocalMessage[]> {
    if (!this.supported || !this.ns) return [];
    const recs = await this.tx<any[]>('msgs', 'readonly', (s) => s.index('chat').getAll(this.chatId(otherPhone)));
    const out = await Promise.all(recs.map((r) => this.open<LocalMessage>(r).catch(() => null)));
    return (out.filter(Boolean) as LocalMessage[]).sort((a, b) => a.createdAt - b.createdAt);
  }

  // ---------- chat list ----------
  async putChat(c: LocalChat) {
    if (!this.supported || !this.ns) return;
    const rec = { k: this.chatId(c.phone), ns: this.ns, ...(await this.seal(c)) };
    await this.tx('chats', 'readwrite', (s) => s.put(rec));
  }

  async getChats(): Promise<LocalChat[]> {
    if (!this.supported || !this.ns) return [];
    const recs = await this.tx<any[]>('chats', 'readonly', (s) => s.index('ns').getAll(this.ns));
    const out = await Promise.all(recs.map((r) => this.open<LocalChat>(r).catch(() => null)));
    return out.filter(Boolean) as LocalChat[];
  }

  // ---------- files ----------
  async putFile(fileKey: string, createdAt: number, blob: Blob) {
    if (!this.supported || !this.ns) return;
    const rec = { k: `${this.ns}|${fileKey}`, created: createdAt, mime: '', ...(await this.seal(await blob.arrayBuffer())) };
    await this.tx('files', 'readwrite', (s) => s.put(rec));
  }

  async getFile(fileKey: string, mime: string): Promise<Blob | null> {
    if (!this.supported || !this.ns) return null;
    const rec = await this.tx<any>('files', 'readonly', (s) => s.get(`${this.ns}|${fileKey}`));
    if (!rec) return null;
    try {
      return new Blob([await this.openRaw(rec)], { type: mime });
    } catch {
      return null;
    }
  }

  // ---------- 24h cleanup ----------
  /** Delete every message and file created before `cutoff` (all users on this device). */
  async purge(cutoff: number) {
    if (!this.supported) return;
    const range = IDBKeyRange.upperBound(cutoff, true);
    for (const store of ['msgs', 'files']) {
      await this.tx(store, 'readwrite', (s) => {
        const req = s.index('created').openKeyCursor(range);
        req.onsuccess = () => {
          const cur = req.result;
          if (cur) {
            s.delete(cur.primaryKey);
            cur.continue();
          }
        };
      });
    }
  }
}
