"""Mede quanto tempo o Demucs htdemucs_6s leva para separar 60 s de áudio neste computador.

Uso:
  python medir-motor-ia.py gerar pasta              (cria pasta/teste.wav, 60 s)
  python medir-motor-ia.py torch pasta/teste.wav    (PyTorch + demucs 4.0.1, como o VS Stage hoje)
  python medir-motor-ia.py onnx pasta/teste.wav PROVEDOR   (demucs-onnx; cpu, openvino, dml...)

Imprime uma linha "MEDIDA {json}" com o tempo e a memória máxima.
"""
import json
import os
import platform
import sys
import time


def processador():
    if sys.platform == "win32":
        return platform.processor()
    try:
        import subprocess
        return subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True).stdout.strip()
    except Exception:  # noqa: BLE001
        return platform.processor()


def memoria_max_mb():
    try:
        import psutil
        return round(psutil.Process().memory_info().peak_wset / 2**20) if sys.platform == "win32" else None
    except Exception:  # noqa: BLE001
        pass
    try:
        import resource
        r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return round(r / 2**20) if sys.platform == "darwin" else round(r / 2**10)
    except Exception:  # noqa: BLE001
        return None


def gerar(pasta):
    import numpy as np
    import soundfile as sf
    os.makedirs(pasta, exist_ok=True)
    sr, dur = 44100, 60
    t = np.arange(sr * dur) / sr
    rng = np.random.default_rng(1)
    som = (0.2 * np.sin(2 * np.pi * 110 * t) + 0.15 * np.sin(2 * np.pi * 440 * t) * (np.sin(2 * np.pi * 0.5 * t) > 0)
           + 0.2 * rng.standard_normal(t.size) * (np.sin(2 * np.pi * 2 * t) > 0.9))
    sf.write(os.path.join(pasta, "teste.wav"), np.stack([som, som * 0.9], 1).astype("float32"), sr)


def medir_torch(arquivo):
    import torch
    from demucs import separate
    pasta = os.path.join(os.path.dirname(arquivo), "saida-torch")
    t = time.time()
    with torch.inference_mode():
        separate.main(["-n", "htdemucs_6s", "-d", "cpu", "--overlap", "0.1", "-o", pasta, arquivo])
    return {"motor": f"torch {torch.__version__}", "threads": torch.get_num_threads(), "segundos": round(time.time() - t, 1)}


def medir_onnx(arquivo, provedor):
    import onnxruntime
    import demucs_onnx
    from demucs_onnx._hub import download_single_model
    download_single_model("htdemucs_6s")  # o download não entra no tempo
    nomes = {"cpu": ["CPUExecutionProvider"], "openvino": ["OpenVINOExecutionProvider", "CPUExecutionProvider"],
             "dml": ["DmlExecutionProvider", "CPUExecutionProvider"], "coreml": ["CoreMLExecutionProvider", "CPUExecutionProvider"]}
    t = time.time()
    demucs_onnx.separate(arquivo, None, model="htdemucs_6s", providers=nomes[provedor], progress=False)
    return {"motor": f"onnxruntime {onnxruntime.__version__} {provedor}", "segundos": round(time.time() - t, 1),
            "disponiveis": onnxruntime.get_available_providers()}


def main():
    acao = sys.argv[1]
    if acao == "gerar":
        gerar(sys.argv[2])
        return
    r = medir_torch(sys.argv[2]) if acao == "torch" else medir_onnx(sys.argv[2], sys.argv[3])
    r.update({"sistema": f"{platform.system()} {platform.machine()}", "processador": processador(),
              "nucleos": os.cpu_count(), "memoria_max_mb": memoria_max_mb()})
    print("MEDIDA " + json.dumps(r, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
