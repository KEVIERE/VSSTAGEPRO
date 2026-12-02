"""Modo Avançado da separação: muitos instrumentos, cada um na sua faixa.

1. Demucs (stemRunner.py), como no modo Padrão.
2. Modelo de 53 instrumentos (roformer.py): o corpo ouve a música em pedaços de 10 s e o resultado fica no
   disco; depois cada instrumento é calculado sozinho, sem ocupar memória.
3. Entram só os instrumentos que a música tem. Bateria e baixo são a média dos dois motores. "Outros" é a
   música menos tudo o que saiu: a soma das faixas continua sendo a música.

Qualquer erro no passo 2 ou 3 deixa as faixas do modo Padrão como estão e avisa (VS_AVANCADO_FALHOU).

Com --vozes a entrada é um áudio só de voz (Separar vozes, no botão direito da Guia) e não há Demucs.

Uso: python stemAdvanced.py -o pasta -m pasta_do_modelo [--vozes] musica
"""
import json
import os
import shutil
import sys
import tempfile
import time

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

SR = 44100
CHUNK = 10 * SR
STEP = 8 * SR  # 20% de sobreposição: medido, mesma nota que 50%, em 60% do tempo
FADE = CHUNK // 10

# arquivo da faixa -> saída do modelo. Ordem de importância: em dúvida entre dois, fica o primeiro mais forte.
EXTRAS = [
    ("violao", "acoustic-guitar"), ("guitarra", "electric-guitar"), ("sanfona", "accordion"), ("piano", "piano"),
    ("orgao", "organ"), ("cordas", "bowed_strings"), ("metais", "brass"), ("sax", "saxophone"), ("flauta", "flute"),
    ("gaita", "harmonica"), ("percussao", "percussion"), ("cavaco", "ukulele"), ("bandolim", "mandolin"),
    ("banjo", "banjo"), ("harpa", "harp"), ("backing", "back-vocal"),
]
BASE = [("vocals", "vocal"), ("drums", "drums"), ("bass", "bass")]
KEEP_ALL = ("vocals", "drums", "bass")  # saem sempre, mesmo baixinho
SILENT = 1e-5  # -50 dB (roformerMlx.py usa o mesmo)
MIN_LEVEL_DB = -30.0  # na música inteira, contra a mistura
MIN_PEAK_DB = -18.0  # ou no trecho de 3 s mais forte (um solo curto)
MAX_SEC = 15 * 60  # medley longo não cabe na memória de um computador de 8 GB
DISK_PER_SEC = 13_000_000  # rascunho no disco por segundo de música
BAND_SCALE = 0.25  # clipStemSplit.ts: volume da banda no arquivo do Separar vozes
TWIN = 0.6  # acima disto, dois instrumentos são o mesmo som ouvido duas vezes


def free_gpu():
    """A placa divide a memória com o computador: devolve o que ela guardou para depois (a separação base pode ter
    usado a placa mesmo quando esta parte vai pelo processador)."""
    import gc

    import torch

    gc.collect()
    mps = getattr(torch.backends, "mps", None)
    if mps and mps.is_available():
        torch.mps.empty_cache()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def say(pct, text):
    print(f"VS_PCT {int(pct)} {text}", flush=True)


def keep_present(mix_rms, stats):
    """Instrumentos que a música tem. stats: {id: (rms, pico_3s, corr)} com corr = {id: correlação}."""
    loud = [k for k, (r, pk, _) in stats.items() if loud_enough(mix_rms, r, pk)]
    kept = []
    for k in sorted(loud, key=lambda k: -stats[k][0]):
        if all(stats[k][2].get(o, 0.0) < TWIN for o in kept):
            kept.append(k)
    return kept


def loud_enough(mix_rms, level, peak):
    import math

    db = lambda v: 20 * math.log10(v / (mix_rms + 1e-12) + 1e-9)  # noqa: E731
    return db(level) > MIN_LEVEL_DB or db(peak) > MIN_PEAK_DB


def peak_window(y, win=3 * SR):
    e = (y ** 2).mean(0)
    n = e.shape[0] // win
    return float(e[: n * win].view(n, win).mean(1).max().sqrt()) if n else float(e.mean().sqrt())


def one_voice(m, n_fft=4096, hop=1024):
    """Por quadro: quanto da energia cabe nos harmônicos de uma nota só. Uma voz fica perto de 0,9; coro, de 0,5."""
    import torch

    p = torch.stft(m, n_fft, hop, window=torch.hann_window(n_fft), return_complex=True).abs().pow(2)
    f = torch.arange(n_fft // 2 + 1) * SR / n_fft
    band = (f >= 80) & (f <= 3000)
    p, f = p[band], f[band]
    e = p.sum(0)
    notes = 80 * 2 ** (torch.arange(0, 301) / 96.0)
    h = f[None] / notes[:, None]
    near = (h - h.round()).abs() * notes[:, None] < torch.clamp(0.012 * f[None], min=16)
    comb = (near & (h > 0.5)).float()
    share = comb.mean(1, keepdim=True)
    return ((comb @ (p / (e + 1e-12)) - share) / (1 - share)).max(0).values, e


def split_second_voice(back):
    """(segunda voz, coro) a partir do backing: a soma é o próprio backing.

    Medido em gravações de dupla: a segunda voz é uma pessoa só, no centro do estéreo; o coro e as dobras ficam
    abertos. O que é igual nos dois lados vai para a segunda voz, se for uma voz só; o resto é coro. O aberto
    bem mais fraco que a voz naquele trecho é a ambiência dela, e fica com ela.
    """
    import torch
    import torch.nn.functional as F

    # voz gravada num lado só, ou deslocada: conta como centro, e volta para o lugar dela no fim
    side = back.pow(2).mean(1).sqrt()
    place = (side / side.max().clamp(min=1e-9)).clamp(min=0)
    tied = float((back[0] * back[1]).sum() / (back[0].norm() * back[1].norm()).clamp(min=1e-9))
    if float(place.min()) < 0.03:
        strong = back[int(side.argmax())][None].repeat(2, 1)
        second = split_second_voice(strong)[0] * place[:, None] if float(side.max()) > 1e-7 else torch.zeros_like(back)
        return second, back - second
    if tied > 0.9 and float(place.min()) < 0.9:
        second = split_second_voice(back / place[:, None])[0] * place[:, None]
        return second, back - second

    n_fft, hop, block, pad = 4096, 1024, 20 * SR // 1024 * 1024, 64 * 1024
    win = torch.hann_window(n_fft)
    n = back.shape[1]
    center = torch.zeros(n)
    frames = n // hop + 1
    solo, weight = torch.zeros(frames), torch.zeros(frames)
    smooth = lambda t: F.avg_pool2d(t[None, None], (3, 7), 1, (1, 3), count_include_pad=False)[0, 0]  # noqa: E731
    for i in range(0, n, block):
        a, b = max(0, i - pad), min(n, i + block + pad)
        x = back[:, a:b]
        if x.shape[1] < n_fft:
            x = F.pad(x, (0, n_fft - x.shape[1]))
        z = torch.stft(x, n_fft, hop, window=win, return_complex=True)
        same = 2 * smooth((z[0] * z[1].conj()).real) / (smooth(z[0].abs().pow(2)) + smooth(z[1].abs().pow(2)) + 1e-12)
        mask = ((same - 0.7) / 0.25).clamp(0, 1)
        c = torch.istft((z[0] + z[1]) / 2 * mask, n_fft, hop, window=win, length=x.shape[1])
        s, e = one_voice(c)
        end = min(n, i + block)
        center[i:end] = c[i - a:end - a]
        k0, k1 = i // hop, min(frames, (end + hop - 1) // hop)
        solo[k0:k1] = s[(i - a) // hop:][: k1 - k0]
        weight[k0:k1] = e[(i - a) // hop:][: k1 - k0]
    wide = back - center[None]

    def mean(t, sec):
        k = int(sec * SR / hop) // 2 * 2 + 1
        return F.avg_pool1d(t[None, None], k, 1, k // 2, count_include_pad=False)[0, 0]

    def level(y):
        return mean(F.avg_pool1d(F.pad(y.pow(2).mean(0), (0, frames * hop - n))[None, None], hop)[0, 0], 1.5)

    floor = 1e-9 + 1e-3 * float(back.pow(2).mean())
    ratio = 10 * torch.log10((level(wide) + floor * 0.1) / (level(center[None]) + floor))
    open_ = ((ratio + 8) / 4).clamp(0, 1)  # 0: só a ambiência da voz; 1: tem coro aberto
    score = mean(solo * weight, 3) / (mean(weight, 3) + 1e-9)
    alone = torch.where(mean(weight, 3) > 1e-9, ((score - 0.62) / 0.12).clamp(0, 1), torch.ones(frames))
    env = lambda t: F.interpolate(mean(t, 0.3)[None, None], size=frames * hop, mode="linear", align_corners=False)[0, 0, :n]  # noqa: E731
    open_, alone = env(open_), env(alone)
    choir = wide * torch.maximum(open_, 1 - alone) + center[None] * (1 - alone)
    return back - choir, choir


class Joiner:
    """Soma os pedaços de uma saída, com a emenda suave, e grava no rascunho conforme ficam prontos."""

    def __init__(self, path, starts, n):
        import torch

        self.fade = torch.ones(CHUNK)
        self.fade[:FADE] = torch.linspace(0, 1, FADE)
        self.fade[-FADE:] = torch.linspace(1, 0, FADE)
        self.starts, self.n, self.path = starts, n, path
        # o que ainda vai somar com o pedaço seguinte, e o peso disso: nada do tamanho da música
        self.tail, self.weight = torch.zeros(2, CHUNK), torch.zeros(CHUNK)
        self.file = open(path, "wb")

    def add(self, k, y):
        """`y`: o pedaço k desta saída, ou None em silêncio."""
        last = k == len(self.starts) - 1
        if y is not None:
            self.tail += y * self.fade
        self.weight += self.fade
        done = CHUNK if last else STEP
        (self.tail[:, :done] / self.weight[:done].clamp(min=1e-6)).t().contiguous().numpy().tofile(self.file)
        if last:
            self.file.close()
            self.tail = self.weight = None
        else:
            for t in (self.tail, self.weight):
                t[..., :CHUNK - STEP] = t[..., STEP:].clone()
                t[..., CHUNK - STEP:] = 0

    def read(self):
        import numpy as np
        import torch

        y = torch.from_numpy(np.fromfile(self.path, dtype=np.float32)).view(-1, 2)
        pad = CHUNK - STEP
        return y[pad:pad + self.n].t().contiguous()


def mlx_python():
    """O Python com o motor da Apple (MLX), só nos chips M; None se não tiver."""
    import importlib.util
    import platform

    if sys.platform != "darwin" or platform.machine() != "arm64" or os.environ.get("VS_AI_DEVICE") == "cpu":
        return None
    other = os.environ.get("VS_MLX_PYTHON")
    if other and os.path.exists(other):
        return other
    return sys.executable if importlib.util.find_spec("mlx") else None


def listen_mlx(python, pieces, heads, model_dir, joiners, report):
    """Todos os pedaços pelo roformerMlx.py (processo à parte)."""
    import subprocess
    import threading

    import torch

    keep = "".join("1" if name in KEEP_ALL else "0" for name, _ in heads)
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "roformerMlx.py")
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    proc = subprocess.Popen([python, "-B", script, model_dir, str(CHUNK), ",".join(h for _, h in heads), keep],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
    size = 2 * CHUNK * 4
    # travado de vez, não segura a separação: 3 minutos sem um pedaço e ele cai (o resto segue pelo torch)
    alive = [time.time()]

    def watch():
        while proc.poll() is None:
            if time.time() - alive[0] > 180:
                proc.kill()
                return
            time.sleep(2)

    threading.Thread(target=watch, daemon=True).start()

    def take(n):
        data = proc.stdout.read(n)
        if len(data) < n:
            raise RuntimeError("o motor da Apple parou")
        return data

    try:
        if take(7) != b"VSMLX1\n":
            raise RuntimeError("o motor da Apple não abriu")
        for k, p in pieces():
            proc.stdin.write(p.contiguous().numpy().tobytes())
            proc.stdin.flush()
            for name, _ in heads:
                y = None
                if take(1) == b"\1":
                    y = torch.frombuffer(bytearray(take(size)), dtype=torch.float32).view(2, -1)
                    if not bool(torch.isfinite(y).all()):
                        raise RuntimeError("conta inválida no motor da Apple")
                joiners[name].add(k, y)
            alive[0] = time.time()
            report(k + 1)
        proc.stdin.close()
        proc.wait(timeout=30)
    finally:
        if proc.poll() is None:
            proc.kill()


def listen_torch(pieces, count, heads, model_dir, device, bits, tmp, joiners, report):
    """O corpo ouve tudo (fica no disco) e depois cada saída é calculada: cabe em pouca memória."""
    import numpy as np
    import torch
    from roformer import Roformer

    dtype = torch.float16 if bits == 16 else torch.float32
    load = lambda name: torch.load(os.path.join(model_dir, name + ".pt"), map_location="cpu", weights_only=True)  # noqa: E731
    net = Roformer(load("corpo"), device, dtype, slab=8)
    for k, p in pieces():
        f = net.features(net.spec(p))
        if not bool(torch.isfinite(f).all()):
            raise RuntimeError("conta inválida na placa de vídeo")
        np.save(os.path.join(tmp, f"{k}.npy"), f.to("cpu", torch.float16).numpy())
        report((k + 1) * 0.8)
        free_gpu()
    for j, (name, head) in enumerate(heads):
        net.use_head(load(head))
        for k, p in pieces():
            z = net.spec(p)
            f = torch.from_numpy(np.load(os.path.join(tmp, f"{k}.npy"))).to(device, dtype)
            # abaixo de -50 dB do trecho o instrumento não toca: fica em silêncio
            floor = None if name in KEEP_ALL else float(torch.view_as_real(z).square().sum()) * SILENT
            y = net.stem(z, f, CHUNK, floor)
            if y is not None and not bool(torch.isfinite(y).all()):
                raise RuntimeError("conta inválida na placa de vídeo")
            joiners[name].add(k, y)
        free_gpu()
        report(count * (0.8 + 0.2 * (j + 1) / len(heads)))
    for k in range(count):
        os.remove(os.path.join(tmp, f"{k}.npy"))


def listen(x, heads, model_dir, where, tmp, pct, span, text):
    """O modelo ouve o áudio em pedaços e calcula as saídas `heads`: [(nome, saída do modelo)].
    Devolve a função que lê uma saída pelo nome."""
    import torch

    device, bits = where
    n = x.shape[1]
    pad = CHUNK - STEP
    wave = torch.nn.functional.pad(x[None], (pad, pad), mode="reflect" if n > pad else "constant")[0]
    starts = [i for i in range(0, wave.shape[1], STEP) if i < pad + n]  # depois disto nada chega à música

    def pieces():  # um de cada vez: não guarda a música duas vezes
        for k, i in enumerate(starts):
            p = wave[:, i:i + CHUNK]
            yield k, torch.nn.functional.pad(p, (0, CHUNK - p.shape[1]))

    clock = [time.time()]

    def report(done):
        left = (time.time() - clock[0]) / max(done, 1e-6) * (len(starts) - done)
        say(pct + span * done / len(starts), text + (f" (faltam cerca de {max(1, round(left / 60))} min)" if left > 40 else ""))

    def fresh():
        return {name: Joiner(os.path.join(tmp, name + ".f32"), starts, n) for name, _ in heads}

    python = mlx_python() if device == "mps" else None
    joiners = fresh()
    if python:
        try:
            listen_mlx(python, pieces, heads, model_dir, joiners, report)
            return lambda name: joiners[name].read()
        except Exception as err:  # noqa: BLE001 — segue pelo torch
            print(f"mlx: {err}, seguindo pelo torch", file=sys.stderr, flush=True)
            for j in joiners.values():
                j.file.close()
            joiners.clear()
            joiners.update(fresh())
            clock[0] = time.time()
    listen_torch(pieces, len(starts), heads, model_dir, device, bits, tmp, joiners, report)
    return lambda name: joiners[name].read()


def swap_folder(new, current):
    """`new` passa a ser `current`. Se não der, `current` fica como estava."""

    def move(a, b):
        for attempt in range(5):
            try:
                return os.rename(a, b)
            except OSError:  # no Windows o antivírus segura o arquivo por um instante
                if attempt == 4:
                    raise
                time.sleep(0.5)

    old = current + ".padrao"
    move(current, old)
    try:
        move(new, current)
    except OSError:
        move(old, current)
        raise
    shutil.rmtree(old, ignore_errors=True)


def crowd_windows(rest, size):
    """Trechos onde a plateia apareceria: o começo, o fim e os mais abertos e fortes do que sobrou."""
    import torch.nn.functional as F

    n = rest.shape[1]
    if n <= 12 * size:
        return None  # curto: ouve tudo
    side = F.avg_pool1d((rest[0] - rest[1]).pow(2)[None, None], size)[0, 0]
    top = side.topk(min(4, side.shape[0])).indices.tolist()
    return sorted({0, n - size, *(int(i) * size for i in top)})


def find_crowd(rest, mix_rms, model_dir, device):
    """A plateia que está em "Outros"; None sem ela ou sem o modelo (o VS sai do mesmo jeito)."""
    path = os.path.join(model_dir, "publico.pt")
    if not os.path.exists(path):
        return None
    try:
        import platform

        import torch
        from crowdNet import FRAMES, HOP, N_FFT, CrowdNet

        gain = 0.1 / max(1e-4, float(rest.pow(2).mean().sqrt()))  # alto demais, o modelo erra
        free_gpu()
        net = CrowdNet(path, device)
        size = HOP * (FRAMES - 1) - N_FFT
        if device == "mps" and platform.machine() != "arm64":
            # placa de Mac Intel: só vale se der o mesmo que o processador
            probe = rest[:, :size] * gain
            ref, got = CrowdNet(path, "cpu").music(probe), net.music(probe)
            if not float((ref - got).norm()) < 1e-2 * float(ref.norm() + 1e-9):
                net = CrowdNet(path, "cpu")
        spots = crowd_windows(rest, size)
        if spots is not None:
            # ouve antes só os trechos suspeitos: música de estúdio não paga a conta inteira
            heard = [rest[:, i:i + size] - net.music(rest[:, i:i + size] * gain) / gain for i in spots]
            if not any(loud_enough(mix_rms, 0.0, peak_window(p)) or loud_enough(mix_rms, float(p.pow(2).mean().sqrt()) * 1.4, 0.0) for p in heard):
                return None
        y = net.music(rest * gain, lambda k, n: say(95 + 3 * k / n, "Procurando o público")) / gain
        return rest - y if bool(torch.isfinite(y).all()) else None
    except Exception as err:  # noqa: BLE001 — sem a plateia separada, ela fica em Outros
        print(f"publico: {err}", file=sys.stderr, flush=True)
        return None


def check_room(x, folder):
    n = x.shape[1]
    if n > MAX_SEC * SR:
        raise RuntimeError(f"passa de {MAX_SEC // 60} minutos")
    if shutil.disk_usage(folder).free < int(n / SR * DISK_PER_SEC) + (1 << 30):
        raise RuntimeError("falta espaço no disco")


def split_voices(track, stems_dir, model_dir, where):
    """Separar vozes: um áudio só de voz vira primeira voz, segunda voz e, se tiver, o coro."""
    import soundfile as sf
    import torch

    data, rate = sf.read(track, dtype="float32", always_2d=True)
    if rate != SR:
        raise RuntimeError("áudio fora de 44,1 kHz")
    data = torch.from_numpy(data.T.copy())
    x = data[:2] if data.shape[0] > 1 else data.repeat(2, 1)
    # canais 3 e 4: o resto da música. Com ela em volta o modelo acha bem mais da segunda voz
    heard = x + data[2:4] / BAND_SCALE if data.shape[0] == 4 else x
    del data
    check_room(x, os.path.dirname(stems_dir))
    gain = 0.1 / max(1e-4, float(heard.pow(2).mean().sqrt()))  # o modelo espera o volume de uma música
    tmp = tempfile.mkdtemp(prefix="vs_avancado_", dir=os.path.dirname(stems_dir))
    try:
        read = listen(heard * gain, [("backing", "back-vocal")], model_dir, where, tmp, 5, 87, "Ouvindo as vozes")
        say(93, "Separando as vozes")
        back = read("backing") / gain
        rms = float(x.pow(2).mean().sqrt())
        has = lambda y: loud_enough(rms, float(y.pow(2).mean().sqrt()), peak_window(y))  # noqa: E731
        if not has(back):
            print("VS_AVANCADO_OK []", flush=True)
            return
        second, choir = split_second_voice(back)
        found = {"segunda": second, "backing": choir}
        # coro fraco perto da voz é resto da separação: fica com a segunda voz
        names = [k for k, y in found.items() if has(y) and (k == "segunda" or peak_window(y) > 0.2 * rms)] or ["segunda"]
        if len(names) == 1:
            found[names[0]] = back
        os.makedirs(stems_dir, exist_ok=True)
        write = lambda name, y: sf.write(os.path.join(stems_dir, name + ".wav"), y.numpy().T, SR, subtype="FLOAT")  # noqa: E731
        write("vocals", x - back)
        for k in names:
            write("x_" + k, found[k])
        print("VS_AVANCADO_OK " + json.dumps(names), flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def advanced(track, stems_dir, model_dir, where):
    import soundfile as sf
    import torch
    from demucs.separate import load_track

    x = load_track(track, 2, SR).float()
    n = x.shape[1]
    mix_rms = float(x.pow(2).mean().sqrt())
    check_room(x, os.path.dirname(stems_dir))
    tmp = tempfile.mkdtemp(prefix="vs_avancado_", dir=os.path.dirname(stems_dir))
    try:
        jobs = BASE + EXTRAS
        get = listen(x, jobs, model_dir, where, tmp, 20, 74, "Ouvindo cada instrumento da música")
        out = lambda name: os.path.join(stems_dir, name + ".wav")  # noqa: E731
        stats = {}
        small = {}  # versão leve (mono, 1/8) só para ver se dois instrumentos são o mesmo som
        for name, _ in EXTRAS:
            y = get(name)
            level, peak = float(y.pow(2).mean().sqrt()), peak_window(y)
            if not loud_enough(mix_rms, level, peak):
                continue  # a música não tem este instrumento
            small[name] = torch.nn.functional.avg_pool1d(y.mean(0)[None, None], 8)[0, 0]
            stats[name] = (level, peak, {})
        for a in small:
            for b in small:
                if a != b:
                    d = (small[a].norm() * small[b].norm()).clamp(min=1e-9)
                    stats[a][2][b] = float((small[a] * small[b]).sum().abs() / d)
        kept = keep_present(mix_rms, stats)

        say(95, "Montando as faixas")

        def demucs(name):
            y = torch.from_numpy(sf.read(out(name), dtype="float32", always_2d=True)[0].T.copy())[:, :n]
            return torch.nn.functional.pad(y, (0, n - y.shape[1]))

        rest = x.clone()
        ready = os.path.join(tmp, "pronto")
        os.makedirs(ready)

        def write(name, y):
            sf.write(os.path.join(ready, name + ".wav"), y.numpy().T, SR, subtype="FLOAT")

        for name in ("drums", "bass"):
            y = (get(name) + demucs(name)) / 2
            rest -= y
            write(name, y)
        vocal = get("vocals")
        rest -= vocal
        if "backing" in kept:
            # a segunda voz fica na Guia, com a primeira; no Backing Vocal entra só o coro
            choir = split_second_voice(get("backing"))[1]
            if loud_enough(mix_rms, float(choir.pow(2).mean().sqrt()), peak_window(choir)):
                write("x_backing", choir)
                vocal = vocal - choir
            else:
                kept.remove("backing")
        write("vocals", vocal)
        for name in kept:
            if name == "backing":
                continue
            y = get(name)
            rest -= y
            write("x_" + name, y)
        # gritos e palmas do ao vivo: caem quase todos no que sobrou dos instrumentos
        crowd = find_crowd(rest, mix_rms, model_dir, where[0])
        if crowd is not None:
            level, peak = float(crowd.pow(2).mean().sqrt()), peak_window(crowd)
            if loud_enough(mix_rms, level, peak):
                write("x_publico", crowd)
                rest -= crowd
                kept = kept + ["publico"]
        write("other", rest)
        # só agora troca as faixas do modo Padrão, a pasta inteira de uma vez: ou vale uma, ou a outra
        swap_folder(ready, stems_dir)
        print("VS_AVANCADO_OK " + json.dumps(kept), flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    import aiDevice
    import stemRunner
    import torch

    argv = sys.argv
    out, model_dir, track = argv[argv.index("-o") + 1], argv[argv.index("-m") + 1], argv[-1]
    voices = "--vozes" in argv
    aiDevice.tune_cpu()
    if voices:
        os.makedirs(out, exist_ok=True)
        os.makedirs(os.path.join(out, "htdemucs_6s"), exist_ok=True)
    print("VS_FASE demucs", flush=True)
    if not voices:
        sys.argv = [argv[0], "-o", out, track]
        stemRunner.main()
    print("VS_FASE instrumentos", flush=True)
    stems_dir = os.path.join(out, "htdemucs_6s", os.path.splitext(os.path.basename(track))[0])
    where = aiDevice.pick_advanced()
    for spot in ([where, ("cpu", 32)] if where[0] != "cpu" else [where]):
        dev = spot[0]
        try:
            free_gpu()
            with torch.inference_mode():
                (split_voices if voices else advanced)(track, stems_dir, model_dir, spot)
            return
        except Exception as err:  # noqa: BLE001 — o modo Padrão já está pronto
            print(f"{dev}: {err}", file=sys.stderr, flush=True)
            if dev == "cpu":
                print("VS_AVANCADO_FALHOU " + str(err).replace("\n", " ")[:200], flush=True)


if __name__ == "__main__":
    main()
