"""Separação da música em faixas (Demucs htdemucs_6s), pela placa de vídeo quando o computador tem.

O comando do Demucs usa só o processador fora das placas NVIDIA: num M2, 98 s para 2 min 33 s de música,
contra 32 s pela placa. Este programa escolhe onde rodar (aiDevice.py) e, se a placa falhar no meio,
recomeça no processador.

As faixas saem em WAV de 32 bits com vírgula, no volume exato: o Demucs abaixava sozinho cada faixa que
passava do pico (a bateria perdia 3 dB numa música alta) e gravava em 16 bits.

Com --playback saem só duas faixas: vocals.wav e other.wav, a música sem a voz (as duas somam a música).

Uso: python stemRunner.py -o pasta [--playback] musica   (mesma pasta de saída do Demucs: pasta/htdemucs_6s/<nome>/)
"""
import os
import sys

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def instrumental(track, folder):
    """A música menos a voz, no lugar da soma que o Demucs grava: as duas faixas somam a música exata."""
    import soundfile as sf
    import torch
    from demucs.separate import load_track

    x = load_track(track, 2, 44100).float()
    voice = torch.from_numpy(sf.read(os.path.join(folder, "vocals.wav"), dtype="float32", always_2d=True)[0].T.copy())
    n = min(x.shape[1], voice.shape[1])
    x[:, :n] -= voice[:, :n]
    sf.write(os.path.join(folder, "other.wav"), x.numpy().T, 44100, subtype="FLOAT")
    os.remove(os.path.join(folder, "no_vocals.wav"))


def main():
    import aiDevice
    import torch
    from demucs import separate

    aiDevice.tune_cpu()
    save = separate.save_audio

    def keep_level(wav, path, samplerate, **kw):
        return save(wav, path, samplerate, **{**kw, "clip": "none", "as_float": True})

    separate.save_audio = keep_level
    out, track = sys.argv[sys.argv.index("-o") + 1], sys.argv[-1]
    playback = "--playback" in sys.argv
    two = ["--two-stems", "vocals"] if playback else []
    device = aiDevice.pick()
    for dev in ([device, "cpu"] if device != "cpu" else ["cpu"]):
        # no processador, 10% de sobreposição no lugar de 25% (a própria documentação do Demucs indica):
        # um sexto a menos de conta
        overlap = "0.1" if dev == "cpu" else "0.25"
        print(f"motor: {dev}", file=sys.stderr, flush=True)
        try:
            with torch.inference_mode():
                separate.main(["-n", "htdemucs_6s", "-d", dev, "--overlap", overlap, *two, "-o", out, track])
            if playback:
                instrumental(track, os.path.join(out, "htdemucs_6s", os.path.splitext(os.path.basename(track))[0]))
            return
        except (RuntimeError, NotImplementedError) as err:
            if dev == "cpu":
                raise
            print(f"placa de vídeo falhou ({err}), seguindo no processador", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
