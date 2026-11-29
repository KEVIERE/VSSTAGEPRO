#!/usr/bin/env node
// Assina um instalador para a atualização automática (ver desktop/updateSignature.js).
// Uso no CI: SIG=$(node desktop/scripts/signBuild.cjs <arch> <versão> <build> <arquivo> <tamanho> <sha256>)
// A chave privada vem de UPDATE_SIGNING_KEY (Secrets do GitHub). Sem ela, falha: um instalador
// sem assinatura não seria instalado pelos programas novos.
const { signBuild, verifyBuild } = require('../updateSignature');

const [arch, version, build, file, size, sha256] = process.argv.slice(2);
const key = process.env.UPDATE_SIGNING_KEY;
if (!key || !key.includes('PRIVATE KEY')) {
  console.error('::error::Falta o segredo UPDATE_SIGNING_KEY (chave que assina as atualizações).');
  process.exit(1);
}
if (!arch || !version || !build || !file || !size || !sha256) {
  console.error('uso: signBuild.cjs <arch> <versão> <build> <arquivo> <tamanho> <sha256>');
  process.exit(1);
}
const b = { arch, file, size: Number(size), sha256 };
const sig = signBuild(version, build, b, key);
if (!verifyBuild(version, build, { ...b, sig })) {
  console.error('::error::A assinatura não confere com a chave pública do programa (desktop/updateSignature.js).');
  process.exit(1);
}
process.stdout.write(sig);
