"""学習済みLoRAを手元のMacで動かす、OpenAI互換の小さな推論サーバー。

  pip install -U "transformers>=5" peft accelerate fastapi uvicorn torch pillow
  python3 serve_lora.py --adapter ../data/best-checkpoint --port 8080
  （ベースモデル約9GBを初回だけHugging Faceからダウンロードする）

呼べるモデル名
  tententen : 学習後（LoRAあり）
  base      : 学習前（同じベースモデルでLoRAを外したもの）→ 調整前後の比較デモ用

ゲーム側（backend/main.py）は
  MODEL_BACKEND=openai LLM_BASE_URL=http://localhost:8080/v1 LLM_MODEL=tententen
"""
import argparse
import re
import time

import torch
import uvicorn
from fastapi import FastAPI
from peft import PeftModel
from pydantic import BaseModel
from transformers import AutoModelForCausalLM, AutoTokenizer

ap = argparse.ArgumentParser()
ap.add_argument("--adapter", required=True, help="best-checkpoint を展開したフォルダ（adapter_config.json がある場所）")
ap.add_argument("--base", default=None, help="ベースモデル。省略時は adapter_config.json の base_model_name_or_path")
ap.add_argument("--port", type=int, default=8080)
ap.add_argument("--max-new-tokens", type=int, default=120)
args = ap.parse_args()

device = "mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu")
dtype = torch.float16 if device != "cpu" else torch.float32

import json
import os

with open(os.path.join(args.adapter, "adapter_config.json")) as f:
    acfg = json.load(f)
bases = [args.base] if args.base else [acfg["base_model_name_or_path"], "Qwen/Qwen3.5-4B"]
print(f"adapter={args.adapter} r={acfg.get('r')} device={device}")

# トークナイザ（チャットテンプレート）は学習時のものを使う
tok = AutoTokenizer.from_pretrained(args.adapter)

# Qwen3.5-4B は画像も扱えるモデルなので、学習時と同じクラスで読む（違うとLoRAの名前が合わない）
from transformers import AutoModelForImageTextToText  # noqa: E402

base, err = None, None
for name in bases:
    for cls in (AutoModelForImageTextToText, AutoModelForCausalLM):
        try:
            print(f"loading {name} with {cls.__name__} ...")
            base = cls.from_pretrained(name, dtype=dtype)
            args.base = name
            break
        except Exception as e:  # noqa: BLE001
            err = e
            print(f"  -> 失敗: {str(e)[:160]}")
    if base is not None:
        break
if base is None:
    raise SystemExit(f"ベースモデルを読み込めませんでした: {err}")

base = base.to(device)
model = PeftModel.from_pretrained(base, args.adapter).to(device)
model.eval()
n_lora = sum(1 for n, _ in model.named_modules() if n.endswith("lora_A"))
print(f"base={args.base}  LoRAが入った層の数={n_lora}")
if n_lora == 0:
    raise SystemExit("LoRAが1つも適用されていません（モデルのクラスかベースが学習時と違う）")


def build_inputs(messages):
    kw = dict(add_generation_prompt=True, return_tensors="pt", return_dict=True)
    try:
        enc = tok.apply_chat_template(messages, enable_thinking=False, **kw)
    except TypeError:
        enc = tok.apply_chat_template(messages, **kw)
    return {k: v.to(device) for k, v in enc.items()}


@torch.no_grad()
def generate(messages, use_adapter=True, temperature=0.7, max_tokens=None):
    inputs = build_inputs(messages)
    gen_kw = dict(max_new_tokens=max_tokens or args.max_new_tokens, do_sample=temperature > 0,
                  temperature=max(temperature, 1e-3), top_p=0.9, pad_token_id=tok.eos_token_id)
    if use_adapter:
        out = model.generate(**inputs, **gen_kw)
    else:
        with model.disable_adapter():
            out = model.generate(**inputs, **gen_kw)
    text = tok.decode(out[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True)
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
    return text.split("\n\n")[0].strip()


app = FastAPI()


class ChatReq(BaseModel):
    model: str = "tententen"
    messages: list[dict]
    temperature: float = 0.7
    max_tokens: int | None = None


@app.post("/v1/chat/completions")
def chat(req: ChatReq):
    t0 = time.time()
    text = generate(req.messages, use_adapter=req.model != "base", temperature=req.temperature, max_tokens=req.max_tokens)
    print(f"[{req.model}] {time.time() - t0:.1f}s  {text}")
    return {"id": "local", "object": "chat.completion", "model": req.model,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}]}


if __name__ == "__main__":
    # 起動確認
    demo = "AI: 最近ハマってるもんある？\nユーザー: へー"
    print("学習後:", generate([{"role": "user", "content": demo}]))
    print("学習前:", generate([{"role": "user", "content": demo}], use_adapter=False))
    uvicorn.run(app, host="127.0.0.1", port=args.port)
