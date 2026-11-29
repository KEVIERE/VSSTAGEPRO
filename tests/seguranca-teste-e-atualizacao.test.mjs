// Correções de segurança de 29/11/2026:
// 1. um teste grátis por computador (trial_devices, conferido no servidor);
// 2. o programa só abre com teste ou assinatura ativa ('pending' e outras respostas ficam fora);
// 3. a atualização automática só instala instalador assinado pelo CI (Ed25519).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';

const require = createRequire(import.meta.url);
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const sig = require('../desktop/updateSignature.js');

const build = { arch: 'arm64', file: 'VS-Stage-1.2.53-arm64.dmg', size: 123456, sha256: 'a'.repeat(64), parts: ['mac/1.2.53-104/arm64/partaa.bin'] };

test('assinatura confere só com a chave certa e os mesmos dados', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const s = sig.signBuild('1.2.53', 104, build, priv);
  assert.equal(sig.verifyBuild('1.2.53', 104, { ...build, sig: s }, pub), true);
  assert.equal(sig.verifyBuild('1.2.53', 104, { ...build, sig: s, sha256: 'b'.repeat(64) }, pub), false, 'outro arquivo');
  assert.equal(sig.verifyBuild('1.2.53', 105, { ...build, sig: s }, pub), false, 'outro build');
  assert.equal(sig.verifyBuild('1.2.53', 104, { ...build, sig: s, arch: 'x64' }, pub), false, 'outro processador');
  assert.equal(sig.verifyBuild('1.2.53', 104, build, pub), false, 'sem assinatura');
  // a chave pública do programa não aceita assinatura feita com outra chave
  assert.equal(sig.verifyBuild('1.2.53', 104, { ...build, sig: s }), false);
});

test('o programa confere a assinatura antes de oferecer e antes de instalar', () => {
  const su = src('desktop/selfUpdate.js');
  assert.match(su, /if \(!verifyBuild\(manifest\.version, manifest\.build, build\)\)/);
  assert.match(su, /async function downloadAndInstall\(\{ version, buildNumber, build \}/);
  assert.match(su, /const base = UPDATES_BASE;\n\s+if \(!build \|\| !Array\.isArray\(build\.parts\) \|\| !verifyBuild\(version, buildNumber, build\)\)/);
  assert.match(su, /path\.basename\(String\(build\.file\)\)/);
});

test('o CI assina os instaladores de todas as versões', () => {
  const wf = src('.github/workflows/mac-installer.yml');
  assert.equal((wf.match(/node desktop\/scripts\/signBuild\.cjs/g) || []).length, 3, 'Apple Silicon e Intel, Catalina, Windows');
  assert.equal((wf.match(/\\?"sig\\?":\\?"/g) || []).length, 3);
  assert.equal((wf.match(/UPDATE_SIGNING_KEY: \$\{\{ secrets\.UPDATE_SIGNING_KEY \}\}/g) || []).length, 3);
  assert.doesNotMatch(src('desktop/updateSignature.js'), /PRIVATE KEY/, 'chave privada nunca no repositório');
});

test('banco: um teste grátis por computador', () => {
  const m = src('supabase/migrations/20261129120000_teste_por_computador.sql');
  assert.match(m, /CREATE TABLE IF NOT EXISTS trial_devices/);
  assert.match(m, /ENABLE ROW LEVEL SECURITY/);
  assert.match(m, /REVOKE ALL ON trial_devices FROM PUBLIC, anon, authenticated/);
  assert.match(m, /license_status\(p_device text DEFAULT NULL\)/);
  assert.match(m, /'device_trial_used'/);
  assert.match(m, /REVOKE EXECUTE ON FUNCTION license_status\(text\) FROM PUBLIC, anon/);
});

test('programa manda o código do computador e só abre com teste ou assinatura', () => {
  const da = src('src/components/DirectorAccess.tsx');
  assert.match(da, /rpc\('license_status', device \? \{ p_device: device\.id \} : \{\}\)/);
  assert.match(da, /const notUsable = !!license && license\.status !== 'trial' && license\.status !== 'active';/);
  assert.match(da, /Este computador já usou o teste grátis/);
  assert.match(da, /Seu teste ainda não começou/);
});
