"""Mede este computador: quanto a IA leva por segundo de música, em cada parte da separação.

Roda as contas de verdade num trecho curto (pesos sorteados onde o modelo não está baixado: o tempo é o mesmo).
Saída: uma linha VS_VELOCIDADE {...} com os segundos de conta por segundo de música.

Uso: python speedTest.py [-m pasta_do_modelo_avancado]
"""
import json
import os
import sys
import time

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

SR = 44100
LAYERS = 12


def random_body():
    """Corpo do modelo Avançado com uma camada só e números sorteados (a conta não depende deles)."""
    import torch
    from roformer import BANDS

    r = lambda *s: torch.randn(*s) * 0.02  # noqa: E731
    p = {"final_norm.gamma": torch.ones(256)}
    for i, b in enumerate(BANDS):
        k = f"band_split.to_features.{i}"
        p[k + ".0.gamma"], p[k + ".1.weight"], p[k + ".1.bias"] = torch.ones(4 * b), r(256, 4 * b), r(256)
    for a in (0, 1):
        k = f"layers.0.{a}.layers.0"
        p.update({k + ".0.norm.gamma": torch.ones(256), k + ".0.to_qkv.weight": r(1536, 256), k + ".0.to_gates.weight": r(8, 256),
                  k + ".0.to_gates.bias": r(8), k + ".0.to_out.0.weight": r(256, 512), k + ".1.net.0.gamma": torch.ones(256),
                  k + ".1.net.1.weight": r(1024, 256), k + ".1.net.1.bias": r(1024), k + ".1.net.4.weight": r(256, 1024), k + ".1.net.4.bias": r(256)})
    return p


def sync(device):
    import torch

    if device == "mps":
        torch.mps.synchronize()
    elif device == "cuda":
        torch.cuda.synchronize()


def best(fn, device, rounds):
    """Menor tempo: a primeira vez aquece."""
    fast = None
    for _ in range(rounds):
        t = time.time()
        fn()
        sync(device)
        t = time.time() - t
        fast = t if fast is None else min(fast, t)
    return fast


def mlx_seconds(model_dir):
    """Um pedaço de verdade no motor da Apple; None sem ele ou sem o modelo baixado."""
    import subprocess

    from stemAdvanced import BASE, CHUNK, EXTRAS, mlx_python

    python = mlx_python()
    heads = [h for _, h in BASE + EXTRAS]
    if not python or not model_dir or not os.path.exists(os.path.join(model_dir, "corpo.pt")):
        return None
    import torch

    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "roformerMlx.py")
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    proc = subprocess.Popen([python, "-B", script, model_dir, str(CHUNK), ",".join(heads), "1" * len(heads)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
    try:
        if proc.stdout.read(7) != b"VSMLX1\n":
            return None
        data = (torch.randn(2, CHUNK) * 0.1).numpy().tobytes()
        took = None
        for _ in range(2):
            t = time.time()
            proc.stdin.write(data)
            proc.stdin.flush()
            for _ in heads:
                if proc.stdout.read(1) == b"\1":
                    proc.stdout.read(2 * CHUNK * 4)
            took = time.time() - t
        return took
    except Exception:  # noqa: BLE001 — sem ele, vale a medida do torch
        return None
    finally:
        proc.kill()


def main():
    import aiDevice
    import torch

    aiDevice.tune_cpu()
    # sem os testes da placa (até 7 min num Mac Intel): vale o que a última separação já decidiu, senão o processador
    device = aiDevice.pick(probe=False)
    # Mac Intel com placa ainda não testada: a medida é do processador e vale só até a primeira separação decidir
    provisional = aiDevice.undecided()
    out = {"device": device, "threads": torch.get_num_threads(), "provisional": provisional}
    begin = time.time()
    from demucs.pretrained import get_model

    model = get_model("htdemucs_6s")
    model = getattr(model, "models", [model])[0].eval().to(device)
    out["load"] = round(time.time() - begin, 2)
    n = int(7.8 * SR)
    x = torch.randn(1, 2, n).to(device) * 0.1
    with torch.inference_mode():
        # no processador a primeira passada já vale (aquece junto): a segunda dobrava o tempo num Intel
        t = best(lambda: model(x), device, 1 if device == "cpu" else 3)
        # o passo entre trechos é o do stemRunner.py
        out["demucs"] = round(t / (7.8 * (0.9 if device == "cpu" else 0.75)), 4)
        del model, x
        if device == "mps":
            torch.mps.empty_cache()
        from roformer import Roformer
        from stemAdvanced import CHUNK, STEP

        step = STEP / SR
        fast = mlx_seconds(sys.argv[sys.argv.index("-m") + 1]) if "-m" in sys.argv and device == "mps" else None
        if fast:
            out["mlx"] = True
            out["advanced"] = round(fast / step, 4)
        else:
            spot, bits = aiDevice.pick_advanced(probe=False)
            out["advancedDevice"] = spot
            net = Roformer(random_body(), spot, torch.float16 if bits == 16 else torch.float32, slab=8)
            z = net.spec(torch.randn(2, CHUNK) * 0.1)
            t = best(lambda: net.features(z), spot, 1 if spot == "cpu" else 2)
            # as 12 camadas e mais um quarto para as saídas dos instrumentos (medido)
            out["advanced"] = round(t * LAYERS * 1.25 / step, 4)
    print("VS_VELOCIDADE " + json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
