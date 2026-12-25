import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.localchat.app',
  appName: 'LocalChat',
  webDir: 'dist/client/browser',
  server: {
    // the app talks to the PC server over plain http on the local Wi-Fi, so the app itself is served over http
    // (http://localhost still counts as a secure context, so WebCrypto encryption keeps working)
    androidScheme: 'http',
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
