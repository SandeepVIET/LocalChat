# LocalChat

Mobile number se login hone wala chat app — Angular UI, Node.js API. **Koi database nahi**: users, chats aur files
server ki memory me rehte hain (AES-256-GCM encrypted), aur har message/file **24 ghante baad apne aap delete** ho jaata hai.

```
chat-app/
├── server/            Node.js API (Express + Socket.IO)
│   ├── .env           Settings: port, OTP mode, message lifetime
│   ├── data/keys.json Encryption + login-token keys
│   └── src/           index.js (API), store.js (in-memory data), crypto.js (encryption)
└── client/            Angular 22 app (src/app: login, chat, chat-store, api)
```

## Chalana (run)

Pehli baar (ya naye PC par) dependencies install karein, `chat-app` folder me:

```powershell
npm run setup
```

Phir:

```powershell
npm start
```

Browser me kholiye: **http://localhost:3000**

Usi Wi-Fi/LAN par dusre mobile ya PC se: **http://<is-PC-ka-IP>:3000** (jaise `http://192.168.10.62:3000`).
Agar dusre device se na khule to Windows Firewall me port 3000 allow karein (Administrator PowerShell me):

```powershell
New-NetFirewallRule -DisplayName "LocalChat 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
```

## Android app (APK)

APK aapke PC par nahi, **GitHub ke cloud (GitHub Actions)** par banta hai — Windows par Java/Android SDK kuch install nahi karna.

1. GitHub par ek naya repository banaiye (Private bhi chalega) aur ye `chat-app` folder usme push kariye.
2. Har push par workflow **"Build Android APK"** chalta hai (~5–8 min). Repo ke **Actions** tab me progress dikhegi.
3. Bana hua APK repo ke **Releases → "LocalChat APK (latest)" → LocalChat.apk** par milega.
4. Mobile me APK kholiye, "Install unknown apps" ki permission dijiye, install kariye.
5. App pehli baar khulne par **Server address** maangega: PC ka IP aur port, jaise `192.168.10.62:3000`. Phone aur PC ek hi Wi-Fi par hone chahiye, aur PC par `npm start` chal raha ho.

Web app ke login page par **"Download Android app (APK)"** button tab dikhta hai jab:
- `server\public\download\LocalChat.apk` file rakhi ho, **ya**
- `server\.env` me `APK_URL=` par APK ka link ho (public repo ke liye: `https://github.com/<aap>/<repo>/releases/latest/download/LocalChat.apk`).

Phone par chats kaise rehti hain:
- Har message aur file phone ke andar (app ki private storage, IndexedDB) **AES-256-GCM se encrypted** save hoti hai. Key phone par hi banti hai aur bahar nikali nahi ja sakti (non-extractable).
- **24 ghante** purane messages/files phone se bhi apne aap delete hote hain.
- PC server restart ho jaaye to bhi phone par pichhle 24 ghante ki chats dikhti rahti hain (dobara login karke).

## Data kitni der rehta hai

| Kya | Kab tak |
|---|---|
| Har message aur shared file | Bhejne ke **24 ghante** baad delete (`MESSAGE_TTL_HOURS` in `server\.env`, `0` = restart tak) |
| Users, contacts, chat list | Server chalne tak |
| **Server restart / band** | **Sab kuch mit jaata hai** — sabko dobara login karna hoga |

Shared files bhi memory me rehti hain; kul seema `MAX_FILES_MB` (default 500 MB), ek file max 25 MB.

## UI badalne ke baad

```powershell
npm run build
```

Server restart ki zaroorat nahi (wo nayi build seedha serve karta hai). Server code badalne par restart karna padega,
jisse memory ka data mit jayega. Development me `npm --prefix server run dev` (auto-restart) aur `npx ng serve --host 0.0.0.0` (port 4200) use kar sakte hain.

## Login / OTP

Local setup me SMS gateway nahi hai, isliye `.env` me `DEV_OTP=true` hai: OTP login screen par aur server console me dikhta hai.
Asli SMS bhejna ho to `server/src/index.js` me `request-otp` route me apna SMS provider jodein aur `DEV_OTP=false` karein.

## Features

- Mobile number + OTP login, pehli baar naam set karna, profile (naam/about) edit
- Sabhi registered users contacts me; number search karne par agar wo contacts me nahi hai to "add" ka option (naam ke saath save)
- Jo number abhi LocalChat par nahi hai, use bhi add karke message bhej sakte hain; wo jab us number se login karega, chat aur messages use mil jayenge (invite link copy button)
- Real-time messages, typing…, online / last seen
- Ticks: ✓ sent, ✓✓ delivered, blue ✓✓ read; unread count
- Photo / document share (25 MB tak), image preview, download
- Disappearing messages: 24 ghante baad server aur sabki screen se hat jaate hain
- Emoji, search, mobile responsive layout

## Security

| Kya | Kaise |
|---|---|
| Message text, naam, about, mobile number, file name, file content | Memory me bhi AES-256-GCM encrypted |
| Mobile number se user dhoondhna | HMAC-SHA256 hash |
| OTP | Hash ke roop me, 5 min expiry, 5 galat koshish ke baad block |
| Login session | JWT; server restart ke baad user mit jaata hai to dobara login |
| Access | Sirf chat ke dono log hi uske messages/files dekh sakte hain |
| Disk | Chat ka koi data disk par nahi likha jaata (sirf `data/keys.json`) |

Dhyan dein:
- Ye server-side encryption hai (end-to-end nahi): server ke paas keys hain.
- LAN par traffic HTTP hai. Office network ke bahar use karna ho to HTTPS (reverse proxy / certificate) lagayein.
