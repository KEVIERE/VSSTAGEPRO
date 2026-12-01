"""Leitor de estrutura do VS Stage: ouve a música no próprio computador e diz, quadro a quadro, onde
uma parte vira outra e quanto cada trecho parece intro, verso, refrão, ponte, solo, instrumental,
parada ou final. Roda no Python embutido no instalador (desktop/ai-engine), sem internet e sem custo.

Modelo: All-In-One (Taejun Kim e Juhan Nam), código e pesos sob licença MIT, na versão sem NATTEN
do pacote all-in-one-infer (roda só no processador, em Mac Intel, Apple Silicon e Windows).
Os 8 pesos (11 MB) vão dentro do instalador, conferidos pelo SHA-256 (structure-model.json).

Etapas:
  1. Quatro faixas: baixo, bateria, outros e voz. Com --in (a música inteira), o Demucs separa
     (htdemucs_6s, os mesmos pesos da separação de faixas; guitarra e piano entram em "outros").
     Com --stems, as faixas do VS já vêm separadas e a separação é pulada (bem mais rápido).
  2. Espectrograma de cada faixa (o mesmo do treino do modelo).
  3. Os 8 modelos ouvem e a média deles sai em 20 quadros por segundo.

As bordas no compasso e os nomes finais (verso numerado, pré-refrão, solo pela faixa de solos) ficam
no programa (src/lib/songStructure.ts), que conhece a grade e as faixas do VS.

Uso: python3 -I structureReader.py (--in musica.wav | --stems pasta) --weights pasta --out saida.json
A última linha impressa é um JSON: {"ok": true, ...} ou {"ok": false, "error": "..."}.
"""
import argparse
import json
import os
import sys
import time
import types

# Apple Silicon: a separação roda na placa de vídeo (MPS), mais que o dobro da velocidade no M2, com
# a mesma conta. Operação que a placa não tiver volta sozinha para o processador.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

SR = 44100
FPS = 100
OUT_FPS = 20
VOICE_FPS = 40
VOICE_COEFS = 13
STEMS = ["bass", "drums", "other", "vocals"]
LABELS = ["start", "end", "intro", "outro", "break", "bridge", "inst", "solo", "verse", "chorus"]
WEIGHT_FILES = [
    "harmonix-fold0-0vra4ys2.pth",
    "harmonix-fold1-3ozjhtsj.pth",
    "harmonix-fold2-gmgo0nsy.pth",
    "harmonix-fold3-i92b7m8p.pth",
    "harmonix-fold4-1bql5qo0.pth",
    "harmonix-fold5-x4z5zeef.pth",
    "harmonix-fold6-x7t226rq.pth",
    "harmonix-fold7-qwwskhg6.pth",
]


def say(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def progress(step, pct=None):
    msg = {"progress": step}
    if pct is not None:
        msg["pct"] = round(max(0.0, min(1.0, pct)), 3)
    say(msg)


def open_model_package():
    """Abre só as partes do all-in-one-infer que a análise usa. O __init__ do pacote puxa gráficos,
    sonificação e o separador dele (matplotlib, librosa, demucs-infer), que o motor não tem; e o
    config registra a estrutura no Hydra, que aqui não serve para nada."""
    import importlib.util

    spec = importlib.util.find_spec("allin1_infer")
    if spec is None or not spec.submodule_search_locations:
        raise RuntimeError("o motor de IA não tem o leitor de estrutura (all-in-one-infer)")
    pkg = types.ModuleType("allin1_infer")
    pkg.__path__ = list(spec.submodule_search_locations)
    sys.modules["allin1_infer"] = pkg
    if "hydra" not in sys.modules:
        class _Store:
            @staticmethod
            def instance():
                return _Store()

            def store(self, *a, **k):
                pass

        hydra = types.ModuleType("hydra")
        core = types.ModuleType("hydra.core")
        store = types.ModuleType("hydra.core.config_store")
        store.ConfigStore = _Store
        hydra.core = core
        core.config_store = store
        sys.modules.update({"hydra": hydra, "hydra.core": core, "hydra.core.config_store": store})
    from allin1_infer.models.allinone import AllInOne
    from allin1_infer.models.ensemble import Ensemble
    return AllInOne, Ensemble


def read_wav(path):
    import numpy as np
    import soundfile as sf

    data, sr = sf.read(path, dtype="float32", always_2d=True)
    return np.ascontiguousarray(data.T), sr


def resample(x, sr_from, sr_to):
    if sr_from == sr_to:
        return x
    import torch
    import torchaudio.functional as F

    return F.resample(torch.from_numpy(x), sr_from, sr_to).numpy()


def separate(path):
    """Separa a música inteira com o htdemucs_6s do motor e junta em baixo/bateria/outros/voz."""
    import numpy as np
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    import demucs.apply as dapply

    progress("separate", 0.02)

    class Tracked:
        """No lugar da barra de texto do Demucs: cada pedaço separado vira andamento para a tela."""

        def __init__(self, items, **_kw):
            self.items = list(items)

        def __iter__(self):
            n = max(1, len(self.items))
            for i, item in enumerate(self.items):
                progress("separate", 0.02 + 0.58 * i / n)
                yield item

    dapply.tqdm = types.SimpleNamespace(tqdm=Tracked)
    model = get_model("htdemucs_6s")
    model.eval()
    wav, sr = read_wav(path)
    if wav.shape[0] == 1:
        wav = np.concatenate([wav, wav], 0)
    wav = resample(wav[:2], sr, model.samplerate)
    ref = wav.mean(0)
    mean, std = float(ref.mean()), float(ref.std()) or 1.0
    x = torch.from_numpy((wav - mean) / std)
    import aiDevice

    aiDevice.tune_cpu()
    picked = aiDevice.pick()
    devices = [picked, "cpu"] if picked != "cpu" else ["cpu"]
    out = None
    for device in devices:
        try:
            with torch.no_grad():
                out = apply_model(model, x[None], device=device, split=True, overlap=0.1, progress=True)[0].cpu()
            break
        except Exception as err:  # noqa: BLE001
            if device == devices[-1]:
                raise
            say({"note": f"placa de vídeo falhou ({type(err).__name__}), seguindo no processador"})
    out = (out * std + mean).numpy()
    by = {name: out[i] for i, name in enumerate(model.sources)}
    other = sum(by[n] for n in ("other", "guitar", "piano") if n in by)
    stems = {"bass": by["bass"], "drums": by["drums"], "other": other, "vocals": by["vocals"]}
    progress("separate", 0.6)
    return {k: resample(v.mean(0, keepdims=True), model.samplerate, SR)[0] for k, v in stems.items()}


def read_stems(folder):
    out = {}
    for name in STEMS:
        wav, sr = read_wav(os.path.join(folder, f"{name}.wav"))
        out[name] = resample(wav.mean(0, keepdims=True), sr, SR)[0]
    n = max(len(v) for v in out.values())
    import numpy as np

    return {k: np.pad(v, (0, n - len(v))) for k, v in out.items()}


def spectrogram(stems):
    """O mesmo espectrograma do treino: mono em 16 bits, 44,1 kHz, 100 quadros por segundo."""
    import numpy as np
    from madmom_infer.audio.signal import FramedSignalProcessor, Signal
    from madmom_infer.audio.spectrogram import FilteredSpectrogramProcessor, LogarithmicSpectrogramProcessor
    from madmom_infer.audio.stft import ShortTimeFourierTransformProcessor
    from madmom_infer.processors import SequentialProcessor

    proc = SequentialProcessor([
        FramedSignalProcessor(frame_size=2048, fps=FPS),
        ShortTimeFourierTransformProcessor(),
        FilteredSpectrogramProcessor(num_bands=12, fmin=30, fmax=17000, norm_filters=True),
        LogarithmicSpectrogramProcessor(mul=1, add=1),
    ])
    specs = []
    for name in STEMS:
        pcm = (np.clip(stems[name], -1, 1) * 32767).astype(np.int16)
        specs.append(proc(Signal(pcm, sample_rate=SR)))
    return np.stack(specs)


def mel_bank(n_mels, n_fft, sr, lo, hi):
    import numpy as np

    to_mel = lambda f: 2595 * np.log10(1 + f / 700)  # noqa: E731
    points = 700 * (10 ** (np.linspace(to_mel(lo), to_mel(hi), n_mels + 2) / 2595) - 1)
    bins = np.floor((n_fft + 1) * points / sr).astype(int)
    bank = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for k in range(n_mels):
        a, c, d = bins[k], bins[k + 1], bins[k + 2]
        for x in range(a, c):
            bank[k, x] = (x - a) / max(1, c - a)
        for x in range(c, d):
            bank[k, x] = (d - x) / max(1, d - c)
    return bank


def voice_features(vocals):
    """O som da voz quadro a quadro (coeficientes de mel, vezes 10, em inteiros) e o volume dela em dB.
    O programa compara um compasso com o outro por aqui: a letra que volta igual é o refrão
    (src/lib/songParts.ts)."""
    import numpy as np
    import torch

    n_fft, hop = 2048, 441
    x = torch.from_numpy(np.ascontiguousarray(vocals))
    # em pedaços de 60 s: a música inteira de uma vez ocupava memória demais num Mac de 8 GB
    bank = mel_bank(40, n_fft, SR, 120, 8000)
    dct = np.array([[np.cos(np.pi * k * (2 * i + 1) / 80) for i in range(40)] for k in range(1, VOICE_COEFS + 1)], dtype=np.float32) * np.sqrt(2 / 40)
    feats, levels = [], []
    win = torch.hann_window(n_fft)
    size = 60 * SR
    for at in range(0, len(x), size):
        piece = x[at: at + size]
        if len(piece) < n_fft:
            piece = torch.nn.functional.pad(piece, (0, n_fft - len(piece)))
        spec = torch.stft(piece, n_fft, hop, window=win, center=True, return_complex=True).abs().numpy()
        spec = spec[:, : int(np.ceil(min(size, len(x) - at) / hop))] / (n_fft / 4)
        feats.append(dct @ np.log(bank @ spec + 1e-4))
        levels.append(20 * np.log10(np.sqrt((spec ** 2).mean(0)) + 1e-9))
    feat, level = np.concatenate(feats, 1), np.concatenate(levels)
    count = int(feat.shape[1] * VOICE_FPS / 100)
    edges = (np.arange(count + 1) * 100 / VOICE_FPS).astype(int)
    out = [[int(round(float(v) * 10)) for v in feat[:, a:max(a + 1, b)].mean(1)] for a, b in zip(edges[:-1], edges[1:])]
    db = [round(float(level[a:max(a + 1, b)].mean()), 1) for a, b in zip(edges[:-1], edges[1:])]
    return out, db


def is_sung(vocals):
    """A voz canta de verdade em boa parte da música? (então as partes saem da letra, e um modelo basta)"""
    import numpy as np

    hop = SR // 10
    n = len(vocals) // hop
    if n == 0:
        return False
    level = np.sqrt((vocals[: n * hop].reshape(n, hop) ** 2).mean(1)) + 1e-9
    ref = np.percentile(level, 90)
    return ref > 0.005 and float((level > ref * 0.15).mean()) > 0.25


def load_models(weights, names=None):
    import torch
    from omegaconf import OmegaConf

    AllInOne, Ensemble = open_model_package()
    models = []
    for name in names or WEIGHT_FILES:
        ckpt = torch.load(os.path.join(weights, name), map_location="cpu")
        model = AllInOne(OmegaConf.create(ckpt["config"]))
        model.load_state_dict(ckpt["state_dict"])
        model.eval()
        models.append(model)
    ensemble = Ensemble(models)
    ensemble.eval()
    return ensemble


def pool(x, step, how):
    import numpy as np

    n = x.shape[-1] // step
    if n == 0:
        return x
    y = x[..., : n * step].reshape(*x.shape[:-1], n, step)
    return y.max(-1) if how == "max" else y.mean(-1)


def main():
    ap = argparse.ArgumentParser()
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--in", dest="inp")
    src.add_argument("--stems")
    ap.add_argument("--weights", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    t0 = time.time()

    import numpy as np
    import torch

    torch.set_num_threads(max(1, (os.cpu_count() or 2) - 1))
    stems = separate(args.inp) if args.inp else read_stems(args.stems)
    progress("spectrogram", 0.65)
    spec = spectrogram(stems)
    progress("model", 0.7)
    # medido em 10 músicas: 1 modelo acerta o mesmo que 8 quando há voz, em um oitavo do tempo
    model = load_models(args.weights, WEIGHT_FILES[:1] if is_sung(stems["vocals"]) else None)
    with torch.no_grad():
        out = model(torch.from_numpy(spec).unsqueeze(0))
    section = torch.sigmoid(out.logits_section[0]).numpy()
    function = torch.softmax(out.logits_function[0], dim=0).numpy()
    step = FPS // OUT_FPS
    voice_feat, voice_db = voice_features(stems["vocals"])
    result = {
        "fps": OUT_FPS,
        "labels": LABELS,
        "section": [round(float(v), 4) for v in pool(section, step, "max")],
        "function": [[round(float(v), 4) for v in row] for row in pool(function, step, "mean").T],
        "vocals": [round(float(v), 4) for v in pool(np.abs(stems["vocals"])[None], SR // OUT_FPS, "mean")[0]],
        "voiceFps": VOICE_FPS,
        "voiceFeat": voice_feat,
        "voiceDb": voice_db,
        "seconds": round(time.time() - t0, 1),
    }
    with open(args.out, "w") as f:
        json.dump(result, f)
    progress("done", 1.0)
    say({"ok": True, "seconds": result["seconds"]})


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # noqa: BLE001
        say({"ok": False, "error": f"{type(err).__name__}: {err}"})
        sys.exit(1)
