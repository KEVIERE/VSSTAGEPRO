'use strict';
// Formatos de ícone do VS Stage, sem pacote externo: PNG, ICNS (Mac), ICO (Windows) e os
// recursos de ícone dentro de um .exe. Usado por makeAppIcon.mjs (gera os ícones a partir do
// build/icon.png) e por checkAppIcon.cjs (confere o ícone dentro do app que o CI montou).
const zlib = require('zlib');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Tipos do ICNS e o lado em pixels de cada um. icp4 e icp5 (16 e 32 em tela comum) aparecem na
// lista do Finder, no Spotlight e no menu; o conversor do electron-builder não grava os dois.
const ICNS_TYPES = {
  icp4: 16, icp5: 32, ic11: 32, ic12: 64, ic07: 128, ic13: 256, ic08: 256, ic14: 512, ic09: 512, ic10: 1024,
};
// Ordem de gravação: do menor para o maior, como o iconutil da Apple.
const ICNS_ORDER = ['icp4', 'icp5', 'ic11', 'ic12', 'ic07', 'ic13', 'ic08', 'ic14', 'ic09', 'ic10'];

// Tamanhos do ICO do Windows: barra de tarefas, Iniciar, atalho, Explorer (todas as escalas de
// tela) e 256 para os modos de exibição grandes. Até 128 em BMP (lido por qualquer parte do
// Windows e pelo NSIS); só o 256 em PNG, como a Microsoft recomenda.
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

function isPng(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG);
}

function pngSize(buf) {
  if (!isPng(buf)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** PNG de 8 bits (RGB ou RGBA, sem entrelaçar) para { width, height, rgba }. */
function decodePng(buf) {
  if (!isPng(buf)) throw new Error('não é um PNG');
  let pos = 8;
  let ihdr = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (!ihdr) throw new Error('PNG sem cabeçalho');
  if (ihdr.depth !== 8 || (ihdr.color !== 6 && ihdr.color !== 2) || ihdr.interlace !== 0) {
    throw new Error(`PNG não suportado (bits ${ihdr.depth}, cor ${ihdr.color}, entrelaçado ${ihdr.interlace})`);
  }
  const ch = ihdr.color === 6 ? 4 : 3;
  const { width: w, height: h } = ihdr;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  if (raw.length < h * (stride + 1)) throw new Error('PNG cortado');
  const rgba = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new Error(`PNG com filtro ${filter}`);
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      rgba[o] = cur[x * ch];
      rgba[o + 1] = cur[x * ch + 1];
      rgba[o + 2] = cur[x * ch + 2];
      rgba[o + 3] = ch === 4 ? cur[x * ch + 3] : 255;
    }
    prev = cur;
  }
  return { width: w, height: h, rgba };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** { width, height, rgba } para PNG RGBA de 8 bits (filtro escolhido linha a linha). */
function encodePng({ width: w, height: h, rgba }) {
  const stride = w * 4;
  const raw = Buffer.alloc(h * (stride + 1));
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    let best = null;
    let bestSum = Infinity;
    for (let f = 0; f <= 4; f++) {
      const out = Buffer.alloc(stride);
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? cur[i - 4] : 0;
        const b = prev[i];
        const c = i >= 4 ? prev[i - 4] : 0;
        let p = 0;
        if (f === 1) p = a;
        else if (f === 2) p = b;
        else if (f === 3) p = (a + b) >> 1;
        else if (f === 4) p = paeth(a, b, c);
        const v = (cur[i] - p) & 255;
        out[i] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = [f, out]; }
    }
    raw[y * (stride + 1)] = best[0];
    best[1].copy(raw, y * (stride + 1) + 1);
    prev = cur;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bits
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Pesos de área: cada pixel novo é a média exata da área que ele cobre na imagem original. */
function areaWeights(srcLen, dstLen) {
  const scale = srcLen / dstLen;
  const list = [];
  for (let d = 0; d < dstLen; d++) {
    const x0 = d * scale;
    const x1 = (d + 1) * scale;
    const items = [];
    for (let s = Math.floor(x0); s < Math.min(srcLen, Math.ceil(x1)); s++) {
      const w = Math.min(x1, s + 1) - Math.max(x0, s);
      if (w > 1e-9) items.push([s, w / scale]);
    }
    list.push(items);
  }
  return list;
}

/** Reduz a imagem pela média de área, com alfa pré-multiplicado (sem borda escura no contorno). */
function resize({ width: sw, height: sh, rgba }, dw, dh = dw) {
  if (dw > sw || dh > sh) throw new Error('resize só reduz');
  const src = new Float64Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    const a = rgba[i * 4 + 3] / 255;
    src[i * 4] = rgba[i * 4] * a;
    src[i * 4 + 1] = rgba[i * 4 + 1] * a;
    src[i * 4 + 2] = rgba[i * 4 + 2] * a;
    src[i * 4 + 3] = rgba[i * 4 + 3];
  }
  const wx = areaWeights(sw, dw);
  const tmp = new Float64Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    for (let dx = 0; dx < dw; dx++) {
      const o = (y * dw + dx) * 4;
      for (const [sx, w] of wx[dx]) {
        const s = (y * sw + sx) * 4;
        tmp[o] += src[s] * w;
        tmp[o + 1] += src[s + 1] * w;
        tmp[o + 2] += src[s + 2] * w;
        tmp[o + 3] += src[s + 3] * w;
      }
    }
  }
  const wy = areaWeights(sh, dh);
  const out = Buffer.alloc(dw * dh * 4);
  for (let dy = 0; dy < dh; dy++) {
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const [sy, w] of wy[dy]) {
        const s = (sy * dw + x) * 4;
        r += tmp[s] * w;
        g += tmp[s + 1] * w;
        b += tmp[s + 2] * w;
        a += tmp[s + 3] * w;
      }
      const o = (dy * dw + x) * 4;
      const k = a > 0 ? 255 / a : 0;
      out[o] = Math.min(255, Math.round(r * k));
      out[o + 1] = Math.min(255, Math.round(g * k));
      out[o + 2] = Math.min(255, Math.round(b * k));
      out[o + 3] = Math.min(255, Math.round(a));
    }
  }
  return { width: dw, height: dh, rgba: out };
}

// ---------- ICNS ----------

function buildIcns(entries) {
  const parts = [];
  for (const { type, data } of entries) {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    parts.push(head, data);
  }
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(8 + parts.reduce((n, b) => n + b.length, 0), 4);
  return Buffer.concat([header, ...parts]);
}

function parseIcns(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.toString('ascii', 0, 4) !== 'icns') throw new Error('não é um ICNS');
  const total = buf.readUInt32BE(4);
  if (total !== buf.length) throw new Error(`ICNS com tamanho ${total}, arquivo com ${buf.length}`);
  const entries = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const type = buf.toString('ascii', pos, pos + 4);
    const len = buf.readUInt32BE(pos + 4);
    if (len < 8 || pos + len > buf.length) throw new Error(`ICNS com bloco ${type} quebrado`);
    entries.push({ type, data: buf.subarray(pos + 8, pos + len) });
    pos += len;
  }
  return entries;
}

// ---------- ICO ----------

/** Imagem em BMP de 32 bits (BGRA de baixo para cima + máscara), como o Windows guarda no ICO. */
function bmpIconImage({ width: w, height: h, rgba }) {
  const maskStride = Math.ceil(w / 32) * 4;
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(w, 4);
  head.writeInt32LE(h * 2, 8); // cor + máscara
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  head.writeUInt32LE(0, 16); // BI_RGB
  head.writeUInt32LE(w * h * 4 + maskStride * h, 20);
  const pixels = Buffer.alloc(w * h * 4);
  const mask = Buffer.alloc(maskStride * h);
  for (let y = 0; y < h; y++) {
    const row = h - 1 - y;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const d = (row * w + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
      if (rgba[s + 3] < 128) mask[row * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([head, pixels, mask]);
}

/** images: [{ width, height, data }] (data = BMP de bmpIconImage ou PNG). */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = 6 + dir.length;
  images.forEach(({ width, height, data }, i) => {
    const o = i * 16;
    dir[o] = width >= 256 ? 0 : width;
    dir[o + 1] = height >= 256 ? 0 : height;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...images.map((im) => im.data)]);
}

function parseIco(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error('não é um ICO');
  const count = buf.readUInt16LE(4);
  const images = [];
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 16;
    const size = buf.readUInt32LE(o + 8);
    const offset = buf.readUInt32LE(o + 12);
    if (offset + size > buf.length) throw new Error(`ICO com imagem ${i} fora do arquivo`);
    const data = buf.subarray(offset, offset + size);
    images.push({
      width: buf[o] || 256,
      height: buf[o + 1] || 256,
      bpp: buf.readUInt16LE(o + 6),
      png: isPng(data),
      data,
    });
  }
  return images;
}

// ---------- .exe do Windows ----------

const RT_ICON = 3;
const RT_GROUP_ICON = 14;

/**
 * Ícones guardados nos recursos de um .exe (PE). Devolve os grupos na ordem do arquivo (o
 * primeiro é o que o Explorer, o atalho e a barra de tarefas mostram) e as imagens por id.
 */
function exeIcons(buf) {
  if (buf.length < 64 || buf.toString('ascii', 0, 2) !== 'MZ') throw new Error('não é um .exe');
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('binary', pe, pe + 4) !== 'PE\0\0') throw new Error('.exe sem cabeçalho PE');
  const sections = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  const dirs = magic === 0x20b ? opt + 112 : opt + 96;
  const rsrcRva = buf.readUInt32LE(dirs + 2 * 8);
  if (!rsrcRva) return { groups: [], icons: new Map() };
  const table = opt + optSize;
  const secs = [];
  for (let i = 0; i < sections; i++) {
    const s = table + i * 40;
    secs.push({ va: buf.readUInt32LE(s + 12), vsize: buf.readUInt32LE(s + 8), rawSize: buf.readUInt32LE(s + 16), raw: buf.readUInt32LE(s + 20) });
  }
  const toOffset = (rva) => {
    for (const s of secs) {
      const span = Math.max(s.vsize, s.rawSize);
      if (rva >= s.va && rva < s.va + span) return s.raw + (rva - s.va);
    }
    throw new Error(`endereço ${rva} fora das seções`);
  };
  const base = toOffset(rsrcRva);
  const readDir = (off) => {
    const named = buf.readUInt16LE(off + 12);
    const ids = buf.readUInt16LE(off + 14);
    const out = [];
    for (let i = 0; i < named + ids; i++) {
      const e = off + 16 + i * 8;
      const name = buf.readUInt32LE(e);
      const target = buf.readUInt32LE(e + 4);
      out.push({
        id: name & 0x80000000 ? null : name,
        dir: (target & 0x80000000) !== 0,
        off: base + (target & 0x7fffffff),
      });
    }
    return out;
  };
  const leaves = (type) => {
    const top = readDir(base).find((e) => e.id === type && e.dir);
    if (!top) return [];
    const out = [];
    for (const name of readDir(top.off)) {
      const langs = name.dir ? readDir(name.off) : [name];
      for (const lang of langs) {
        if (lang.dir) continue;
        const rva = buf.readUInt32LE(lang.off);
        const size = buf.readUInt32LE(lang.off + 4);
        const at = toOffset(rva);
        out.push({ id: name.id, data: buf.subarray(at, at + size) });
      }
    }
    return out;
  };
  const icons = new Map();
  for (const { id, data } of leaves(RT_ICON)) if (id != null && !icons.has(id)) icons.set(id, data);
  const groups = leaves(RT_GROUP_ICON).map(({ id, data }) => {
    const count = data.readUInt16LE(4);
    const entries = [];
    for (let i = 0; i < count; i++) {
      const o = 6 + i * 14;
      entries.push({
        width: data[o] || 256,
        height: data[o + 1] || 256,
        bpp: data.readUInt16LE(o + 6),
        size: data.readUInt32LE(o + 8),
        iconId: data.readUInt16LE(o + 12),
      });
    }
    return { id, entries };
  });
  return { groups, icons };
}

module.exports = {
  ICNS_TYPES, ICNS_ORDER, ICO_SIZES,
  isPng, pngSize, decodePng, encodePng, resize,
  buildIcns, parseIcns, bmpIconImage, buildIco, parseIco, exeIcons,
};
