// Assinatura da atualização automática.
//
// O CI assina cada instalador publicado (Mac Apple Silicon, Intel, Catalina e Windows) com uma
// chave Ed25519 que só existe nos Secrets do GitHub (UPDATE_SIGNING_KEY) e numa cópia de
// segurança no Mac do dono. O programa só instala uma atualização cuja assinatura confira com a
// chave pública abaixo. Assim, quem invadir o servidor de downloads não consegue mandar um
// instalador falso: o sha256 do arquivo baixado está dentro do texto assinado.
//
// Trocar a chave pública exige que os programas já instalados recebam antes uma versão com a
// chave nova assinada pela chave antiga. Não troque sem planejar isso.
const crypto = require('crypto');

const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA8x5/L9CcIGYsJGA0Jhiaqbj2gR0O1Zk7LOE0zVbGmoU=
-----END PUBLIC KEY-----
`;

/** Texto assinado de um instalador: tudo que decide o que é baixado e instalado. */
function updateMessage(version, buildNumber, b) {
  return [
    'vsstage-update-v1',
    String(b.arch),
    String(version),
    String(Number(buildNumber)),
    String(b.file),
    String(Number(b.size)),
    String(b.sha256).toLowerCase(),
  ].join('\n');
}

/** A assinatura do instalador confere com a chave do VS Stage? Qualquer erro é "não". */
function verifyBuild(version, buildNumber, b, publicKey = UPDATE_PUBLIC_KEY) {
  try {
    if (!b || typeof b.sig !== 'string' || !b.sig) return false;
    if (typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(b.sha256)) return false;
    const sig = Buffer.from(b.sig, 'base64');
    if (sig.length !== 64) return false;
    return crypto.verify(null, Buffer.from(updateMessage(version, buildNumber, b)), publicKey, sig);
  } catch {
    return false;
  }
}

/** Assina (só no CI, com a chave privada). */
function signBuild(version, buildNumber, b, privateKeyPem) {
  return crypto.sign(null, Buffer.from(updateMessage(version, buildNumber, b)), privateKeyPem).toString('base64');
}

module.exports = { UPDATE_PUBLIC_KEY, updateMessage, verifyBuild, signBuild };
