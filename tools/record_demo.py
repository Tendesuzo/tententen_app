"""デモモード（?demo=1）をヘッドレスChromeで開き、画面を録画してmp4（1920x1080）にする。

  pip install websockets imageio-ffmpeg
  # backend を起動しておく（例: 学習済みモデルにつないで port 8000）
  python tools/record_demo.py "http://localhost:8000/?demo=1&autostart=1" demo_video.mp4
"""
import asyncio
import base64
import json
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import imageio_ffmpeg
import websockets

URL, OUT = sys.argv[1], Path(sys.argv[2])
WORK = Path(tempfile.gettempdir()) / "tententen_rec"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PORT = 9333
W, H, SCALE = 1280, 720, 1.5
TAIL_SEC = 5.0       # 結果画面が出てから撮り続ける秒数
TIMEOUT_SEC = 180


async def main():
    shutil.rmtree(WORK, ignore_errors=True)
    (WORK / "frames").mkdir(parents=True)
    chrome = subprocess.Popen([
        CHROME, "--headless=new", f"--remote-debugging-port={PORT}", f"--user-data-dir={WORK / 'profile'}",
        f"--window-size={W},{H}", "--hide-scrollbars", "--mute-audio", "--no-first-run", "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            try:
                targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json"))
                ws_url = next(t["webSocketDebuggerUrl"] for t in targets if t["type"] == "page")
                break
            except Exception:  # noqa: BLE001
                time.sleep(0.2)
        async with websockets.connect(ws_url, max_size=50_000_000) as ws:
            msg_id = 0
            pending = {}
            frames = []

            async def send(method, params=None):
                nonlocal msg_id
                msg_id += 1
                fut = asyncio.get_running_loop().create_future()
                pending[msg_id] = fut
                await ws.send(json.dumps({"id": msg_id, "method": method, "params": params or {}}))
                return await fut

            async def reader():
                async for raw in ws:
                    m = json.loads(raw)
                    if "id" in m and m["id"] in pending:
                        pending.pop(m["id"]).set_result(m.get("result", m.get("error")))
                    elif m.get("method") == "Page.screencastFrame":
                        p = m["params"]
                        path = WORK / "frames" / f"{len(frames):05d}.jpg"
                        path.write_bytes(base64.b64decode(p["data"]))
                        frames.append((path, p["metadata"]["timestamp"]))
                        asyncio.create_task(send("Page.screencastFrameAck", {"sessionId": p["sessionId"]}))
                    elif m.get("method") == "Runtime.consoleAPICalled":
                        print("console:", " ".join(str(a.get("value", "")) for a in m["params"]["args"]))

            task = asyncio.create_task(reader())
            await send("Page.enable")
            await send("Runtime.enable")
            await send("Emulation.setDeviceMetricsOverride",
                       {"width": W, "height": H, "deviceScaleFactor": SCALE, "mobile": False})
            await send("Page.startScreencast", {"format": "jpeg", "quality": 92,
                                                "maxWidth": int(W * SCALE), "maxHeight": int(H * SCALE)})
            await send("Page.navigate", {"url": URL})

            t0, over_at = time.time(), None
            while time.time() - t0 < TIMEOUT_SEC:
                await asyncio.sleep(0.5)
                r = await send("Runtime.evaluate", {"expression": "getComputedStyle(document.getElementById('over')).display", "returnByValue": True})
                if over_at is None and r.get("result", {}).get("value") == "flex":
                    over_at = time.time()
                    print(f"結果画面 {over_at - t0:.1f}s")
                if over_at and time.time() - over_at > TAIL_SEC:
                    break
            else:
                print("タイムアウト（結果画面まで行かなかった）")
            log = await send("Runtime.evaluate", {"expression": "JSON.stringify(state.log)", "returnByValue": True})
            print("turns:", log.get("result", {}).get("value"))
            await send("Page.stopScreencast")
            # 画面が止まっている間はフレームが来ないので、止めた時刻まで最後のコマを伸ばす
            end_ts = max(frames[-1][1] + 0.5, time.time()) if frames else 0
            task.cancel()
    finally:
        chrome.terminate()

    # フレームごとの表示時間でつないで、30fpsの動画にする
    lst = WORK / "frames.txt"
    with lst.open("w") as f:
        for i, (path, ts) in enumerate(frames):
            nxt = frames[i + 1][1] if i + 1 < len(frames) else end_ts
            f.write(f"file '{path}'\nduration {max(nxt - ts, 0.001):.4f}\n")
        f.write(f"file '{frames[-1][0]}'\n")
    subprocess.run([
        imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst),
        "-vf", "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0xfff8ec,fps=30",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", str(OUT),
    ], check=True)
    print(f"frames={len(frames)} -> {OUT}")


asyncio.run(main())
