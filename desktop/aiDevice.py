"""Onde a IA roda neste computador: placa de vídeo quando dá, processador quando não dá.

Apple Silicon: a placa (MPS) faz a separação em um terço do tempo, com o mesmo resultado.
Mac Intel com placa: o MPS existe, mas em algumas placas sai errado ou mais lento que o processador.
Só vale depois de um teste curto noutro processo (se a placa travar, não leva a separação junto); a
resposta fica guardada, o teste roda uma vez.
Windows e Linux: CUDA se o motor tiver; senão, processador.
"""
import json
import os
import platform
import subprocess
import sys

STATE_ENV = "VS_AI_DEVICE_STATE"
FORCE_ENV = "VS_AI_DEVICE"


def tune_cpu():
    """Números minúsculos (silêncio) deixam o processador Intel muito mais lento: viram zero."""
    import torch

    try:
        torch.set_flush_denormal(True)
    except Exception:  # noqa: BLE001 — só deixa de ganhar velocidade
        pass


def _state_path():
    return os.environ.get(STATE_ENV) or ""


def _read_state(key):
    try:
        with open(_state_path()) as f:
            return json.load(f).get(key)
    except Exception:  # noqa: BLE001
        return None


def _write_state(key, value):
    path = _state_path()
    if not path:
        return
    try:
        data = {}
        if os.path.isfile(path):
            with open(path) as f:
                data = json.load(f)
        data[key] = value
        with open(path, "w") as f:
            json.dump(data, f)
    except Exception:  # noqa: BLE001
        pass


def pick(probe=True):
    """'mps', 'cuda' ou 'cpu'."""
    forced = os.environ.get(FORCE_ENV)
    if forced:
        return forced
    import torch

    if torch.cuda.is_available():
        return "cuda"
    mps = getattr(torch.backends, "mps", None)
    if sys.platform != "darwin" or not mps or not mps.is_available():
        return "cpu"
    if platform.machine() == "arm64":
        return "mps"
    key = f"mps-intel|{platform.mac_ver()[0]}|{torch.__version__}"
    known = _read_state(key)
    if known in ("mps", "cpu"):
        return known
    if not probe or not _state_path():
        return "cpu"
    # marca antes: se o teste derrubar tudo, a próxima vez já vai pelo processador
    _write_state(key, "cpu")
    result = "cpu"
    try:
        done = subprocess.run([sys.executable, "-I", os.path.abspath(__file__)], capture_output=True, timeout=180,
                              env={**os.environ, "PYTORCH_ENABLE_MPS_FALLBACK": "1"})
        if done.returncode == 0 and b"VS_MPS_OK" in done.stdout:
            result = "mps"
    except Exception:  # noqa: BLE001
        result = "cpu"
    _write_state(key, result)
    return result


def _self_test():
    """A placa faz a mesma conta que o processador, e mais rápido? (a própria separação, 8 s de som)"""
    import time

    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    tune_cpu()
    model = get_model("htdemucs_6s")
    model.eval()
    torch.manual_seed(1)
    t = torch.arange(44100 * 8) / 44100
    tone = sum(torch.sin(2 * torch.pi * f * t) for f in (82.0, 220.0, 660.0)) * 0.1
    x = torch.stack([tone, tone])[None] + 0.02 * torch.randn(1, 2, 44100 * 8)
    with torch.no_grad():
        a = time.time()
        ref = apply_model(model, x, device="cpu", shifts=0, split=False)
        cpu = time.time() - a
        apply_model(model, x, device="mps", shifts=0, split=False)
        a = time.time()
        got = apply_model(model, x, device="mps", shifts=0, split=False).cpu()
        mps = time.time() - a
    err = float(((got - ref) ** 2).mean() / ((ref ** 2).mean() + 1e-12))
    if err == err and err < 1e-3 and mps < 0.8 * cpu:
        print("VS_MPS_OK", flush=True)


if __name__ == "__main__":
    _self_test()
