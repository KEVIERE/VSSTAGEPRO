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


def _begin_test(key, known):
    """Marca antes de testar: se o teste derrubar tudo, não fica tentando para sempre. Interrompido (a pessoa criou um
    VS ou fechou o programa no meio), ainda tenta outras duas vezes."""
    tries = int(known[8:]) if isinstance(known, str) and known.startswith("testando") else 0
    if tries >= 3:
        _write_state(key, "cpu")
        return False
    _write_state(key, f"testando{tries + 1}")
    return True


def undecided():
    """Mac Intel com placa que ainda não passou pelos testes (pick e pick_advanced decidem na primeira separação)."""
    try:
        import torch

        mps = getattr(torch.backends, "mps", None)
        if sys.platform != "darwin" or platform.machine() == "arm64" or not mps or not mps.is_available():
            return False
        ver = f"{platform.mac_ver()[0]}|{torch.__version__}"
        return _read_state(f"mps-intel2|{ver}") not in ("mps", "cpu") or _read_state(f"avancado-intel|{ver}") not in ("mps16", "mps32", "cpu")
    except Exception:  # noqa: BLE001
        return False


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
    key = f"mps-intel2|{platform.mac_ver()[0]}|{torch.__version__}"
    known = _read_state(key)
    if known in ("mps", "cpu"):
        return known
    if not probe or not _state_path():
        return "cpu"
    if not _begin_test(key, known):
        return "cpu"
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


def pick_advanced(probe=True):
    """Onde roda o modelo do Avançado: (dispositivo, bits). É outro modelo: a placa que serve para o Demucs pode
    não servir para ele, e o contrário também. Em Mac Intel com placa, um teste próprio decide entre a placa em 16
    ou 32 bits e o processador, e a resposta fica guardada."""
    forced = os.environ.get(FORCE_ENV)
    if forced:
        return (forced, 32 if forced == "cpu" else 16)
    import torch

    if torch.cuda.is_available():
        return ("cuda", 16)
    mps = getattr(torch.backends, "mps", None)
    if sys.platform != "darwin" or not mps or not mps.is_available():
        return ("cpu", 32)
    if platform.machine() == "arm64":
        return ("mps", 16)
    key = f"avancado-intel|{platform.mac_ver()[0]}|{torch.__version__}"
    choices = {"mps16": ("mps", 16), "mps32": ("mps", 32), "cpu": ("cpu", 32)}
    known = _read_state(key)
    if known in choices:
        return choices[known]
    if not probe or not _state_path():
        return ("cpu", 32)
    if not _begin_test(key, known):
        return ("cpu", 32)
    result = "cpu"
    try:
        done = subprocess.run([sys.executable, "-I", os.path.abspath(__file__), "--avancado"], capture_output=True, timeout=240,
                              env={**os.environ, "PYTORCH_ENABLE_MPS_FALLBACK": "1"})
        for name in ("mps16", "mps32"):
            if done.returncode == 0 and f"VS_AVANCADO_EM {name}".encode() in done.stdout:
                result = name
    except Exception:  # noqa: BLE001
        result = "cpu"
    _write_state(key, result)
    return choices[result]


def _advanced_test():
    """O corpo do modelo Avançado (uma camada de cada lado) no processador e na placa: mesma conta, e mais rápido?"""
    import time

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import torch
    from roformer import Roformer
    from speedTest import random_body

    tune_cpu()
    torch.manual_seed(1)
    body = random_body()
    wave = torch.randn(2, 441000) * 0.1

    def run(device, dtype):
        net = Roformer(body, device, dtype, slab=8)
        z = net.spec(wave)
        fast, out = None, None
        for _ in range(2):
            t = time.time()
            out = net.features(z).float().cpu()
            t = time.time() - t
            fast = t if fast is None else min(fast, t)
        return out, fast

    with torch.inference_mode():
        ref, cpu = run("cpu", torch.float32)
        best = ("cpu", 0.8 * cpu)
        for name, dtype, limit in (("mps16", torch.float16, 2e-2), ("mps32", torch.float32, 1e-3)):
            try:
                got, took = run("mps", dtype)
            except RuntimeError:
                continue
            err = float((got - ref).norm() / ref.norm())
            if err == err and err < limit and took < best[1]:
                best = (name, took)
    print("VS_AVANCADO_EM " + best[0], flush=True)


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
    _advanced_test() if "--avancado" in sys.argv else _self_test()
