// In-memory data store (no database).
// Everything lives in the server process: a restart clears all users, chats and files.
// Personal fields (*Enc) and file contents are still AES-256-GCM encrypted in memory.

const users = new Map(); // id -> { id, phoneHash, phoneEnc, nameEnc, aboutEnc, createdAt, lastSeen, registered }
const userByPhone = new Map(); // phoneHash -> id
const otps = new Map(); // phoneHash -> { codeHash, expiresAt, attempts }
const conversations = new Map(); // id -> { id, userA, userB, createdAt }
const convByPair = new Map(); // "a:b" -> id
const messages = new Map(); // conversationId -> [ message ] (oldest first)
const files = new Map(); // id -> { id, ownerId, nameEnc, mimeEnc, size, data(encrypted Buffer), createdAt }
const contacts = new Map(); // ownerId -> Map(contactId -> { nameEnc, createdAt })

let nextUser = 1, nextConv = 1, nextMsg = 1, nextFile = 1;
let fileBytes = 0;

const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

module.exports = {
  // ---------- users ----------
  getUser: (id) => users.get(Number(id)) || null,
  getUserByPhone: (phoneHash) => users.get(userByPhone.get(phoneHash)) || null,
  allUsers: () => [...users.values()],
  createUser({ phoneHash, phoneEnc, aboutEnc = null, registered, t }) {
    const u = { id: nextUser++, phoneHash, phoneEnc, nameEnc: null, aboutEnc, createdAt: t, lastSeen: registered ? t : null, registered };
    users.set(u.id, u);
    userByPhone.set(phoneHash, u.id);
    return u;
  },

  // ---------- otp ----------
  getOtp: (phoneHash) => otps.get(phoneHash) || null,
  setOtp: (phoneHash, otp) => otps.set(phoneHash, otp),
  deleteOtp: (phoneHash) => otps.delete(phoneHash),

  // ---------- contacts ----------
  getContact: (ownerId, contactId) => contacts.get(ownerId)?.get(contactId) || null,
  contactsOf: (ownerId) => contacts.get(ownerId) || new Map(),
  saveContact(ownerId, contactId, nameEnc, t) {
    if (!contacts.has(ownerId)) contacts.set(ownerId, new Map());
    const m = contacts.get(ownerId);
    const old = m.get(contactId);
    m.set(contactId, { nameEnc: nameEnc ?? old?.nameEnc ?? null, createdAt: old?.createdAt ?? t });
  },

  // ---------- conversations ----------
  getConversation: (id) => conversations.get(Number(id)) || null,
  conversationsOf: (userId) => [...conversations.values()].filter((c) => c.userA === userId || c.userB === userId),
  openConversation(a, b, t) {
    const key = pairKey(a, b);
    let id = convByPair.get(key);
    if (!id) {
      id = nextConv++;
      conversations.set(id, { id, userA: Math.min(a, b), userB: Math.max(a, b), createdAt: t });
      convByPair.set(key, id);
      messages.set(id, []);
    }
    return conversations.get(id);
  },

  // ---------- messages ----------
  messagesOf: (convId) => messages.get(convId) || [],
  addMessage({ conversationId, senderId, bodyEnc, fileId = null, t }) {
    const m = { id: nextMsg++, conversationId, senderId, bodyEnc, fileId, createdAt: t, deliveredAt: null, readAt: null };
    messages.get(conversationId).push(m);
    return m;
  },

  // ---------- files ----------
  getFile: (id) => files.get(Number(id)) || null,
  fileBytes: () => fileBytes,
  addFile({ ownerId, nameEnc, mimeEnc, size, data, t }) {
    const f = { id: nextFile++, ownerId, nameEnc, mimeEnc, size, data, createdAt: t };
    files.set(f.id, f);
    fileBytes += data.length;
    return f;
  },

  /** Delete messages (and their files) created before `cutoff`, and expired OTPs. Returns counts. */
  purge(cutoff, t) {
    for (const [k, o] of otps) if (o.expiresAt < t) otps.delete(k);
    let msgCount = 0, fileCount = 0;
    if (cutoff == null) return { msgCount, fileCount };
    for (const [cid, list] of messages) {
      const keep = [];
      for (const m of list) {
        if (m.createdAt < cutoff) {
          msgCount++;
          if (m.fileId && files.has(m.fileId)) {
            fileBytes -= files.get(m.fileId).data.length;
            files.delete(m.fileId);
            fileCount++;
          }
        } else keep.push(m);
      }
      if (keep.length !== list.length) messages.set(cid, keep);
    }
    return { msgCount, fileCount };
  },
};
