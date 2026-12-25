import { Component, ElementRef, computed, effect, inject, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatStore } from './chat-store';
import { Conversation, FileInfo, IS_APP, Message, User } from './api';

type Item = { kind: 'day'; label: string; key: string } | { kind: 'msg'; m: Message; key: string; first: boolean };

const EMOJIS = '😀 😂 😊 😍 😘 😎 🤔 😅 😢 😭 😡 👍 👎 🙏 👏 🙌 💪 🎉 ❤️ 🔥 ✅ ❌ 💯 🤝 👋 ☕ 📎 📄 📷 ⭐'.split(' ');

@Component({
  selector: 'app-chat',
  imports: [FormsModule],
  templateUrl: './chat.html',
})
export class Chat {
  readonly store = inject(ChatStore);
  readonly logout = output<void>();
  readonly emojis = EMOJIS;

  panel = signal<'chats' | 'contacts' | 'profile'>('chats');
  search = signal('');
  contactSearch = signal('');
  draft = '';
  showEmoji = signal(false);
  sending = signal(false);
  error = signal('');
  addForm = signal(false);
  addPhone = '';
  addName = '';
  adding = signal(false);
  inviteCopied = signal(false);
  profileName = '';
  profileAbout = '';
  viewer = signal<string | null>(null);
  imageUrls = signal<Record<string, string>>({});
  private imgRequested = new Set<string>();

  private scroller = viewChild<ElementRef<HTMLDivElement>>('scroller');
  private fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private typingTimer?: ReturnType<typeof setTimeout>;
  private isTyping = false;
  private lastCount = 0;
  private lastConv: number | null = null;
  private loadingOlder = false;

  filteredConvs = computed(() => {
    const q = this.search().trim();
    const list = this.store.conversations();
    return q ? list.filter((c) => this.matches(c.other, q)) : list;
  });

  filteredContacts = computed(() => {
    const q = this.contactSearch().trim();
    const list = this.store.contacts();
    return q ? list.filter((u) => this.matches(u, q)) : list;
  });

  /** typed text is a full mobile number that is not in my chats -> offer "add" */
  chatCandidate = computed(() => this.candidate(this.search(), this.store.conversations().map((c) => c.other)));
  /** typed text is a full mobile number that is not in my contacts -> offer "add" */
  contactCandidate = computed(() => this.candidate(this.contactSearch(), this.store.contacts()));

  private matches(u: User, q: string) {
    const text = (u.savedName + ' ' + u.name + ' ' + u.phone).toLowerCase();
    const digits = q.replace(/\D/g, '');
    return text.includes(q.toLowerCase()) || (digits.length >= 3 && u.phone.replace(/\D/g, '').includes(digits));
  }

  private candidate(q: string, existing: User[]): string | null {
    const p = this.normPhone(q);
    if (!p || p === this.normPhone(this.store.me()?.phone || '')) return null;
    return existing.some((u) => u.phone.replace(/\D/g, '') === p) ? null : '+' + p;
  }

  /** same rule as the server: digits only, 10 digits -> India (+91) */
  normPhone(raw: string): string | null {
    let p = (raw || '').replace(/\D/g, '');
    if (!/^[+\d\s()-]+$/.test(raw.trim())) return null;
    if (p.length === 10) p = '91' + p;
    return p.length >= 11 && p.length <= 15 ? p : null;
  }

  items = computed<Item[]>(() => {
    const out: Item[] = [];
    let lastDay = '';
    let lastSender = -1;
    for (const m of this.store.activeMessages()) {
      const d = new Date(m.createdAt).toDateString();
      if (d !== lastDay) {
        out.push({ kind: 'day', label: this.dayLabel(m.createdAt), key: 'd' + d });
        lastDay = d;
        lastSender = -1;
      }
      out.push({ kind: 'msg', m, key: 'm' + (m.key || m.id), first: m.senderId !== lastSender });
      lastSender = m.senderId;
    }
    return out;
  });

  constructor() {
    // Android back button: close chat / panel first, then leave the app in the background
    if (IS_APP)
      import('@capacitor/app').then(({ App }) =>
        App.addListener('backButton', () => {
          if (this.viewer()) this.viewer.set(null);
          else if (this.store.activeId()) this.back();
          else if (this.panel() !== 'chats') this.panel.set('chats');
          else App.minimizeApp();
        })
      );

    // auto-scroll to the newest message
    effect(() => {
      const msgs = this.store.activeMessages();
      const conv = this.store.activeId();
      untracked(() => {
        const el = this.scroller()?.nativeElement;
        const switched = conv !== this.lastConv;
        const grew = msgs.length > this.lastCount;
        const lastMine = msgs.at(-1)?.senderId === this.store.me()?.id;
        this.lastConv = conv;
        this.lastCount = msgs.length;
        if (this.loadingOlder) return;
        const nearBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 150 : true;
        if (switched || (grew && (nearBottom || lastMine))) setTimeout(() => this.scrollBottom(), 0);
      });
    });
  }

  scrollBottom() {
    const el = this.scroller()?.nativeElement;
    if (el) el.scrollTop = el.scrollHeight;
  }

  async onScroll() {
    const el = this.scroller()?.nativeElement;
    const id = this.store.activeId();
    if (!el || !id || el.scrollTop > 40 || this.loadingOlder || !this.store.hasMore()[id]) return;
    this.loadingOlder = true;
    const prevHeight = el.scrollHeight;
    await this.store.loadOlder(id);
    setTimeout(() => {
      el.scrollTop = el.scrollHeight - prevHeight;
      this.loadingOlder = false;
    });
  }

  // ---------- actions ----------
  async openConv(c: Conversation) {
    this.error.set('');
    this.showEmoji.set(false);
    await this.store.open(c.id);
  }

  async chatWith(u: User) {
    await this.guard(() => this.store.startChat({ userId: u.id }));
    this.panel.set('chats');
  }

  /** open the "add contact" form, optionally with a number already filled in */
  openAdd(phone = '') {
    this.addPhone = phone;
    this.addName = '';
    this.addForm.set(true);
    this.panel.set('contacts');
  }

  async saveContact() {
    if (!this.addPhone.trim() || this.adding()) return;
    this.adding.set(true);
    const ok = await this.guard(() => this.store.addContactAndChat(this.addPhone, this.addName));
    this.adding.set(false);
    if (ok) {
      this.addForm.set(false);
      this.addPhone = this.addName = '';
      this.contactSearch.set('');
      this.search.set('');
      this.panel.set('chats');
    }
  }

  async copyInvite() {
    const link = location.origin;
    const text = `LocalChat par mujhse chat karein: ${link} (apne mobile number se login karein)`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // clipboard needs https/localhost; fallback for LAN http
      const t = document.createElement('textarea');
      t.value = text;
      document.body.appendChild(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    this.inviteCopied.set(true);
    setTimeout(() => this.inviteCopied.set(false), 2500);
  }

  back() {
    this.store.activeId.set(null);
  }

  async send() {
    const text = this.draft.trim();
    if (!text || this.sending()) return;
    this.draft = '';
    this.showEmoji.set(false);
    this.stopTyping();
    this.sending.set(true);
    const ok = await this.guard(() => this.store.send(text));
    if (!ok) this.draft = text;
    this.sending.set(false);
  }

  onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      this.send();
    }
  }

  onDraftInput() {
    if (!this.isTyping) {
      this.isTyping = true;
      this.store.emitTyping(true);
    }
    clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => this.stopTyping(), 1500);
  }

  private stopTyping() {
    clearTimeout(this.typingTimer);
    if (this.isTyping) {
      this.isTyping = false;
      this.store.emitTyping(false);
    }
  }

  addEmoji(e: string) {
    this.draft += e;
  }

  pickFile() {
    this.fileInput()?.nativeElement.click();
  }

  async onFile(ev: Event) {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      this.error.set('File is too large (max 25 MB)');
      return;
    }
    const caption = this.draft.trim();
    this.draft = '';
    this.sending.set(true);
    await this.guard(() => this.store.sendFile(file, caption));
    this.sending.set(false);
  }

  openProfile() {
    const me = this.store.me();
    this.profileName = me?.name || '';
    this.profileAbout = me?.about || '';
    this.panel.set('profile');
  }

  async saveProfile() {
    const ok = await this.guard(() => this.store.updateProfile({ name: this.profileName, about: this.profileAbout }));
    if (ok) this.panel.set('chats');
  }

  private async guard(fn: () => Promise<unknown>): Promise<boolean> {
    this.error.set('');
    try {
      await fn();
      return true;
    } catch (e) {
      this.error.set((e as Error).message);
      setTimeout(() => this.error.set(''), 4000);
      return false;
    }
  }

  // ---------- files ----------
  isImage(f: FileInfo) {
    return f.mime.startsWith('image/');
  }

  /** image URL for a message ('' while loading, 'missing' if the file is gone) */
  img(m: Message): string {
    const k = m.key || String(m.id);
    const url = this.imageUrls()[k];
    if (url === undefined && !this.imgRequested.has(k)) {
      this.imgRequested.add(k); // plain Set: signals must not be written while the template renders
      this.store
        .fileUrl(m)
        .then((u) => this.imageUrls.update((x) => ({ ...x, [k]: u })))
        .catch(() => this.imageUrls.update((x) => ({ ...x, [k]: 'missing' })));
    }
    return url || '';
  }

  async download(m: Message) {
    const f = m.file!;
    await this.guard(async () => {
      const url = await this.store.fileUrl(m);
      if (IS_APP) {
        // Android app: save to the app cache and open the share sheet (open with / save to Files / send)
        const { Filesystem, Directory } = await import('@capacitor/filesystem');
        const { Share } = await import('@capacitor/share');
        const blob = await (await fetch(url)).blob();
        const data = await new Promise<string>((res) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result).split(',')[1]);
          r.readAsDataURL(blob);
        });
        const saved = await Filesystem.writeFile({ path: f.name.replace(/[\\/:*?"<>|]/g, '_'), data, directory: Directory.Cache });
        await Share.share({ title: f.name, url: saved.uri });
        return;
      }
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      a.click();
    });
  }

  /** "24 hours" etc., or '' when messages never expire */
  ttlLabel = computed(() => {
    const ms = this.store.ttlMs();
    if (!ms) return '';
    const h = ms / 3600000;
    if (h >= 1) return `${+h.toFixed(1)} hour${h === 1 ? '' : 's'}`;
    return ms >= 60000 ? `${Math.round(ms / 60000)} minutes` : `${Math.round(ms / 1000)} seconds`;
  });

  // ---------- formatting ----------
  displayName(u: User) {
    return u.savedName || u.name || u.phone;
  }

  initials(u: User | null) {
    if (!u) return '?';
    const n = (u.savedName || u.name || '').trim();
    if (!n) return u.phone.slice(-2);
    return n.split(/\s+/).slice(0, 2).map((p) => p[0]).join('').toUpperCase();
  }

  color(id: number) {
    const palette = ['#e17076', '#7bc862', '#e5ca77', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774'];
    return palette[id % palette.length];
  }

  time(ts: number) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  dayLabel(ts: number) {
    const d = new Date(ts);
    const today = new Date();
    const y = new Date();
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
  }

  listTime(ts: number) {
    const d = new Date(ts);
    const label = this.dayLabel(ts);
    if (label === 'Today') return this.time(ts);
    if (label === 'Yesterday') return label;
    return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
  }

  status(c: Conversation) {
    if (c.other.registered === false) return c.other.phone + ' · LocalChat par abhi nahi hai';
    if (this.store.typing().has(c.id)) return 'typing…';
    if (c.other.online) return 'online';
    if (!c.other.lastSeen) return '';
    const label = this.dayLabel(c.other.lastSeen);
    return `last seen ${label === 'Today' || label === 'Yesterday' ? label.toLowerCase() : label} at ${this.time(c.other.lastSeen)}`;
  }

  preview(c: Conversation) {
    if (this.store.typing().has(c.id)) return 'typing…';
    const m = c.lastMessage;
    if (!m) return 'Chat shuru karein';
    if (m.file) return (this.isImage(m.file) ? '📷 ' : '📄 ') + (m.text || m.file.name);
    return m.text || '';
  }

  mine(m: Message) {
    return m.senderId === this.store.me()?.id;
  }

  size(n: number) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  ext(name: string) {
    const e = name.split('.').pop() || '';
    return e.length <= 4 ? e.toUpperCase() : 'FILE';
  }
}
