"""てんてんてん ― 黙ったらアカン  バックエンド

起動（backend/ で）:
  pip install fastapi uvicorn httpx "adaption>=0.16.0"
  uvicorn main:app --reload --port 8000
  → Chromeで http://localhost:8000

会話モデルの切り替え（環境変数 MODEL_BACKEND）
  adaption : Adaptionのホスト済みモデルにお手本を見せて返答させる（学習待ちの間の仮モデル）
             ADAPTION_API_KEY, ADAPTION_MODEL（既定 gemma-4-31b-it。Stackなら "stack:<slug>"）
  openai   : OpenAI互換サーバー（学習済みLoRAを手元で動かすとき。llama.cpp / vLLM / LM Studio など）
             LLM_BASE_URL（例 http://localhost:8080/v1）, LLM_MODEL, LLM_API_KEY（任意）
  mock     : 通信なし。UI確認用
学習前後の比較（/api/compare）で「学習前」として呼ぶモデル
  openai   : BASE_MODEL（既定 base = serve_lora.py でLoRAを外したもの）
  adaption : BASE_MODEL（既定 ADAPTION_MODEL）にお手本も指示も渡さず、同じpromptだけを送る
未設定なら、ADAPTION_API_KEY があれば adaption、なければ mock。

返答の先頭の印で判定する（学習データと同じ）
  【…】 マイナス（心の「…」）  【！】 プラス（笑いを取りにきた）  印なし 普通
"""

import asyncio
import importlib.util
import os
import random
import re
import time
from pathlib import Path
from typing import Literal

import httpx
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent.parent
app = FastAPI()

BACKEND = os.getenv("MODEL_BACKEND") or ("adaption" if os.getenv("ADAPTION_API_KEY") else "mock")
ADAPTION_MODEL = os.getenv("ADAPTION_MODEL", "gemma-4-31b-it")
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "http://localhost:8080/v1")
LLM_MODEL = os.getenv("LLM_MODEL", "tententen")
LLM_API_KEY = os.getenv("LLM_API_KEY", "none")
BASE_MODEL = os.getenv("BASE_MODEL") or ("base" if BACKEND == "openai" else ADAPTION_MODEL)


def model_name(base: bool = False) -> str:
    if BACKEND == "mock":
        return "mock-base" if base else "mock"
    if base:
        return BASE_MODEL
    return ADAPTION_MODEL if BACKEND == "adaption" else LLM_MODEL

TOPICS = [
    "最近ハマってるもんある？", "今年いちばん笑ったこと教えてや。", "休みの日って何してんの？",
    "好きな食べもん何？たこ焼き以外で。", "最近ちょっと腹立ったこととかある？", "冬ってこたつ派？エアコン派？",
    "子どもの頃、何になりたかった？", "朝ごはん何食べた？", "2026年、一番の思い出なに？", "来年の目標とかある？",
    "最近よう聴いてる曲ある？", "今ほしいもんある？", "犬派？猫派？", "コンビニで絶対買うもんある？",
]

# ---------- 学習データと同じ形のプロンプト ----------

class Msg(BaseModel):
    role: Literal["user", "assistant"]
    content: str


def to_prompt(history: list[Msg], max_lines: int = 4) -> str:
    """直近のやり取りを「AI: 〜\nユーザー: 〜」形式に。AIから始まりユーザーで終わる"""
    h = history[-max_lines:]
    while h and h[0].role != "assistant":
        h = h[1:]
    return "\n".join(("AI: " if m.role == "assistant" else "ユーザー: ") + m.content for m in h)


def parse_reply(text: str) -> tuple[str, str]:
    t = text.strip().strip("\"'「」").strip()
    t = re.sub(r"^(AI|ワイ)[:：]\s*", "", t)
    if t.startswith("【…】") or t.startswith("【...】"):
        return "kokoro", re.sub(r"^【(…|\.\.\.)】", "", t).strip()
    if t.startswith("【！】") or t.startswith("【!】"):
        return "plus", re.sub(r"^【(！|!)】", "", t).strip()
    return "ok", t.lstrip("【】").strip()


# ---------- 仮モデル用：お手本を見せる ----------

def load_shots(per_verdict: int = 8) -> str:
    rows = []
    for path in sorted((ROOT / "data").glob("seed_*.py")):
        spec = importlib.util.spec_from_file_location("s", path)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        rows += m.SEED
    rng = random.Random(2026)
    out = []
    for v in ("ok", "plus", "kokoro"):
        pool = [r for r in rows if r[1] == v]
        for _, _, turns, comp in rng.sample(pool, min(per_verdict, len(pool))):
            prompt = "\n".join(("AI: " if i % 2 == 0 else "ユーザー: ") + t for i, t in enumerate(turns))
            out.append(f"{prompt}\n→ {comp}")
    rng.shuffle(out)
    return "\n\n".join(out)


INSTRUCTIONS = """あなたは関西弁の会話ゲームのAI「ワイ」です。ユーザーとの雑談で、最後のユーザーの発言に対する返しを1つだけ出力します。
- 自然な大阪弁。一人称は「ワイ」。標準語・丁寧語・絵文字は使わない。1〜3文、80文字以内。最後は相手が答えやすい質問か話題振り。
- 判定して、返しの先頭に印を付ける：
  【…】 会話を途切れさせる返事（生返事、オウム返し、質問返しだけ、一言で逃げる、はぐらかす、話をそらす、同じ答えの繰り返し、中身のないまとめ、2回目の聞き返し、ツッコミどころを聞き流す）→ 短くツッコんで答えやすい質問で仕切り直す
  【！】 ユーザーがわざと笑いを取りにきた（ボケ、オチのある自虐やエピソード、AIへのツッコミ返し、ひねった答え）→ 楽しいツッコミで返す
  印なし 普通に中身のある返事 → 興味を示して広げる
- はい/いいえの質問に答えただけ、1回目の聞き返し（え？なんて？）は印なし（聞き返しには質問を言い直す）。
- 返しの文だけを出力する。説明は書かない。

例：
""" + "{shots}"


_shots = None
_adaption = None


async def call_model(prompt: str, base: bool = False) -> str:
    """base=True は学習前（比較デモ用）：お手本・指示なし、LoRAなし"""
    global _shots, _adaption
    if BACKEND == "mock" and base:
        await asyncio.sleep(0.3)
        return "そうなんですね！もう少し詳しく教えていただけますか？"
    if BACKEND == "mock":
        await asyncio.sleep(0.2)
        last = prompt.splitlines()[-1].replace("ユーザー: ", "").strip("。！？")
        if last in {"うん", "うーん", "へー", "ふーん", "別に", "まあ", "普通", "特に何も"} or len(last) <= 2:
            return f"【…】「{last}」で終わらすな！もうちょい広げてや。最近なんかあった？"
        if "笑" in last or "ボケ" in last:
            return "【！】なんでやねん！ほんで続きは？"
        return f"ほんまに？{last[:12]}ってええやん。それでそれで？"

    if BACKEND == "adaption":
        if _adaption is None:
            from adaption import Adaption  # noqa: PLC0415
            _adaption = Adaption()
            _shots = load_shots()
        if base:
            r = await asyncio.to_thread(_adaption.responses.create, model=BASE_MODEL, input=prompt)
        else:
            instr = INSTRUCTIONS.replace("{shots}", _shots)
            r = await asyncio.to_thread(
                _adaption.responses.create, model=ADAPTION_MODEL, instructions=instr, input=prompt
            )
        return r.output_text

    # openai互換（学習済みモデル）。学習時と同じく prompt をそのまま user メッセージに
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.post(
            f"{LLM_BASE_URL.rstrip('/')}/chat/completions",
            headers={"Authorization": f"Bearer {LLM_API_KEY}"},
            json={"model": model_name(base), "messages": [{"role": "user", "content": prompt}],
                  "temperature": 0.7, "max_tokens": 120},
        )
        r.raise_for_status()
        return r.json()["choices"][0]["message"]["content"]


# ---------- API ----------

class TurnReq(BaseModel):
    event: Literal["start", "utterance", "silence"]
    history: list[Msg] = []


class TurnRes(BaseModel):
    verdict: Literal["ok", "plus", "kokoro", "none"]
    reply: str
    raw: str = ""
    ms: int = 0
    model: str = ""


@app.get("/api/info")
async def info():
    return {"backend": BACKEND, "model": model_name(), "base_model": model_name(base=True)}


async def run_model(history: list[Msg], base: bool = False) -> TurnRes:
    prompt = to_prompt(history)
    t0 = time.perf_counter()
    try:
        raw = await call_model(prompt, base=base)
    except Exception as e:  # noqa: BLE001
        print("model error:", e)
        return TurnRes(verdict="ok", reply="ごめん、ちょっと聞き逃したわ。もう一回言うて？", raw=f"ERROR: {e}",
                       ms=int((time.perf_counter() - t0) * 1000), model=model_name(base))
    ms = int((time.perf_counter() - t0) * 1000)
    verdict, reply = parse_reply(raw)
    return TurnRes(verdict=verdict, reply=reply or "…って、なんか言うてや。", raw=raw, ms=ms, model=model_name(base))


@app.post("/api/turn", response_model=TurnRes)
async def turn(req: TurnReq) -> TurnRes:
    if req.event == "start":
        return TurnRes(verdict="none", reply="ほな始めよか。" + random.choice(TOPICS))
    if req.event == "silence":
        return TurnRes(verdict="none", reply="ほな話変えるで。" + random.choice(TOPICS))

    return await run_model(req.history)


class CompareReq(BaseModel):
    history: list[Msg]


@app.post("/api/compare")
async def compare(req: CompareReq):
    """同じ入力を学習前→学習後の順に投げる（serve_lora.py は同時に来るとアダプタの付け外しが競合するので順番に）"""
    base = await run_model(req.history, base=True)
    tuned = await run_model(req.history)
    return {"prompt": to_prompt(req.history), "base": base, "tuned": tuned}


app.mount("/", StaticFiles(directory=ROOT / "frontend", html=True), name="frontend")
