"""Separador da plateia (gritos, palmas, assobios) em torch puro.

O modelo é o UVR-MDX-NET Crowd HQ 1 (Aufr33, projeto Ultimate Vocal Remover): recebe o espectro e devolve a
música sem a plateia. Aqui ele vem como lista de contas e pesos (publico.pt), sem precisar de ONNX.
"""
import torch
import torch.nn.functional as F

N_FFT, HOP, FRAMES, BINS = 5120, 1024, 256, 2560


class CrowdNet:
    def __init__(self, path, device="cpu"):
        data = torch.load(path, map_location="cpu", weights_only=True)
        # 32 bits também na placa: o modelo é pequeno
        self.dev = device
        self.ops = data["ops"]
        self.w = {k: v.float().to(device) for k, v in data["weights"].items()}
        self.win = torch.hann_window(N_FFT)

    def net(self, x):
        w, v = self.w, {"input": x}
        get = lambda k: w[k] if k in w else v[k]  # noqa: E731
        for op, ins, out, stride, pad, drop in self.ops:
            a = v[ins[0]] if ins[0] in v else w[ins[0]]
            if op == "Conv":
                y = F.conv2d(a, w[ins[1]], w[ins[2]], stride=stride, padding=pad)
            elif op == "ConvTranspose":
                y = F.conv_transpose2d(a, w[ins[1]], w[ins[2]], stride=stride, padding=pad)
            elif op == "BatchNormalization":
                y = F.batch_norm(a, w[ins[3]], w[ins[4]], w[ins[1]], w[ins[2]], False, 0.0, 1e-5)
            elif op == "Relu":
                y = a.relu()
            elif op == "MatMul":
                y = a @ w[ins[1]]
            elif op == "Add":
                y = a + get(ins[1])
            elif op == "Mul":
                y = a * get(ins[1])
            else:  # Transpose: frequência e tempo
                y = a.transpose(2, 3)
            v[out] = y
            for k in drop:
                v.pop(k, None)
        return v["output"]

    def music(self, x, step=None):
        """x: (2, n) a 44,1 kHz. Devolve a música sem a plateia, do mesmo tamanho."""
        n, seg, trim = x.shape[1], HOP * (FRAMES - 1), N_FFT // 2
        size = seg - 2 * trim
        pad = size - n % size
        y = F.pad(x, (trim, trim + pad))
        out = torch.zeros(2, n + pad)
        for k, i in enumerate(range(0, n + pad, size)):
            part = y[:, i:i + seg]
            part = F.pad(part, (0, seg - part.shape[1]))
            z = torch.view_as_real(torch.stft(part, N_FFT, HOP, window=self.win, return_complex=True))
            z = z.permute(0, 3, 1, 2).reshape(1, 4, N_FFT // 2 + 1, FRAMES)[:, :, :BINS].clone()
            z[:, :, :3] = 0
            r = self.net(z.to(self.dev)).cpu()
            r = F.pad(r, (0, 0, 0, N_FFT // 2 + 1 - BINS)).reshape(2, 2, N_FFT // 2 + 1, FRAMES)
            c = torch.view_as_complex(r.permute(0, 2, 3, 1).contiguous())
            out[:, i:i + size] = torch.istft(c, N_FFT, HOP, window=self.win, length=seg)[:, trim:-trim]
            if step:
                step(k + 1, (n + pad) // size)
        return out[:, :n]
