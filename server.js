// =============================================================
//  달러 환율 알림 서버 (ntfy 푸시)
//  PC에서 계속 켜두기:  node server.js
//  GitHub Actions용(한 번 확인하고 종료):  node server.js --once
//  필요:  Node.js 18 이상 (추가 설치 패키지 없음)
// =============================================================

const fs = require("fs");
const path = require("path");

// ------------------- ① 설정 (여기만 고치면 됩니다) -------------------
const CONFIG = {
  // ntfy 앱에서 구독한 토픽 이름 (남이 못 맞히게 길게!)
  // 공개 저장소에 올릴 땐 토픽을 코드에 쓰지 말고 환경변수(GitHub Secret)로 넘깁니다
  ntfyTopic: process.env.NTFY_TOPIC || "",

  // 몇 초마다 환율을 확인할지 (PC에서 계속 켜둘 때만 사용)
  checkEverySec: 60,

  // ── 7스플릿 설정 ──
  split: {
    enabled: true,
    firstBuy: Number(process.env.FIRST_BUY) || 1325, // 1번 슬롯 매수 환율
    step: 10,         // 슬롯 간 간격 (원): 1325, 1315, 1305 ...
    slots: 7,         // 슬롯 개수
    profit: 10,       // 매수가 + 이만큼 오르면 매도 알림
  },

  // ── 목표 환율 알림 ──
  // above: 이 값 이상 오르면 / below: 이 값 이하로 내려가면
  targets: [
    { price: 1350, dir: "above" },
    { price: 1300, dir: "below" },
  ],

  // ── 급변동 알림 ──
  spike: {
    enabled: true,
    minutes: 30,      // 최근 N분 동안
    won: 7,           // N원 이상 움직이면 알림
  },
};
// ---------------------------------------------------------------------

const STATE_FILE = path.join(__dirname, "state.json");

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { slots: {}, targetsFired: {}, history: [], lastSpikeAt: 0 };
  }
}
function saveState(s) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// 환율 가져오기: 야후 파이낸스(거의 실시간) → 실패하면 백업 API(하루 1회 갱신)
async function getRate() {
  try {
    const r = await fetch(
      "https://query1.finance.yahoo.com/v8/finance/chart/KRW=X",
      { headers: { "User-Agent": "Mozilla/5.0" } }
    );
    const j = await r.json();
    const p = j.chart.result[0].meta.regularMarketPrice;
    if (typeof p === "number") return p;
  } catch (e) {
    console.log("야후 실패, 백업 사용:", e.message);
  }
  const r = await fetch("https://open.er-api.com/v6/latest/USD");
  const j = await r.json();
  return j.rates.KRW;
}

async function notify(title, message, priority = 3) {
  console.log(`🔔 [${title}] ${message}`);
  try {
    const res = await fetch("https://ntfy.sh/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: CONFIG.ntfyTopic,
        title,
        message,
        priority,
        tags: ["dollar"],
      }),
    });
    if (!res.ok) console.log(`알림 전송 실패: ntfy 응답 ${res.status} ${await res.text()}`);
    else console.log("   → ntfy 전송 완료");
  } catch (e) {
    console.log("알림 전송 실패:", e.message);
  }
}

// ── 7스플릿: 슬롯별 매수/매도 알림 ──
function checkSplit(rate, state, alerts) {
  const s = CONFIG.split;
  if (!s.enabled) return;
  for (let i = 0; i < s.slots; i++) {
    const n = i + 1;
    const buy = s.firstBuy - s.step * i;
    const sell = buy + s.profit;
    const holding = state.slots[n] === "holding";

    if (!holding && rate <= buy) {
      state.slots[n] = "holding";
      alerts.push([`7스플릿 ${n}번 매수`, `환율 ${rate.toFixed(2)}원 ≤ ${buy}원 — ${n}번 슬롯 매수 타이밍`, 4]);
    } else if (holding && rate >= sell) {
      state.slots[n] = "empty";
      alerts.push([`7스플릿 ${n}번 매도`, `환율 ${rate.toFixed(2)}원 ≥ ${sell}원 — ${n}번 슬롯 매도 타이밍 (+${s.profit}원)`, 4]);
    }
  }
}

// ── 목표 환율: 한 번 울리면, 반대로 3원 벗어날 때까지 다시 안 울림 ──
function checkTargets(rate, state, alerts) {
  for (const t of CONFIG.targets) {
    const key = `${t.dir}-${t.price}`;
    const hit = t.dir === "above" ? rate >= t.price : rate <= t.price;
    const reset = t.dir === "above" ? rate < t.price - 3 : rate > t.price + 3;
    if (hit && !state.targetsFired[key]) {
      state.targetsFired[key] = true;
      const word = t.dir === "above" ? "이상으로 올랐어요" : "이하로 내려갔어요";
      alerts.push(["목표 환율 도달", `환율 ${rate.toFixed(2)}원 — ${t.price}원 ${word}`, 5]);
    } else if (reset) {
      state.targetsFired[key] = false;
    }
  }
}

// ── 급변동: 최근 N분 최고/최저 대비 N원 이상 움직이면 ──
function checkSpike(rate, state, alerts, now) {
  const sp = CONFIG.spike;
  const windowMs = sp.minutes * 60 * 1000;
  state.history.push({ t: now, p: rate });
  state.history = state.history.filter((h) => now - h.t <= windowMs);
  if (!sp.enabled) return;
  if (state.lastSpikeAt && now - state.lastSpikeAt < windowMs) return; // 같은 급변동으로 연속 알림 방지

  const prices = state.history.map((h) => h.p);
  const hi = Math.max(...prices);
  const lo = Math.min(...prices);
  if (rate - lo >= sp.won) {
    state.lastSpikeAt = now;
    alerts.push(["⚡ 급등", `${sp.minutes}분 사이 +${(rate - lo).toFixed(2)}원 (${lo.toFixed(2)} → ${rate.toFixed(2)})`, 5]);
  } else if (hi - rate >= sp.won) {
    state.lastSpikeAt = now;
    alerts.push(["⚡ 급락", `${sp.minutes}분 사이 -${(hi - rate).toFixed(2)}원 (${hi.toFixed(2)} → ${rate.toFixed(2)})`, 5]);
  }
}

function evaluate(rate, state, now = Date.now()) {
  const alerts = [];
  checkSplit(rate, state, alerts);
  checkTargets(rate, state, alerts);
  checkSpike(rate, state, alerts, now);
  return alerts;
}

async function tick() {
  try {
    const rate = await getRate();
    const state = loadState();
    const alerts = evaluate(rate, state);
    state.lastRate = rate;
    state.lastCheck = new Date().toISOString();
    saveState(state);
    console.log(`${new Date().toLocaleTimeString("ko-KR")}  USD/KRW = ${rate.toFixed(2)}`);
    for (const [title, msg, pr] of alerts) await notify(title, msg, pr);
  } catch (e) {
    console.log("확인 실패:", e.message);
  }
}

module.exports = { evaluate, CONFIG };

if (require.main === module) {
  if (process.argv.includes("--once")) {
    // GitHub Actions용: 한 번 확인하고 바로 종료 (시작 알림도 보내지 않음)
    tick().then(() => process.exit(0));
  } else {
    // PC용: 계속 켜두고 주기적으로 확인
    console.log("💵 달러 환율 알림 서버 시작! (끄려면 Ctrl + C)");
    notify("알림 서버 시작", "이제 환율을 지켜볼게요 👀", 2);
    tick();
    setInterval(tick, CONFIG.checkEverySec * 1000);
  }
}
