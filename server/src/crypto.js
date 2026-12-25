// Encryption helpers: everything sensitive is stored AES-256-GCM encrypted.
// Keys are generated once and kept in server/data/keys.json (never commit this file).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const KEY_FILE = path.join(DATA_DIR, 'keys.json');

function loadKeys() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(KEY_FILE)) {
    const keys = {
      encKey: crypto.randomBytes(32).toString('base64'), // AES-256 data key
      hmacKey: crypto.randomBytes(32).toString('base64'), // for searchable phone hash
      jwtSecret: crypto.randomBytes(48).toString('base64'),
    };
    fs.writeFileSync(KEY_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
    console.log('[crypto] New encryption keys generated at', KEY_FILE);
  }
  const k = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  return {
    encKey: Buffer.from(process.env.CHAT_ENC_KEY || k.encKey, 'base64'),
    hmacKey: Buffer.from(process.env.CHAT_HMAC_KEY || k.hmacKey, 'base64'),
    jwtSecret: process.env.CHAT_JWT_SECRET || k.jwtSecret,
  };
}

const KEYS = loadKeys();

/** Encrypt a Buffer -> Buffer [iv(12) | tag(16) | ciphertext] */
function encryptBuffer(buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEYS.encKey, iv);
  const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

function decryptBuffer(blob) {
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const data = blob.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEYS.encKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** Encrypt text -> base64 string (null stays null) */
function enc(text) {
  if (text === null || text === undefined) return null;
  return encryptBuffer(Buffer.from(String(text), 'utf8')).toString('base64');
}

function dec(b64) {
  if (!b64) return null;
  return decryptBuffer(Buffer.from(b64, 'base64')).toString('utf8');
}

/** Deterministic keyed hash, so we can look users up by phone without storing it in plain text */
function hmac(value) {
  return crypto.createHmac('sha256', KEYS.hmacKey).update(String(value)).digest('hex');
}

module.exports = { KEYS, DATA_DIR, enc, dec, encryptBuffer, decryptBuffer, hmac };
