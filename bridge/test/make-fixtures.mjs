// Makes the TLS material the proxy tests need: a throwaway certificate authority and a
// certificate and key for a stand-in server on 127.0.0.1 that answers as web.whatsapp.com
// and mmg.whatsapp.net. Everything is written to test/fixtures/generated/, which git ignores,
// so no private key is ever committed. The authority's own key is deleted as soon as the
// certificate is signed. Nothing trusts this authority unless a test passes it in by hand.
//
// Needs the `openssl` command, which Linux and macOS have. Run by the tests; can also be run
// directly: node test/make-fixtures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('./fixtures/generated/', import.meta.url));
export const TEST_CA_PATH = path.join(DIR, 'ca.pem');
const WANTED = ['ca.pem', 'origin.pem', 'origin-key.pem'];

export function ensureTestTls() {
  if (WANTED.every(f => fs.existsSync(path.join(DIR, f)))) return DIR;
  fs.mkdirSync(DIR, { recursive: true });
  const run = args => {
    try { execFileSync('openssl', args, { cwd: DIR, stdio: ['ignore', 'ignore', 'pipe'] }); }
    catch (e) {
      if (e.code === 'ENOENT') throw new Error('The proxy tests need the "openssl" command to make a throwaway test certificate. Install OpenSSL and run the tests again.');
      throw new Error(`openssl ${args[0]} failed: ${String(e.stderr || e.message).trim()}`);
    }
  };
  fs.writeFileSync(path.join(DIR, 'ca.cnf'), [
    '[req]', 'distinguished_name=dn', 'x509_extensions=v3_ca', 'prompt=no',
    '[dn]', 'CN=whatsapp bridge test CA (trusted by nothing)',
    '[v3_ca]', 'basicConstraints=critical,CA:TRUE', 'keyUsage=critical,keyCertSign', 'subjectKeyIdentifier=hash', '',
  ].join('\n'));
  fs.writeFileSync(path.join(DIR, 'origin.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', '[dn]', 'CN=test origin', '',
  ].join('\n'));
  fs.writeFileSync(path.join(DIR, 'origin.ext'), [
    'subjectAltName=DNS:web.whatsapp.com,DNS:mmg.whatsapp.net', 'basicConstraints=CA:FALSE', '',
  ].join('\n'));
  try {
    run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca-key.pem']);
    run(['req', '-x509', '-new', '-key', 'ca-key.pem', '-config', 'ca.cnf', '-days', '3650', '-out', 'ca.pem']);
    run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'origin-ec.pem']);
    run(['pkcs8', '-topk8', '-nocrypt', '-in', 'origin-ec.pem', '-out', 'origin-key.pem']);
    run(['req', '-new', '-key', 'origin-key.pem', '-config', 'origin.cnf', '-out', 'origin.csr']);
    run(['x509', '-req', '-in', 'origin.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem', '-CAcreateserial',
      '-days', '3650', '-extfile', 'origin.ext', '-out', 'origin.pem']);
    fs.chmodSync(path.join(DIR, 'origin-key.pem'), 0o600);
  } finally {
    for (const f of ['ca-key.pem', 'origin-ec.pem', 'origin.csr', 'ca.cnf', 'origin.cnf', 'origin.ext', 'ca.srl'])
      fs.rmSync(path.join(DIR, f), { force: true });
  }
  return DIR;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(`test TLS material is in ${ensureTestTls()}`);
}
