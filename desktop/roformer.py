"""Motor BS-RoFormer em torch puro, para o modo Avançado da separação.

O modelo de 53 instrumentos (MVSep Mega 53, de ZFTurbo, licença MIT dos pesos) tem um corpo só e uma saída
por instrumento. Aqui o corpo ouve a música uma vez e só as saídas pedidas são calculadas, uma de cada vez:
com as 53 juntas passaria de 9 GB de memória; assim cabe em computador de 8 GB.

A conta é a mesma do programa original: sem bibliotecas extras além do torch do motor de IA.
"""
import math

import torch
import torch.nn.functional as F

BANDS = [2] * 24 + [4] * 12 + [12] * 8 + [24] * 8 + [48] * 8 + [128, 129]
# bandas seguidas do mesmo tamanho: [primeira, última)
GROUPS = [(0, 24), (24, 36), (36, 44), (44, 52), (52, 60), (60, 61), (61, 62)]
N_FFT = 2048
HOP = 512


class Roformer:
    def __init__(self, body, device="cpu", dtype=torch.float32, slab=8):
        self.dev, self.dt, self.slab = device, dtype, slab
        self.p = {k: v.to(device, dtype) for k, v in body.items()}
        # q e k com cada par da rotação em metades (primeiro os pares, depois os ímpares): o produto q.k é o
        # mesmo e a rotação sai com menos cópias
        order = torch.cat([torch.arange(0, 64, 2), torch.arange(1, 64, 2)])
        order = torch.cat([h * 64 + order for h in range(8)]).to(device)
        for k in [k for k in self.p if k.endswith("to_qkv.weight")]:
            q, key, v = self.p[k].chunk(3, 0)
            self.p[k] = torch.cat([q[order], key[order], v], 0).contiguous()
        self.depth = 1 + max(int(k.split(".")[1]) for k in body if k.startswith("layers."))
        self.head = []
        self.win = torch.hann_window(N_FFT)
        self.dims = [4 * b for b in BANDS]
        self.freqs = 1.0 / (10000 ** (torch.arange(0, 64, 2).float() / 64))
        self._rot = {}

    def use_head(self, params):
        """As bandas do mesmo tamanho vão juntas: 7 contas em vez de 62."""
        self.head = []
        for first, last in GROUPS:
            part = lambda n: torch.stack([params[f"to_freqs.{i}.0.{n}"] for i in range(first, last)], 0)  # noqa: E731,B023
            w1, b1, w2, b2 = part("0.weight"), part("0.bias"), part("2.weight"), part("2.bias")
            to = lambda t: t.to(self.dev, self.dt)  # noqa: E731
            self.head.append((to(w1.transpose(1, 2)), to(b1[:, None]), to(w2.transpose(1, 2)), to(b2[:, None])))

    def rms(self, x, g):
        # em 16 bits a soma dos quadrados estoura: a norma é sempre em 32
        x = x.float()
        n = x.norm(dim=-1, keepdim=True).clamp(min=1e-12)
        return ((x / n) * math.sqrt(x.shape[-1])).to(self.dt) * g

    def rot(self, n):
        if n not in self._rot:
            a = torch.outer(torch.arange(n).float(), self.freqs)
            self._rot[n] = (a.cos().to(self.dev, self.dt), a.sin().to(self.dev, self.dt))
        return self._rot[n]

    def attn(self, x, k):
        p = self.p
        x = self.rms(x, p[k + ".norm.gamma"])
        b, n, _ = x.shape
        y = F.linear(x, p[k + ".to_qkv.weight"]).view(b, n, 24, 64).transpose(1, 2)
        c, s = self.rot(n)
        # q e k giram juntos
        one, two = y[:, :16, :, :32], y[:, :16, :, 32:]
        qk = torch.cat((one * c - two * s, two * c + one * s), -1)
        o = F.scaled_dot_product_attention(qk[:, :8], qk[:, 8:], y[:, 16:])
        g = F.linear(x, p[k + ".to_gates.weight"], p[k + ".to_gates.bias"]).sigmoid()
        o = o.transpose(1, 2) * g[..., None]
        return F.linear(o.reshape(b, n, 512), p[k + ".to_out.0.weight"])

    def ff(self, x, k):
        p = self.p
        x = self.rms(x, p[k + ".net.0.gamma"])
        x = F.gelu(F.linear(x, p[k + ".net.1.weight"], p[k + ".net.1.bias"]))
        return F.linear(x, p[k + ".net.4.weight"], p[k + ".net.4.bias"])

    def block(self, x, k, slab):
        # poucas faixas de frequência por vez: a atenção no tempo é o que ocupa memória
        def run(y):
            y = self.attn(y, k + ".layers.0.0") + y
            return self.ff(y, k + ".layers.0.1") + y
        return torch.cat([run(y) for y in x.split(slab, 0)], 0)

    def spec(self, wav):
        return torch.stft(wav, N_FFT, HOP, N_FFT, window=self.win, return_complex=True)

    def features(self, Z):
        r = torch.view_as_real(Z).permute(1, 0, 2, 3).reshape(2 * (N_FFT // 2 + 1), -1, 2)
        x = r.permute(1, 0, 2).reshape(r.shape[1], -1)
        out = []
        for i, y in enumerate(x.split(self.dims, -1)):
            k = f"band_split.to_features.{i}"
            n = y.norm(dim=-1, keepdim=True).clamp(min=1e-12)
            y = (y / n * math.sqrt(y.shape[-1])).to(self.dev, self.dt) * self.p[k + ".0.gamma"]
            out.append(F.linear(y, self.p[k + ".1.weight"], self.p[k + ".1.bias"]))
        x = torch.stack(out, 0)
        for i in range(self.depth):
            x = self.block(x, f"layers.{i}.0", self.slab)
            x = self.block(x.transpose(0, 1), f"layers.{i}.1", 512).transpose(0, 1)
        return self.rms(x, self.p["final_norm.gamma"])

    def stem(self, Z, x, length, floor=None):
        """O instrumento da saída atual (use_head) neste pedaço. Com `floor` (energia), devolve None quando o
        instrumento está abaixo dela: não toca aqui."""
        outs = []
        for (first, last), (w1, b1, w2, b2) in zip(GROUPS, self.head):
            y = torch.baddbmm(b1, x[first:last], w1).tanh()
            y = F.glu(torch.baddbmm(b2, y, w2), -1)  # (bandas, quadros, 4 * raias)
            outs.append(y.permute(1, 0, 2).reshape(y.shape[1], -1))
        m = torch.cat(outs, -1).float().cpu()
        m = torch.view_as_complex(m.view(m.shape[0], -1, 2).contiguous()).t()
        Y = Z * m.reshape(N_FFT // 2 + 1, 2, -1).permute(1, 0, 2)
        Y[:, 0] = 0
        if floor is not None and float(torch.view_as_real(Y).square().sum()) < floor:
            return None
        return torch.istft(Y, N_FFT, HOP, N_FFT, window=self.win, length=length)
