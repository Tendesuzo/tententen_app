# てんてんてん…

> **その「…」、ツッコまれます。**

関西弁AI「ワイ」と音声でしゃべり続けるゲーム。
2026 = Unicode U+2026「…」（てんてんてん）＝ 会話の気まずい「間」。

- 黙る、生返事する → ツッコまれてライフ−1【…】
- 笑いを取りにいく → 楽しいツッコミ＋ボーナス【！】。3回でライフ回復
- 続くほど許される間が短くなる

## 動かし方
```bash
cd backend
pip install fastapi uvicorn httpx "adaption>=0.16.0"

# 学習待ちの間：Adaptionのホスト済みモデル＋お手本（data/seed_*.py）で動かす
export ADAPTION_API_KEY="pt_live_..."
export ADAPTION_MODEL="gemma-4-31b-it"      # 速いモデル推奨
uvicorn main:app --reload --port 8000
```
Chromeで http://localhost:8000 。マイクを許可。**イヤホン推奨**。

APIキーなしなら通信しないモックで動く（`MODEL_BACKEND=mock`）。

## 学習済みモデルに切り替える
- Adaption上で呼べる場合：`ADAPTION_MODEL="stack:<slug>"` など
- 手元で動かす場合（OpenAI互換サーバー）：
  ```bash
  export MODEL_BACKEND=openai
  export LLM_BASE_URL=http://localhost:8080/v1
  export LLM_MODEL=<モデル名>
  ```
学習データと同じ「AI: 〜\nユーザー: 〜」形式のpromptを送り、返答先頭の【…】【！】で判定する。

## 構成
- `frontend/` … 音声認識・無音検出・読み上げ・ゲームルール・結果画面
- `backend/main.py` … `/api/turn` でモデルを呼んで `{verdict, reply}` を返す。`/api/compare` で学習前後を比べる
- `backend/serve_lora.py` … 学習済みLoRAを手元で動かすOpenAI互換サーバー（`base` で学習前のモデルも呼べる）
- `tools/record_demo.py` … デモモード（`?demo=1&autostart=1`）を録画して紹介動画を作る
- `data/` … 学習データ（お手本304件＋量産、2026件）と生成・学習スクリプト
