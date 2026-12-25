import { Injectable, computed, inject, signal } from '@angular/core';
import { io, Socket } from 'socket.io-client';
import { Api, Conversation, Message, User } from './api';
import { LocalDb, LocalMessage } from './local-db';

const DAY = 24 * 3600 * 1000;
const TTL_KEY = 'lc_ttl';

@Injectable({ providedIn: 'root' })
export class ChatStore {
  private api = inject(Api);
  private local = inject(LocalDb);
  private socket?: Socket;
  private typingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private fileUrls = new Map<string, Promise<string>>();
  private boot = '';
  private nextLocalId = -1;

  readonly me = signal<User | null>(null);
  readonly conversations = signal<Conversation[]>([]);
  readonly contacts = signal<User[]>([]);
  readonly activeId = signal<number | null>(null);
  readonly messages = signal<Record<number, Message[]>>({});
  readonly hasMore = signal<Record<number, boolean>>({});
  readonly typing = signal<Set<number>>(new Set());
  readonly connected = signal(false);
  /** messages disappear this long after being sent (0 = never) */
  readonly ttlMs = signal(Number(localStorage.getItem(TTL_KEY) ?? DAY));
  /** chats are also kept (encrypted) on this device */
  readonly savesLocally = this.local.supported;
  private purgeTimer?: ReturnType<typeof setInterval>;

  readonly active = computed(() => this.conversations().find((c) => c.id === this.activeId()) || null);
  readonly activeMessages = computed(() => {
    const id = this.activeId();
    return id ? this.messages()[id] || [] : [];
  });

  constructor() {
    // messages that arrived while the tab was hidden become "read" once the user comes back
    document.addEventListener('visibilitychange', () => {
      const id = this.activeId();
      if (document.visibilityState === 'visible' && id) this.markRead(id);
    });
  }

  async start() {
    const me = await this.api.me();
    this.me.set(me);
    this.local.setOwner(me.phone);
    const [convs, users, cfg] = await Promise.all([this.api.conversations(), this.api.users(), this.api.config()]);
    this.boot = cfg.bootId;
    this.ttlMs.set(cfg.messageTtlMs);
    localStorage.setItem(TTL_KEY, String(cfg.messageTtlMs));
    await this.purgeLocal();
    this.contacts.set(users);
    this.conversations.set(await this.withLocalChats(convs.map((c) => this.tagConv(c))));
    this.connectSocket();
    // drop expired messages from the screen (and this device) even between server cleanups
    clearInterval(this.purgeTimer);
    if (cfg.messageTtlMs) this.purgeTimer = setInterval(() => this.dropOlderThan(Date.now() - cfg.messageTtlMs), 30_000);
  }

  stop() {
    clearInterval(this.purgeTimer);
    this.socket?.disconnect();
    this.socket = undefined;
    this.me.set(null);
    this.conversations.set([]);
    this.contacts.set([]);
    this.messages.set({});
    this.activeId.set(null);
    this.fileUrls.clear();
  }

  // ---------- local (on-device) copy ----------
  /** give server messages a key that stays unique across server restarts */
  private tag(m: Message): LocalMessage {
    return m.key ? (m as LocalMessage) : { ...m, boot: this.boot, key: `${this.boot}:${m.id}` };
  }
  private tagConv(c: Conversation): Conversation {
    return c.lastMessage ? { ...c, lastMessage: this.tag(c.lastMessage) } : c;
  }

  private cutoff() {
    const ttl = this.ttlMs();
    return ttl ? Date.now() - ttl : 0;
  }

  private async purgeLocal() {
    const cut = this.cutoff();
    if (cut) await this.local.purge(cut).catch(() => {});
  }

  /** chats kept on this phone that the server no longer knows (e.g. after a server restart) */
  private async withLocalChats(convs: Conversation[]): Promise<Conversation[]> {
    const saved = await this.local.getChats().catch(() => []);
    const known = new Set(convs.map((c) => c.other.phone));
    const cut = this.cutoff();
    const merged = convs.map((c) => {
      const s = saved.find((x) => x.phone === c.other.phone);
      // keep the name I saved and the last message if the server lost them
      const other = s && !c.other.savedName && s.other.savedName ? { ...c.other, savedName: s.other.savedName } : c.other;
      const last = c.lastMessage || (s?.lastMessage && s.lastMessage.createdAt >= cut ? s.lastMessage : null);
      return { ...c, other, lastMessage: last, updatedAt: Math.max(c.updatedAt, last?.createdAt || 0) };
    });
    for (const s of saved) {
      if (known.has(s.phone)) continue;
      const last = s.lastMessage && s.lastMessage.createdAt >= cut ? s.lastMessage : null;
      merged.push({
        id: this.nextLocalId--,
        other: { ...s.other, online: false },
        lastMessage: last,
        unread: 0,
        updatedAt: last?.createdAt || s.updatedAt,
      });
    }
    return merged.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private saveChat(convId: number) {
    const c = this.conversations().find((x) => x.id === convId);
    if (!c) return;
    this.local
      .putChat({ phone: c.other.phone, other: c.other, updatedAt: c.updatedAt, lastMessage: c.lastMessage ? this.tag(c.lastMessage) : null })
      .catch(() => {});
  }

  private saveMessages(convId: number, list: Message[]) {
    const c = this.conversations().find((x) => x.id === convId);
    if (c && list.length) this.local.putMessages(c.other.phone, list.map((m) => this.tag(m))).catch(() => {});
  }

  /** remove messages created before `cutoff` from the screen and from this device */
  private dropOlderThan(cutoff: number) {
    this.local.purge(cutoff).catch(() => {});
    let changed = false;
    const all = this.messages();
    const next: Record<number, Message[]> = {};
    for (const [id, list] of Object.entries(all)) {
      const keep = list.filter((m) => m.createdAt >= cutoff);
      if (keep.length !== list.length) changed = true;
      next[+id] = keep;
    }
    if (changed) this.messages.set(next);
    if (this.conversations().some((c) => c.lastMessage && c.lastMessage.createdAt < cutoff)) {
      this.conversations.update((l) =>
        l.map((c) => {
          if (!c.lastMessage || c.lastMessage.createdAt >= cutoff) return c;
          const rest = next[c.id];
          const last = rest?.length ? rest[rest.length - 1] : null;
          return { ...c, lastMessage: last, unread: rest ? rest.filter((m) => m.senderId !== this.me()?.id && !m.readAt).length : 0 };
        })
      );
      for (const c of this.conversations()) this.saveChat(c.id);
    }
  }

  // ---------- realtime ----------
  private connectSocket() {
    this.socket?.disconnect();
    const s = io(this.api.base || undefined, { auth: { token: this.api.token() } });
    this.socket = s;
    s.on('connect', () => this.connected.set(true));
    s.on('disconnect', () => this.connected.set(false));
    s.on('connect_error', (e) => {
      if (e.message === 'Unauthorized') this.api.setToken(null);
    });

    s.on('message:new', (m: Message) => this.onMessage(m));
    s.on('messages:expired', ({ before }: { before: number }) => this.dropOlderThan(before));
    s.on('message:read', ({ conversationId, readAt }: { conversationId: number; readAt: number }) =>
      this.patchMine(conversationId, (m) => (m.readAt ? m : { ...m, readAt, deliveredAt: m.deliveredAt ?? readAt }))
    );
    s.on('message:delivered', ({ conversationId, deliveredAt }: { conversationId: number; deliveredAt: number }) =>
      this.patchMine(conversationId, (m) => (m.deliveredAt ? m : { ...m, deliveredAt }))
    );
    s.on('presence', (p: { userId: number; online: boolean; lastSeen?: number }) =>
      this.patchUser(p.userId, { online: p.online, ...(p.lastSeen ? { lastSeen: p.lastSeen } : {}) })
    );
    s.on('user:new', (u: User) => {
      if (u.id === this.me()?.id) return;
      // a number I had added just joined -> mark registered (keep the name I saved)
      if (this.contacts().some((c) => c.id === u.id) || this.conversations().some((c) => c.other.id === u.id))
        this.patchUser(u.id, { registered: true, name: u.name, about: u.about, online: u.online, lastSeen: u.lastSeen });
      else this.contacts.update((l) => [...l, u]);
    });
    s.on('user:updated', (u: User) => {
      if (u.id === this.me()?.id) this.me.set(u);
      else this.patchUser(u.id, { name: u.name, about: u.about });
    });
    s.on('typing', ({ conversationId, typing }: { conversationId: number; typing: boolean }) => {
      clearTimeout(this.typingTimers.get(conversationId));
      this.setTyping(conversationId, typing);
      if (typing) this.typingTimers.set(conversationId, setTimeout(() => this.setTyping(conversationId, false), 4000));
    });
  }

  private setTyping(id: number, on: boolean) {
    this.typing.update((set) => {
      const n = new Set(set);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  }

  private onMessage(raw: Message) {
    const m = this.tag(raw);
    const mine = m.senderId === this.me()?.id;
    // append to loaded thread (dedupe)
    this.messages.update((all) => {
      const list = all[m.conversationId];
      if (!list) return all;
      const i = list.findIndex((x) => x.key === m.key);
      const next = i >= 0 ? list.map((x) => (x.key === m.key ? m : x)) : [...list, m];
      return { ...all, [m.conversationId]: next };
    });
    if (!mine) this.setTyping(m.conversationId, false);

    const isActive = this.activeId() === m.conversationId && document.visibilityState === 'visible';
    const exists = this.conversations().some((c) => c.id === m.conversationId);
    if (!exists) {
      // new chat from someone: reload the list from the server, then store the message
      this.api.conversations().then(async (c) => {
        this.conversations.set(await this.withLocalChats(c.map((x) => this.tagConv(x))));
        this.saveMessages(m.conversationId, [m]);
        this.saveChat(m.conversationId);
        this.prefetchFile(m);
      });
      return;
    }
    this.conversations.update((list) =>
      list
        .map((c) =>
          c.id === m.conversationId
            ? { ...c, lastMessage: m, updatedAt: m.createdAt, unread: !mine && !isActive ? c.unread + 1 : c.unread }
            : c
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
    );
    this.saveMessages(m.conversationId, [m]);
    this.saveChat(m.conversationId);
    this.prefetchFile(m);
    if (!mine && isActive) this.markRead(m.conversationId);
  }

  private patchMine(convId: number, fn: (m: Message) => Message) {
    const me = this.me()?.id;
    this.messages.update((all) =>
      all[convId] ? { ...all, [convId]: all[convId].map((m) => (m.senderId === me ? fn(m) : m)) } : all
    );
    this.conversations.update((l) =>
      l.map((c) => (c.id === convId && c.lastMessage && c.lastMessage.senderId === me ? { ...c, lastMessage: fn(c.lastMessage) } : c))
    );
    // keep ticks on this device up to date
    this.saveMessages(convId, (this.messages()[convId] || []).filter((m) => m.senderId === me));
    this.saveChat(convId);
  }

  private patchUser(id: number, patch: Partial<User>) {
    this.contacts.update((l) => l.map((u) => (u.id === id ? { ...u, ...patch } : u)));
    this.conversations.update((l) => l.map((c) => (c.other.id === id ? { ...c, other: { ...c.other, ...patch } } : c)));
  }

  // ---------- opening chats ----------
  async open(convId: number) {
    // a chat that only exists on this phone (server was restarted): re-create it on the server first
    if (convId < 0) {
      const pseudo = this.conversations().find((c) => c.id === convId);
      if (!pseudo) return;
      const p = pseudo.other;
      const conv = p.savedName
        ? await this.api.addContact(p.phone, p.savedName).then((u) => this.api.openConversation({ userId: u.id }))
        : await this.api.openConversation({ phone: p.phone });
      const real = this.tagConv({ ...conv, lastMessage: conv.lastMessage || pseudo.lastMessage, updatedAt: Math.max(conv.updatedAt, pseudo.updatedAt) });
      this.conversations.update((l) => [real, ...l.filter((c) => c.id !== convId && c.id !== real.id)].sort((a, b) => b.updatedAt - a.updatedAt));
      convId = real.id;
    }
    this.activeId.set(convId);
    if (!this.messages()[convId]) {
      const conv = this.conversations().find((c) => c.id === convId)!;
      const [server, saved] = await Promise.all([this.api.messages(convId), this.local.getMessages(conv.other.phone).catch(() => [])]);
      const tagged = server.map((m) => this.tag(m));
      const byKey = new Map<string, Message>();
      for (const m of saved) byKey.set(m.key, m);
      for (const m of tagged) byKey.set(m.key!, m); // server copy wins (fresh ticks)
      const cut = this.cutoff();
      const list = [...byKey.values()].filter((m) => !cut || m.createdAt >= cut).sort((a, b) => a.createdAt - b.createdAt);
      this.messages.update((all) => ({ ...all, [convId]: list }));
      this.hasMore.update((h) => ({ ...h, [convId]: server.length === 50 }));
      this.saveMessages(convId, tagged);
      this.saveChat(convId);
      tagged.forEach((m) => this.prefetchFile(m));
    }
    this.markRead(convId);
  }

  async loadOlder(convId: number) {
    const list = this.messages()[convId];
    const oldest = list?.filter((m) => m.boot === this.boot).reduce((a, m) => Math.min(a, m.id), Infinity);
    if (!list?.length || !this.hasMore()[convId] || !isFinite(oldest!)) return;
    const older = (await this.api.messages(convId, oldest)).map((m) => this.tag(m));
    const have = new Set(list.map((m) => m.key));
    const add = older.filter((m) => !have.has(m.key));
    this.messages.update((all) => ({ ...all, [convId]: [...add, ...all[convId]].sort((a, b) => a.createdAt - b.createdAt) }));
    this.hasMore.update((h) => ({ ...h, [convId]: older.length === 50 }));
    this.saveMessages(convId, add);
  }

  markRead(convId: number) {
    const c = this.conversations().find((x) => x.id === convId);
    if (!c || c.unread === 0 || convId < 0) return;
    this.conversations.update((l) => l.map((x) => (x.id === convId ? { ...x, unread: 0 } : x)));
    this.api.markRead(convId).catch(() => {});
  }

  /** Save a number as contact (registered or not) and open the chat with it */
  async addContactAndChat(phone: string, name: string) {
    const u = await this.api.addContact(phone, name);
    this.contacts.update((l) => {
      const rest = l.filter((x) => x.id !== u.id);
      const label = (x: User) => (x.savedName || x.name || x.phone).toLowerCase();
      return [...rest, u].sort((a, b) => label(a).localeCompare(label(b)));
    });
    // replace a phone-only copy of this chat, if any
    this.conversations.update((l) =>
      l.map((c) => (c.other.phone === u.phone ? { ...c, other: { ...c.other, savedName: u.savedName } } : c))
    );
    return this.startChat({ userId: u.id });
  }

  async startChat(data: { userId?: number; phone?: string }) {
    const conv = this.tagConv(await this.api.openConversation(data));
    const pseudo = this.conversations().find((c) => c.id < 0 && c.other.phone === conv.other.phone);
    this.conversations.update((l) => {
      const rest = l.filter((c) => c.id !== conv.id && c !== pseudo);
      return [{ ...conv, lastMessage: conv.lastMessage || pseudo?.lastMessage || null }, ...rest];
    });
    await this.open(conv.id);
    return conv;
  }

  async send(text: string) {
    const id = this.activeId();
    if (!id || !text.trim()) return;
    const m = await this.api.send(id, text.trim());
    this.onMessage(m);
  }

  async sendFile(file: File, caption = '') {
    const id = this.activeId();
    if (!id) return;
    const m = this.tag(await this.api.sendFile(id, file, caption));
    // keep my own file on this device right away
    if (m.file) this.local.putFile(`${m.boot}:${m.file.id}`, m.createdAt, file).catch(() => {});
    this.onMessage(m);
  }

  emitTyping(typing: boolean) {
    const id = this.activeId();
    if (id && id > 0) this.socket?.emit('typing', { conversationId: id, typing });
  }

  async updateProfile(data: { name?: string; about?: string }) {
    this.me.set(await this.api.updateMe(data));
  }

  // ---------- files ----------
  /** Open a shared file: from this device's encrypted copy if we have it, otherwise from the server (and keep a copy). */
  fileUrl(m: Message): Promise<string> {
    const f = m.file!;
    const key = `${m.boot || this.boot}:${f.id}`;
    if (!this.fileUrls.has(key)) {
      const p = (async () => {
        const saved = await this.local.getFile(key, f.mime).catch(() => null);
        if (saved) return URL.createObjectURL(saved);
        if ((m.boot || this.boot) !== this.boot) throw new Error('This file is no longer available');
        const blob = await this.api.fileBlob(f.id);
        this.local.putFile(key, m.createdAt, blob).catch(() => {});
        return URL.createObjectURL(blob);
      })();
      p.catch(() => this.fileUrls.delete(key));
      this.fileUrls.set(key, p);
    }
    return this.fileUrls.get(key)!;
  }

  /** download shared files in the background so they stay on the phone even if the server restarts */
  private prefetchFile(m: Message) {
    if (m.file && this.local.supported) this.fileUrl(m).catch(() => {});
  }
}
