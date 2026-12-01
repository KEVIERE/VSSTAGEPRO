"""O mesmo modelo do roformer.py no motor da Apple para os chips M (MLX): a mesma conta em um terço do tempo.

Processo à parte, chamado pelo stemAdvanced.py: se falhar, a separação segue pelo torch. Não usa torch nem numpy.

Entrada (stdin) e saída (stdout), em binário:
  argumentos: pasta_do_modelo  amostras_do_pedaço  saída1,saída2,...  saídas_sem_piso(1) ou com(0) por saída
  ele escreve "VSMLX1\n" quando está pronto
  a cada pedaço: recebe 2*n floats de 32 bits (canal 1 inteiro, depois o 2) e devolve, por saída, um byte
  (1 tem som, 0 silêncio) e, se 1, os 2*n floats
"""
import io
import json
import math
import os
import pickle
import struct
import sys
import zipfile

import mlx.core as mx
import mlx.nn as nn

BANDS = [2] * 24 + [4] * 12 + [12] * 8 + [24] * 8 + [48] * 8 + [128, 129]
GROUPS = [(0, 24), (24, 36), (36, 44), (44, 52), (52, 60), (60, 61), (61, 62)]
N_FFT, HOP, BINS = 2048, 512, 1025
FLOOR = 1e-5  # o mesmo piso do stemAdvanced.py
DT = mx.float16


def read_pt(path):
    """Pesos de um .pt do torch (zip com os números crus), sem o torch."""
    with zipfile.ZipFile(path) as z:
        root = z.namelist()[0].split("/")[0]
        kinds = {"HalfStorage": ("F16", 2), "FloatStorage": ("F32", 4)}

        class Kind:
            def __init__(self, name):
                self.name = name

        def rebuild(storage, offset, size, stride, *_):
            want = []
            step = 1
            for s in reversed(size):
                want.append(step)
                step *= s
            if list(stride) != want[::-1]:
                raise RuntimeError("peso em ordem inesperada")
            return (storage, offset, list(size))

        class Reader(pickle.Unpickler):
            def find_class(self, module, name):
                if name in kinds:
                    return Kind(name)
                if name == "_rebuild_tensor_v2":
                    return rebuild
                if module == "collections" and name == "OrderedDict":
                    return dict
                raise pickle.UnpicklingError(f"{module}.{name}")

            def persistent_load(self, pid):
                return (pid[1].name, pid[2])

        tensors = Reader(io.BytesIO(z.read(f"{root}/data.pkl"))).load()
        head, blob, at = {}, [], 0
        for k, ((kind, key), offset, size) in tensors.items():
            code, width = kinds[kind]
            n = math.prod(size) * width
            raw = z.read(f"{root}/data/{key}")[offset * width:offset * width + n]
            head[k] = {"dtype": code, "shape": size, "data_offsets": [at, at + n]}
            blob.append(raw)
            at += n
    text = json.dumps(head).encode()
    text += b" " * (-len(text) % 8)
    return mx.load(io.BytesIO(struct.pack("<Q", len(text)) + text + b"".join(blob)), format="safetensors")


class Model:
    def __init__(self, folder):
        self.folder = folder
        self.p = {k: v.astype(DT) for k, v in read_pt(os.path.join(folder, "corpo.pt")).items()}
        self.win = 0.5 - 0.5 * mx.cos(2 * math.pi * mx.arange(N_FFT) / N_FFT)

    def head(self, name):
        raw = read_pt(os.path.join(self.folder, name + ".pt"))
        out = []
        for first, last in GROUPS:
            part = lambda n: mx.stack([raw[f"to_freqs.{i}.0.{n}"] for i in range(first, last)]).astype(DT)  # noqa: E731,B023
            out.append((part("0.weight").transpose(0, 2, 1), part("0.bias")[:, None], part("2.weight").transpose(0, 2, 1), part("2.bias")[:, None]))
        mx.eval(out)
        return out

    def spec(self, x):
        pad = N_FFT // 2
        n = x.shape[1]
        left, right = x[:, 1:pad + 1][:, ::-1], x[:, n - pad - 1:n - 1][:, ::-1]
        y = mx.contiguous(mx.concatenate([left, x, right], 1))
        frames = (y.shape[1] - N_FFT) // HOP + 1
        y = mx.as_strided(y, (2, frames, N_FFT), (y.shape[1], HOP, 1))
        return mx.fft.rfft(y * self.win, axis=-1)  # (canal, quadro, raia)

    def wave(self, spec, n):
        y = mx.fft.irfft(spec, n=N_FFT, axis=-1) * self.win
        frames = y.shape[1]
        total = N_FFT + HOP * (frames - 1)
        parts, norm = 0, 0
        w2 = mx.broadcast_to(self.win * self.win, (1, frames, N_FFT))
        for k in range(N_FFT // HOP):
            seg = slice(k * HOP, (k + 1) * HOP)
            place = lambda t: mx.pad(t[:, :, seg].reshape(t.shape[0], -1), ((0, 0), (k * HOP, total - k * HOP - HOP * frames)))  # noqa: E731,B023
            parts = parts + place(y)
            norm = norm + place(w2)
        pad = N_FFT // 2
        return (parts / mx.maximum(norm, 1e-11))[:, pad:pad + n]

    def norm(self, x, g):
        return mx.fast.rms_norm(x, g, 1e-5)

    def attn(self, x, k):
        p = self.p
        x = self.norm(x, p[k + ".norm.gamma"])
        b, n, _ = x.shape
        q, key, v = (t[0] for t in mx.split((x @ p[k + ".to_qkv.weight"].T).reshape(b, n, 3, 8, 64).transpose(2, 0, 3, 1, 4), 3, axis=0))
        turn = lambda t: mx.fast.rope(t, 64, traditional=True, base=10000, scale=1.0, offset=0)  # noqa: E731
        o = mx.fast.scaled_dot_product_attention(turn(q), turn(key), v, scale=0.125)
        gate = mx.sigmoid(mx.addmm(p[k + ".to_gates.bias"], x, p[k + ".to_gates.weight"].T))
        o = o.transpose(0, 2, 1, 3) * gate[..., None]
        return o.reshape(b, n, 512) @ p[k + ".to_out.0.weight"].T

    def ff(self, x, k):
        p = self.p
        x = self.norm(x, p[k + ".net.0.gamma"])
        x = nn.gelu(mx.addmm(p[k + ".net.1.bias"], x, p[k + ".net.1.weight"].T))
        return mx.addmm(p[k + ".net.4.bias"], x, p[k + ".net.4.weight"].T)

    def block(self, x, k, slab):
        def run(y):
            y = self.attn(y, k + ".layers.0.0") + y
            return self.ff(y, k + ".layers.0.1") + y
        return mx.concatenate([run(x[i:i + slab]) for i in range(0, x.shape[0], slab)], 0)

    def features(self, z):
        p = self.p
        # raias na frente, depois canal, depois (real, imaginário): a ordem do modelo
        r = mx.stack([z.real, z.imag], -1).transpose(1, 2, 0, 3).reshape(z.shape[1], -1)
        out, at = [], 0
        for i, b in enumerate(BANDS):
            d = 4 * b
            y = r[:, at:at + d]
            at += d
            y = y / mx.maximum(mx.linalg.norm(y, axis=-1, keepdims=True), 1e-12) * math.sqrt(d)
            y = y.astype(DT) * p[f"band_split.to_features.{i}.0.gamma"]
            out.append(mx.addmm(p[f"band_split.to_features.{i}.1.bias"], y, p[f"band_split.to_features.{i}.1.weight"].T))
        x = mx.stack(out, 0)
        depth = 1 + max(int(k.split(".")[1]) for k in p if k.startswith("layers."))
        for i in range(depth):
            x = self.block(x, f"layers.{i}.0", 16)
            x = self.block(x.transpose(1, 0, 2), f"layers.{i}.1", 512).transpose(1, 0, 2)
            mx.eval(x)
        x = self.norm(x, p["final_norm.gamma"])
        mx.eval(x)
        return x

    def stem(self, z, x, head):
        outs = []
        for (first, last), (w1, b1, w2, b2) in zip(GROUPS, head):
            y = mx.tanh(mx.matmul(x[first:last], w1) + b1)
            a, b = mx.split(mx.matmul(y, w2) + b2, 2, axis=-1)
            y = a * mx.sigmoid(b)
            outs.append(y.transpose(1, 0, 2).reshape(y.shape[1], -1))
        m = mx.concatenate(outs, -1).astype(mx.float32).reshape(z.shape[1], BINS, 2, 2)
        m = (m[..., 0] + 1j * m[..., 1]).transpose(2, 0, 1)
        y = z * m
        return mx.concatenate([mx.zeros_like(y[..., :1]), y[..., 1:]], -1)


def main():
    folder, n, names, keep = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(","), sys.argv[4]
    src, dst = sys.stdin.buffer, sys.stdout.buffer
    mx.set_cache_limit(256 << 20)
    net = Model(folder)
    heads = [net.head(h) for h in names]
    dst.write(b"VSMLX1\n")
    dst.flush()
    size = 2 * n * 4
    while True:
        raw = src.read(size)
        if len(raw) < size:
            return
        x = mx.array(memoryview(raw).cast("f")).reshape(2, n)
        z = net.spec(x)
        mx.eval(z)
        energy = float((z.abs() ** 2).sum())
        f = net.features(z)
        if not bool(mx.isfinite(f).all()):
            raise RuntimeError("conta inválida")
        for head, always in zip(heads, keep):
            y = net.stem(z, f, head)
            if always == "0" and float((y.abs() ** 2).sum()) < energy * FLOOR:
                dst.write(b"\0")
                continue
            w = mx.contiguous(net.wave(y, n).astype(mx.float32))
            mx.eval(w)
            dst.write(b"\1")
            dst.write(memoryview(w).cast("B") if memoryview(w).contiguous else bytes(memoryview(w)))
        dst.flush()
        del f, z


if __name__ == "__main__":
    main()
