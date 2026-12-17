import fs from 'node:fs';
import { createApp } from './app.js';
import { ensureSelfSignedCert } from './https.js';
import { getLanAddresses } from './network.js';

try {
  process.loadEnvFile?.();
} catch {
  // Optional .env file not present
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const useAutoHttps = process.argv.includes('--https') || process.env.HTTPS === 'true';

let tls;
if (process.env.SSL_KEY && process.env.SSL_CERT) {
  tls = {
    key: fs.readFileSync(process.env.SSL_KEY),
    cert: fs.readFileSync(process.env.SSL_CERT),
  };
} else if (useAutoHttps) {
  tls = ensureSelfSignedCert();
}

const { server } = createApp({ port: PORT, tls });

server.listen(PORT, HOST, () => {
  const scheme = tls ? 'https' : 'http';
  const lan = getLanAddresses();

  console.log(`\n  BeamDrop P2P File Share running at:`);
  console.log(`  • Local:   ${scheme}://localhost:${PORT}`);
  for (const entry of lan) {
    console.log(`  • Wi-Fi:   ${scheme}://${entry.address}:${PORT} (${entry.interface})`);
  }
  if (useAutoHttps && !process.env.SSL_KEY) {
    console.log(`\n  • Local self-signed HTTPS active (${tls.certPath}).`);
    console.log(`    Accept the browser security prompt once on your phone to unlock WebCrypto E2EE, Camera QR & PWA.`);
  }
  console.log('');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
