import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getLanAddresses } from './network.js';

/**
 * Generate or reuse a local self-signed TLS certificate with SANs for localhost and all LAN Wi-Fi IPs.
 */
export function ensureSelfSignedCert({ certDir = path.resolve(process.cwd(), '.certs') } = {}) {
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  const metaPath = path.join(certDir, 'san.txt');

  const lanIps = getLanAddresses().map((e) => e.address);
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1', ...lanIps.map((ip) => `IP:${ip}`)];
  const sanValue = sanEntries.join(',');

  if (
    fs.existsSync(keyPath) &&
    fs.existsSync(certPath) &&
    fs.existsSync(metaPath) &&
    fs.readFileSync(metaPath, 'utf8').trim() === sanValue
  ) {
    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      keyPath,
      certPath,
      sanValue,
    };
  }

  fs.mkdirSync(certDir, { recursive: true });
  const confPath = path.join(certDir, 'openssl.cnf');
  const conf = [
    '[req]',
    'default_bits = 2048',
    'prompt = no',
    'default_md = sha256',
    'x509_extensions = v3_req',
    'distinguished_name = dn',
    '[dn]',
    'CN = BeamDrop Local',
    '[v3_req]',
    'basicConstraints = CA:FALSE',
    'keyUsage = digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${sanValue}`,
    '',
  ].join('\n');

  fs.writeFileSync(confPath, conf, 'utf8');

  execFileSync('openssl', [
    'req',
    '-x509',
    '-nodes',
    '-days',
    '365',
    '-newkey',
    'rsa:2048',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-config',
    confPath,
  ]);

  fs.writeFileSync(metaPath, sanValue, 'utf8');

  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    keyPath,
    certPath,
    sanValue,
  };
}
