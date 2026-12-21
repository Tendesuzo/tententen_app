// てんてんてん ― 黙ったらアカン  フロントエンド
// 流れ: AIが話す(TTS) → 聞く(音声認識＋無音検出) → サーバーで判定 → ツッコミ/返事 → AIが話す …
//   【…】マイナス: ライフ−1   【！】プラス: ボーナス＋笑いメーター（3つでライフ回復）   沈黙: ライフ−1

const CONFIG = {
  lives: 3,
  startAllowMs: 5000, minAllowMs: 2000, stepMs: 500, turnsPerLevel: 3,
  endOfSpeechMs: 1200,   // 喋り終わってからこの時間静かなら「返事終わり」
  calibrateMs: 1500,     // 開始時に周りの雑音を測る時間
  minThreshold: 0.012,   // 声とみなす音量の下限
  noiseFactor: 3,        // 雑音の何倍を声とみなすか
  score: { ok: 10, plus: 30, fullMeterBonus: 50 },
  // 音声オフ時：読み上げの代わりに1文字ずつ表示して、読み終わるまで待つ
  typeMsPerChar: 45, readMsBase: 700, readMsPerChar: 25,
};

// 音声のオン/オフ（既定はオフ。?sound=1 か画面右上のボタンでオン）
let soundOn = new URLSearchParams(location.search).get("sound") === "1" || localStorage.getItem("tententen-sound") === "1";

// ===== デモモード（?demo=1）=====
// 紹介動画・発表用。ユーザーの返事だけ台本から入力し、判定と返事は本物のモデルが出す。
// null は「何も言わない」＝本当に沈黙させて、通常の無音検出でアウトにする。
const params = new URLSearchParams(location.search);
const DEMO = params.get("demo") === "1";
const DEMO_FIRST = "ほな始めよか。最近ハマってるもんある？";
const DEMO_SCRIPT = [
  "うーん",                                                   // 生返事 → 【…】
  "夜中にプリン作るのにハマってる。蒸し器で作るやつ",          // 普通 → 広げてくる
  "作りすぎて冷蔵庫の中ほぼプリンや。もう看板出したろかな",    // ボケ → 【！】
  null,                                                       // 沈黙 → 間メーターが埋まってアウト
  "特に何も",                                                 // 話を終わらせる → 【…】
];
let demoStep = 0, demoVoice = false;

const SILENCE_TSUKKOMI = [
  "いや、なんか言えや！", "…って、黙るんかい！", "ちょ、間ぁ長すぎやろ！", "おーい、寝てるん？",
  "その沈黙、いちばん気まずいやつや！", "電波悪いんか？ちゃうやろ、話題ないんやろ！",
];

const state = {};
function resetState() {
  Object.assign(state, {
    lives: CONFIG.lives, score: 0, turns: 0, level: 1, allowMs: CONFIG.startAllowMs, meter: 0,
    history: [], phase: "idle",
    finalText: "", lastVoiceAt: 0, listenStartAt: 0, heardVoice: false, firstVoiceAt: 0, maxQuiet: 0,
    stats: { plus: 0, minus: 0, silence: 0, reactions: [], longestGap: 0, recovered: 0 },
    log: [],
  });
}
resetState();

const $ = (id) => document.getElementById(id);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

// ===== UI =====
function addMsg(text, cls, tag) {
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  const body = document.createElement("span");
  body.className = "body";
  body.textContent = text;
  el.appendChild(body);
  if (tag) { const t = document.createElement("span"); t.className = "tag"; t.textContent = tag; el.appendChild(t); }
  $("log").appendChild(el);
  el.scrollIntoView({ behavior: "smooth", block: "end" });
  return el;
}

// ===== ワイの顔 =====
const PHASE_LABEL = { idle: "待機中", speaking: "しゃべってる", listening: "聞いてる", thinking: "考え中…", over: "おしまい" };
function face(phase, mood) {
  const w = $("wai");
  if (phase) { w.dataset.phase = phase; $("waiState").textContent = PHASE_LABEL[phase] || ""; }
  if (mood && w.dataset.mood !== mood) { w.dataset.mood = mood; }
  else if (mood) { // 同じ表情でもアニメーションをやり直す
    const h = w.querySelector(".head"); h.style.animation = "none"; void h.getBoundingClientRect(); h.style.animation = "";
  }
}
function moodOf(cls) { return cls === "minus" ? "kokoro" : cls === "plus" ? "plus" : "normal"; }

// ===== 間メーター（「…」の点が1つずつ埋まる） =====
const dots = () => document.querySelectorAll("#dots .dot");
function meter(p, label, warn = false) {
  const box = $("dots");
  box.classList.toggle("dim", p === null);
  box.classList.remove("out");
  dots().forEach((d, i) => d.style.setProperty("--f", p === null ? 0 : Math.max(0, Math.min(1, p * 3 - i))));
  $("maLabel").textContent = label;
  $("maLabel").classList.toggle("warn", warn);
}
function meterOut() {
  const box = $("dots");
  box.classList.remove("dim", "out"); void box.offsetWidth; box.classList.add("out");
  $("maLabel").textContent = "…アウト！";
  $("maLabel").classList.add("warn");
}

// ===== モデル出力パネル =====
function showRaw(res, note) {
  const v = $("raw").querySelector(".v");
  v.textContent = "";
  v.className = "v";
  if (note) {
    v.classList.add("t-none");
    v.textContent = note;
    $("rawMeta").textContent = "";
  } else {
    const raw = (res.raw || "").replace(/\s+/g, " ").trim();
    const m = raw.match(/^(?:(?:AI|ワイ)[:：]\s*)?(【(?:…|\.\.\.|！|!)】)/);
    if (m) {
      const t = document.createElement("span");
      t.className = /[！!]/.test(m[1]) ? "t-plus" : "t-minus";
      t.textContent = m[1];
      v.append(raw.slice(0, m[0].length - m[1].length), t, raw.slice(m[0].length));
    } else {
      v.textContent = raw || "(空)";
    }
    const label = { kokoro: "判定:【…】マイナス", plus: "判定:【！】笑い", ok: "判定: 印なし" }[res.verdict] || "";
    $("rawMeta").textContent = `${label} · ${res.ms ?? "?"}ms · ${res.model || ""}`;
  }
  const r = $("raw"); r.classList.remove("fresh"); void r.offsetWidth; r.classList.add("fresh");
}
let interimEl = null;
function showInterim(text) { if (!interimEl) interimEl = addMsg("", "interim"); interimEl.textContent = text; }
function clearInterim() { interimEl?.remove(); interimEl = null; }
function status(t) { $("status").textContent = t; }
function flash(ch, color) {
  const f = $("flash"); f.textContent = ch; f.style.color = color;
  f.classList.remove("show"); void f.offsetWidth; f.classList.add("show");
}
function renderHud() {
  $("lives").textContent = "♥".repeat(Math.max(0, state.lives)) + "♡".repeat(Math.max(0, CONFIG.lives - state.lives));
  $("score").textContent = state.score;
  $("plusMeter").textContent = "★".repeat(state.meter) + "☆".repeat(3 - state.meter);
  $("allow").textContent = (state.allowMs / 1000).toFixed(1);
}

// ===== 読み上げ =====
function speak(text, el) {
  if (!soundOn) return typeOut(text, el);
  if (el) el.querySelector(".body").textContent = text;
  $("wai").classList.add("talking");
  return new Promise((resolve) => {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP"; u.rate = 1.15;
    const done = () => { $("wai").classList.remove("talking"); resolve(); };
    u.onend = done; u.onerror = done;
    speechSynthesis.speak(u);
  });
}

// 音声オフ：吹き出しに1文字ずつ出して、読み終わる時間だけ待つ
async function typeOut(text, el) {
  const body = el?.querySelector(".body");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  $("wai").classList.add("talking");
  if (body) {
    body.classList.add("typing");
    for (let i = 1; i <= text.length; i++) {
      if (state.phase === "idle") break;
      body.textContent = text.slice(0, i);
      await sleep(CONFIG.typeMsPerChar);
    }
    body.textContent = text;
    body.classList.remove("typing");
  }
  $("wai").classList.remove("talking");
  await sleep(CONFIG.readMsBase + text.length * CONFIG.readMsPerChar);
}
function renderSound() {
  $("soundBtn").textContent = soundOn ? "🔊 音声オン" : "🔇 音声オフ";
}

// ===== マイク（音量・キャリブレーション） =====
let analyser, buf, threshold = CONFIG.minThreshold;
async function initMic() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const ctx = new AudioContext();
  analyser = ctx.createAnalyser(); analyser.fftSize = 1024;
  buf = new Float32Array(analyser.fftSize);
  ctx.createMediaStreamSource(stream).connect(analyser);
}
function currentRms() {
  if (DEMO) return demoVoice ? 1 : 0;
  analyser.getFloatTimeDomainData(buf);
  let s = 0; for (const v of buf) s += v * v;
  return Math.sqrt(s / buf.length);
}
async function calibrate() {
  status("周りの音を測ってるで。ちょっと静かにしてな…");
  meter(null, "周りの音を測定中…");
  const samples = [];
  const t0 = performance.now();
  await new Promise((res) => {
    (function tick() {
      samples.push(currentRms());
      if (performance.now() - t0 < CONFIG.calibrateMs) requestAnimationFrame(tick); else res();
    })();
  });
  samples.sort((a, b) => a - b);
  const noise = samples[Math.floor(samples.length * 0.9)] || 0;
  threshold = Math.max(CONFIG.minThreshold, noise * CONFIG.noiseFactor);
  console.log("noise", noise.toFixed(4), "threshold", threshold.toFixed(4));
}

// ===== 音声認識 =====
let rec;
function initRecognition() {
  rec = new SR();
  rec.lang = "ja-JP"; rec.continuous = true; rec.interimResults = true;
  rec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) state.finalText += r[0].transcript; else interim += r[0].transcript;
    }
    state.heardVoice = true;
    state.lastVoiceAt = performance.now();
    showInterim(state.finalText + interim);
  };
  rec.onend = () => { if (state.phase === "listening") try { rec.start(); } catch {} };
  rec.onerror = (e) => { if (!["no-speech", "aborted"].includes(e.error)) console.warn(e.error); };
}

// ===== ゲームループ =====
async function aiSays(text, cls = "ai", tag) {
  state.phase = "speaking";
  status("ワイがしゃべってるで…");
  face("speaking", moodOf(cls));
  meter(null, "ワイのターン");
  const el = addMsg("", cls, tag);
  state.history.push({ role: "assistant", content: text });
  await speak(text, el);
  if (state.phase !== "over") startListening();
}

function startListening() {
  Object.assign(state, {
    phase: "listening", finalText: "", heardVoice: false, firstVoiceAt: 0, maxQuiet: 0,
  });
  state.listenStartAt = state.lastVoiceAt = performance.now();
  status("聞いてるで。しゃべって！");
  face("listening", "normal");
  if (DEMO) demoSpeak(DEMO_SCRIPT[demoStep++]);
  else try { rec.start(); } catch {}
  requestAnimationFrame(watchSilence);
}

// 台本の返事を、音声認識の途中結果のように1文字ずつ入れる
async function demoSpeak(line) {
  if (line == null) return; // 沈黙：何もしない
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(900 + Math.random() * 500); // 少し考えてから話し始める
  demoVoice = true;
  for (let i = 1; i <= line.length; i++) {
    if (state.phase !== "listening") { demoVoice = false; return; }
    state.heardVoice = true;
    state.lastVoiceAt = performance.now();
    showInterim(line.slice(0, i));
    await sleep(110);
  }
  state.finalText = line;
  state.lastVoiceAt = performance.now();
  demoVoice = false;
}

function stopListening() {
  state.phase = "thinking";
  try { rec.stop(); } catch {}
  clearInterim();
  face("thinking");
  meter(null, "判定中…");
}

function watchSilence() {
  if (state.phase !== "listening") return;
  const now = performance.now();
  if (currentRms() > threshold) {
    if (!state.firstVoiceAt) state.firstVoiceAt = now;
    state.lastVoiceAt = now;
  }
  const quietFor = now - state.lastVoiceAt;
  state.maxQuiet = Math.max(state.maxQuiet, quietFor);

  if (state.heardVoice && state.finalText && quietFor > CONFIG.endOfSpeechMs) {
    return onUtterance(state.finalText.trim());
  }
  if (!state.finalText) {
    const p = Math.min(quietFor / state.allowMs, 1);
    const left = Math.max(0, (state.allowMs - quietFor) / 1000);
    meter(p, quietFor < 300 ? "しゃべって！" : `あと ${left.toFixed(1)} 秒`, p > 2 / 3);
    if (quietFor > state.allowMs) return onSilence();
  } else {
    meter(0, "ええで、続けて…");
  }
  requestAnimationFrame(watchSilence);
}

function recordGap() {
  if (state.firstVoiceAt) state.stats.reactions.push(state.firstVoiceAt - state.listenStartAt);
  // 話し終わり待ちの時間は間に含めない
  const gap = state.finalText ? Math.max(0, state.maxQuiet - CONFIG.endOfSpeechMs) : state.maxQuiet;
  state.stats.longestGap = Math.max(state.stats.longestGap, Math.min(gap, state.allowMs));
}

async function onSilence() {
  recordGap();
  stopListening();
  meterOut();
  face("thinking", "kokoro");
  showRaw(null, `沈黙 ${(state.allowMs / 1000).toFixed(1)}秒を検出 → 定型ツッコミ（モデルは呼ばない）`);
  const line = SILENCE_TSUKKOMI[Math.floor(Math.random() * SILENCE_TSUKKOMI.length)];
  addMsg("……", "me silent");
  state.history.push({ role: "user", content: "……" });
  state.stats.silence++;
  flash("…", "var(--minus)");
  const p = api({ event: "silence" });       // ツッコミを読んでる間に次の話題を取る
  if (loseLife(line)) return;
  const res = await p;
  aiSays(`${line}${res.reply}`, "minus", "…");
}

async function onUtterance(text) {
  recordGap();
  stopListening();
  addMsg(text, "me");
  state.history.push({ role: "user", content: text });
  status("考え中…");
  const res = await api({ event: "utterance", history: state.history });
  showRaw(res);
  state.log.push({ user: text, verdict: res.verdict, reply: res.reply });

  if (res.verdict === "kokoro") {
    state.stats.minus++;
    flash("…", "var(--minus)");
    if (loseLife(res.reply)) return;
    return aiSays(res.reply, "minus", "…");
  }
  if (res.verdict === "plus") {
    state.stats.plus++;
    state.score += CONFIG.score.plus;
    state.meter++;
    flash("！", "var(--plus)");
    if (state.meter >= 3) {
      state.meter = 0;
      if (state.lives < CONFIG.lives) { state.lives++; state.stats.recovered++; status("笑いでライフ回復！"); }
      else state.score += CONFIG.score.fullMeterBonus;
    }
  } else {
    state.score += CONFIG.score.ok;
  }
  nextTurn();
  aiSays(res.reply, res.verdict === "plus" ? "plus" : "ai", res.verdict === "plus" ? "！" : undefined);
}

function nextTurn() {
  state.turns++;
  if (state.turns % CONFIG.turnsPerLevel === 0) {
    state.level++;
    state.allowMs = Math.max(CONFIG.minAllowMs, state.allowMs - CONFIG.stepMs);
  }
  renderHud();
}

// ライフを減らす。0になったらツッコミを言ってから終了
function loseLife(line) {
  state.lives--;
  renderHud();
  if (state.lives > 0) return false;
  state.phase = "over";
  face("speaking", "kokoro");
  meterOut();
  const el = addMsg("", "minus", "…");
  speak(line, el).then(gameOver);
  return true;
}

function reviewText() {
  const s = state.stats;
  const avg = s.reactions.length ? s.reactions.reduce((a, b) => a + b, 0) / s.reactions.length / 1000 : 0;
  if (state.turns >= 15 && s.plus >= 5) return "文句なしや！しゃべりも笑いも一流やで。ワイの相方にならへん？";
  if (s.plus >= 3) return "ちゃんと笑い取りにきてたな！ボケの筋はええで。あとは間を詰めるだけや。";
  if (s.silence >= 2) return "黙ってまうクセあるな〜。思いついたことそのまま言うたらええねん。";
  if (s.minus >= 2) return "生返事多すぎや！「へー」で終わらんと、一個質問返すだけで変わるで。";
  if (avg > 0 && avg < 1.0) return "反応はめっちゃ速いやん！次はボケも混ぜてみ？";
  return "まだまだこれからや！次はもうちょい話広げてみよか。";
}

function gameOver() {
  state.phase = "over";
  try { rec.stop(); } catch {}
  status("");
  face("over", "kokoro");
  setTabsEnabled(true);
  const s = state.stats;
  const avg = s.reactions.length ? (s.reactions.reduce((a, b) => a + b, 0) / s.reactions.length / 1000) : 0;
  $("finalScore").textContent = state.score;
  const rows = [
    ["続いたターン", `${state.turns}ターン（Lv${state.level}）`],
    ["笑い【！】", `${s.plus}回`], ["生返事【…】", `${s.minus}回`], ["沈黙", `${s.silence}回`],
    ["最長の間", `${(s.longestGap / 1000).toFixed(1)}秒`], ["平均反応時間", `${avg.toFixed(1)}秒`],
  ];
  $("stats").innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("");
  $("review").textContent = "ワイより：" + reviewText();
  $("over").style.display = "flex";
  $("startBtn").style.display = "none";
}

function resultText() {
  const s = state.stats;
  return `てんてんてん…黙ったらアカン\nスコア ${state.score}／${state.turns}ターン\n笑い${s.plus}回・生返事${s.minus}回・沈黙${s.silence}回\n最長の間 ${(s.longestGap / 1000).toFixed(1)}秒`;
}

async function api(body) {
  try {
    const r = await fetch("/api/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) {
    console.error(e);
    return { verdict: "ok", reply: "ごめん、電波悪いみたいや。もう一回言うて？", raw: `ERROR: ${e}` };
  }
}

async function start() {
  if (!SR && !DEMO) return alert("このブラウザは音声認識に対応してへん。Chromeで開いてな。");
  $("startBtn").disabled = true;
  setTabsEnabled(false);
  $("over").style.display = "none";
  $("log").innerHTML = "";
  resetState();
  renderHud();
  if (DEMO) {
    demoStep = 0;
    $("startBtn").style.display = "none";
    showRaw(null, "最初の話題（定型文・モデルは呼ばない）");
    return aiSays(DEMO_FIRST);
  }
  if (!analyser) await initMic();
  if (!rec) initRecognition();
  await calibrate();
  $("startBtn").style.display = "none";
  const res = await api({ event: "start" });
  showRaw(null, "最初の話題（定型文・モデルは呼ばない）");
  aiSays(res.reply);
}

$("startBtn").onclick = start;
$("retryBtn").onclick = () => { $("startBtn").style.display = ""; $("startBtn").disabled = false; start(); };
$("copyBtn").onclick = () => navigator.clipboard.writeText(resultText()).then(() => ($("copyBtn").textContent = "コピーしたで！"));
// ===== 学習前後の比較 =====
const PRESETS = [
  { ai: "最近ハマってるもんある？", user: "うーん", note: "生返事" },
  { ai: "休みの日って何してんの？", user: "特に何も", note: "話を終わらせる" },
  { ai: "好きな映画なに？", user: "好きな映画？", note: "オウム返し" },
  { ai: "朝ごはん何食べた？", user: "空気。おいしかったで", note: "ボケ" },
  { ai: "子どもの頃、何になりたかった？", user: "電車の運転士。今は乗る側専門やけど", note: "オチのある自虐" },
  { ai: "好きな食べもん何？", user: "ラーメン", note: "短いけど答えてる" },
];
const VERDICT_LABEL = { kokoro: "【…】マイナス", plus: "【！】笑い", ok: "印なし（普通）" };

function renderPresets() {
  $("presets").innerHTML = "";
  for (const p of PRESETS) {
    const b = document.createElement("button");
    b.className = "preset";
    const small = document.createElement("small"); small.textContent = `${p.note}｜AI: ${p.ai}`;
    b.append(small, `「${p.user}」`);
    b.onclick = () => { $("cmpAi").value = p.ai; $("cmpUser").value = p.user; runCompare(); };
    $("presets").appendChild(b);
  }
}

function fillCol(id, res, isBase) {
  const col = $(id);
  col.classList.remove("loading");
  const v = col.querySelector(".verdict");
  // 学習前のモデルは印を付けないので、印がなければ「判定なし」と表示する
  const verdict = isBase && res.verdict === "ok" ? null : res.verdict;
  v.className = `verdict ${verdict || ""}`;
  v.textContent = verdict ? VERDICT_LABEL[verdict] : "判定なし";
  col.querySelector(".reply").textContent = res.reply;
  col.querySelector(".rawline").textContent = `raw: ${res.raw}  ·  ${res.ms}ms`;
}

async function runCompare() {
  const ai = $("cmpAi").value.trim() || $("cmpAi").placeholder.replace(/^AI：/, "");
  const user = $("cmpUser").value.trim() || $("cmpUser").placeholder.replace(/^ユーザー：/, "");
  const history = [{ role: "assistant", content: ai }, { role: "user", content: user }];
  $("cmpPrompt").textContent = `AI: ${ai}\nユーザー: ${user}`;
  for (const id of ["colBase", "colTuned"]) {
    const col = $(id);
    col.classList.add("loading");
    col.querySelector(".verdict").className = "verdict"; col.querySelector(".verdict").textContent = "…";
    col.querySelector(".reply").textContent = "考え中…";
    col.querySelector(".rawline").textContent = "";
  }
  $("cmpBtn").disabled = true;
  try {
    const r = await fetch("/api/compare", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ history }) });
    const res = await r.json();
    fillCol("colBase", res.base, true);
    fillCol("colTuned", res.tuned, false);
  } catch (e) {
    console.error(e);
    $("colBase").querySelector(".reply").textContent = "通信エラー：" + e;
  } finally {
    $("cmpBtn").disabled = false;
  }
}

// ===== タブ・音声ボタン =====
function setTabsEnabled(on) { document.querySelectorAll(".tab, #soundBtn").forEach((b) => (b.disabled = !on)); }
function showView(view) {
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x.dataset.view === view));
  document.body.classList.toggle("compare", view === "compare");
  history.replaceState(null, "", view === "compare" ? "#compare" : location.pathname + location.search);
}
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showView(b.dataset.view)));
if (location.hash === "#compare") showView("compare");
$("soundBtn").onclick = () => { soundOn = !soundOn; localStorage.setItem("tententen-sound", soundOn ? "1" : "0"); renderSound(); };
$("cmpBtn").onclick = runCompare;
$("cmpUser").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) runCompare(); });

fetch("/api/info").then((r) => r.json()).then((i) => {
  $("baseName").textContent = i.base_model;
  $("tunedName").textContent = i.model;
  $("rawMeta").textContent = `${i.backend} / ${i.model}`;
}).catch(() => {});
renderPresets();
renderSound();
renderHud();
if (DEMO) {
  document.body.classList.add("demo");
  if (params.get("autostart") === "1") setTimeout(start, 1200);
}
