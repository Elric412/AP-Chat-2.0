#!/usr/bin/env python3
"""AP-Chat offline smoke check for the Transformers skill.

Builds a tiny random GPT-2 model from a local config, runs a forward pass,
saves and reloads it in a temporary directory, and verifies that logits match.
No network, Hub download, token, or large model is used.
"""

from __future__ import annotations

import json
import platform
import sys
import tempfile
from pathlib import Path

try:
    import torch
    import transformers
    from transformers import GPT2Config, GPT2LMHeadModel
except Exception as exc:  # pragma: no cover - exercised only when deps are missing
    print(
        json.dumps(
            {
                "ok": False,
                "error": f"missing dependency: {type(exc).__name__}: {exc}",
                "python": sys.version.split()[0],
            }
        )
    )
    raise SystemExit(2)


def main() -> int:
    report: dict[str, object] = {
        "ok": False,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "torch": getattr(torch, "__version__", "unknown"),
        "transformers": getattr(transformers, "__version__", "unknown"),
        "network_used": False,
    }
    torch.manual_seed(7)
    config = GPT2Config(
        vocab_size=32,
        n_positions=16,
        n_ctx=16,
        n_embd=16,
        n_layer=1,
        n_head=2,
        resid_pdrop=0.0,
        embd_pdrop=0.0,
        attn_pdrop=0.0,
    )
    model = GPT2LMHeadModel(config).eval()
    input_ids = torch.randint(0, config.vocab_size, (1, 4))
    with torch.no_grad():
        outputs = model(input_ids=input_ids, labels=input_ids)
    if tuple(outputs.logits.shape) != (1, 4, config.vocab_size):
        print(json.dumps({**report, "error": f"unexpected logits shape: {tuple(outputs.logits.shape)}"}))
        return 3
    if not bool(torch.isfinite(outputs.loss).item()):
        print(json.dumps({**report, "error": "loss is not finite"}))
        return 4

    with tempfile.TemporaryDirectory(prefix="apchat-transformers-") as tmp:
        save_dir = Path(tmp) / "tiny-gpt2"
        model.save_pretrained(save_dir)
        reloaded = GPT2LMHeadModel.from_pretrained(save_dir).eval()
        with torch.no_grad():
            reloaded_outputs = reloaded(input_ids=input_ids, labels=input_ids)
        if not torch.allclose(outputs.logits, reloaded_outputs.logits, atol=1e-5, rtol=1e-4):
            print(json.dumps({**report, "error": "logits changed after local save/reload"}))
            return 5
        report["saved_files"] = sorted(p.name for p in save_dir.iterdir())

    report.update(
        {
            "ok": True,
            "logits_shape": list(outputs.logits.shape),
            "loss": float(outputs.loss.item()),
            "local_save_reload": True,
        }
    )
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
