const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const QRCode = require("qrcode");
const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const CURRENT_SHOP_ID = process.env.SHOP_ID || "SHOP-01";
const ADMIN_PIN = process.env.ADMIN_PIN || "1234";
const DB_FILE = path.join(__dirname, `good_keno_${CURRENT_SHOP_ID}.json`);

const PAYTABLE = {
  1: { 1: 3.8 },
  2: { 2: 15 },
  3: { 2: 3, 3: 45 },
  4: { 2: 1, 3: 10, 4: 100 },
  5: { 3: 3, 4: 20, 5: 300 },
  6: { 3: 2, 4: 12, 5: 80, 6: 300 },
  7: { 3: 1, 4: 6, 5: 30, 6: 150, 7: 1000 },
  8: { 4: 4, 5: 15, 6: 75, 7: 400, 8: 2000 },
  9: { 4: 2, 5: 10, 6: 40, 7: 200, 8: 1000, 9: 4000 },
  10: { 4: 1, 5: 5, 6: 25, 7: 100, 8: 500, 9: 2000, 10: 10000 }
};

const SIDE_ODDS = {
  HEADS: 2.0,
  TAILS: 2.0,
  EVENS: 4.0,
  OVER_810: 1.95,
  UNDER_810: 1.95,
  SUM_ODD: 1.95,
  SUM_EVEN: 1.95
};

const ROUND_MS = 240 * 1000;

let state = {
  shopId: CURRENT_SHOP_ID,
  currentRound: 1001,
  roundEndsAt: Date.now() + ROUND_MS,
  roundsHistory: [],
  tickets: {},
  systemBalance: 100000
};

if (fs.existsSync(DB_FILE)) {
  try {
    state = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (e) {}
}

function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2));
  } catch (e) {}
}

function drawTwentyNumbers() {
  const pool = Array.from({ length: 80 }, (_, i) => i + 1);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 20).sort((a, b) => a - b);
}

function finalizeSingleRound(roundNum, endTimeMs) {
  const drawn = drawTwentyNumbers();
  const sum = drawn.reduce((a, b) => a + b, 0);
  const headsCount = drawn.filter(n => n <= 40).length;
  const tailsCount = 20 - headsCount;
  const htResult = headsCount > tailsCount ? "HEADS" : tailsCount > headsCount ? "TAILS" : "EVENS";
  const ouResult = sum > 810 ? "OVER_810" : sum < 810 ? "UNDER_810" : "EXACT_810";
  const oeResult = sum % 2 === 0 ? "SUM_EVEN" : "SUM_ODD";

  const roundData = {
    round: roundNum,
    drawn,
    sum,
    headsCount,
    tailsCount,
    htResult,
    ouResult,
    oeResult,
    time: new Date(endTimeMs).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })
  };

  state.roundsHistory.unshift(roundData);
  if (state.roundsHistory.length > 100) state.roundsHistory.pop();

  Object.values(state.tickets).forEach(t => {
    if (t.round === roundNum && t.status === "PENDING") {
      if (t.betType === "NUMBERS") {
        const hits = t.picks.filter(n => drawn.includes(n)).length;
        const mult = PAYTABLE[t.picks.length]?.[hits] || 0;
        t.hits = hits;
        t.winAmount = t.stake * mult;
      } else {
        const won = [htResult, ouResult, oeResult].includes(t.sidePick);
        t.hits = won ? 1 : 0;
        t.winAmount = won ? t.stake * (SIDE_ODDS[t.sidePick] || 0) : 0;
      }
      t.status = t.winAmount > 0 ? "WON_UNPAID" : "LOST";
    }
  });
}

function catchUpMissedRounds() {
  let caughtUp = 0;
  const now = Date.now();
  while (now >= state.roundEndsAt) {
    finalizeSingleRound(state.currentRound, state.roundEndsAt);
    state.currentRound++;
    state.roundEndsAt += ROUND_MS;
    caughtUp++;
    if (caughtUp > 500) {
      state.roundEndsAt = now + ROUND_MS;
      break;
    }
  }
  if (caughtUp > 0) saveDB();
}

catchUpMissedRounds();
setInterval(catchUpMissedRounds, 500);

function calculateStats(history) {
  const counts = {};
  for (let i = 1; i <= 80; i++) counts[i] = 0;
  history.slice(0, 20).forEach(r => r.drawn.forEach(n => counts[n]++));
  const sorted = Object.entries(counts).map(([n, c]) => ({ num: Number(n), count: c }));
  sorted.sort((a, b) => b.count - a.count || a.num - b.num);
  return {
    hot: sorted.slice(0, 5).map(x => x.num),
    cold: sorted.slice(-5).map(x => x.num)
  };
}

function normalizeTicketCode(raw) {
  let code = String(raw || "").trim().toUpperCase();
  if (code && !code.includes("-")) {
    code = `${CURRENT_SHOP_ID}-GD-${code}`;
  }
  return code;
}

function checkAdminPin(req, res) {
  const pin = String(req.headers["x-admin-pin"] || req.body?.adminPin || "").trim();
  if (pin !== ADMIN_PIN) {
    res.status(401).json({ error: "Access Denied: Invalid Admin PIN!" });
    return false;
  }
  return true;
}

app.post("/api/verify-pin", (req, res) => {
  if (checkAdminPin(req, res)) {
    res.json({ ok: true, message: "Admin PIN Verified" });
  }
});

app.get("/api/state", (req, res) => {
  const secondsLeft = Math.max(0, Math.ceil((state.roundEndsAt - Date.now()) / 1000));
  const stats = calculateStats(state.roundsHistory);
  res.json({
    shopId: CURRENT_SHOP_ID,
    currentRound: state.currentRound,
    secondsLeft,
    lastRoundData: state.roundsHistory[0] || null,
    recentHistory: state.roundsHistory.slice(0, 8),
    hot: stats.hot,
    cold: stats.cold,
    paytable: PAYTABLE,
    sideOdds: SIDE_ODDS
  });
});

app.post("/api/ticket", async (req, res) => {
  const { betType, picks, sidePick, stake, branch } = req.body;
  const cleanStake = Number(stake);
  if (!cleanStake || cleanStake <= 0) return res.status(400).json({ error: "Please enter a valid stake amount" });

  const rawCode = "GD-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  const fullTicketId = `${CURRENT_SHOP_ID}-${rawCode}`;

  const ticketObj = {
    ticketId: fullTicketId,
    shopId: CURRENT_SHOP_ID,
    branch: branch || "Terminal-1",
    round: state.currentRound,
    betType: betType || "NUMBERS",
    picks: [],
    sidePick: null,
    stake: cleanStake,
    status: "PENDING",
    hits: 0,
    winAmount: 0,
    createdAt: new Date().toISOString()
  };

  if (ticketObj.betType === "NUMBERS") {
    if (!Array.isArray(picks) || picks.length < 1 || picks.length > 10) {
      return res.status(400).json({ error: "Select between 1 and 10 numbers" });
    }
    ticketObj.picks = [...new Set(picks.map(Number))].sort((a, b) => a - b);
  } else {
    if (!SIDE_ODDS[sidePick]) return res.status(400).json({ error: "Select a valid side bet" });
    ticketObj.sidePick = sidePick;
  }

  state.tickets[fullTicketId] = ticketObj;
  state.systemBalance += cleanStake;
  saveDB();

  let qrDataUrl = "";
  try {
    qrDataUrl = await QRCode.toDataURL(fullTicketId, { width: 140, margin: 1 });
  } catch (e) {}

  res.json({ message: "Ticket Issued", ticket: ticketObj, qrDataUrl });
});

app.post("/api/cancel", (req, res) => {
  if (!checkAdminPin(req, res)) return;
  const code = normalizeTicketCode(req.body.ticketId);
  if (!code) return res.status(400).json({ error: "Enter Ticket ID" });
  if (!code.startsWith(CURRENT_SHOP_ID + "-")) {
    return res.status(403).json({ error: "Invalid Shop: Ticket belongs to another shop!" });
  }
  const t = state.tickets[code];
  if (!t) return res.status(404).json({ error: "Ticket not found!" });
  if (t.status === "CANCELLED") return res.status(400).json({ error: "Ticket is already cancelled!" });
  if (t.status !== "PENDING" || t.round !== state.currentRound) {
    return res.status(400).json({ error: "Cannot cancel: Round has already drawn!" });
  }

  t.status = "CANCELLED";
  t.cancelledAt = new Date().toISOString();
  t.cancelledBy = req.body.pcName || "Admin";
  state.systemBalance -= t.stake;
  saveDB();
  res.json({ message: `Ticket ${t.ticketId} (${t.stake} ETB) CANCELLED!`, ticket: t });
});

app.post("/api/redeem", (req, res) => {
  if (!checkAdminPin(req, res)) return;
  const code = normalizeTicketCode(req.body.ticketId);
  if (!code) return res.status(400).json({ error: "Enter Ticket ID" });
  if (!code.startsWith(CURRENT_SHOP_ID + "-")) {
    return res.status(403).json({ error: `Invalid Shop: Only valid at ${CURRENT_SHOP_ID}` });
  }
  const t = state.tickets[code];
  if (!t) return res.status(404).json({ error: "Ticket not found!" });

  if (t.status === "CANCELLED") return res.json({ status: "CANCELLED", message: "VOID / CANCELLED Ticket!", ticket: t });
  if (t.status === "PENDING") return res.json({ status: "PENDING", message: `Round #${t.round} has not drawn yet!`, ticket: t });
  if (t.status === "LOST") return res.json({ status: "LOST", message: `NOT A WINNER (${t.hits} hits)`, ticket: t });
  if (t.status === "PAID") return res.json({ status: "PAID", message: "ALREADY REDEEMED / PAID!", ticket: t });

  t.status = "PAID";
  t.paidAt = new Date().toISOString();
  t.paidByPc = req.body.pcName || "Admin";
  state.systemBalance -= t.winAmount;
  saveDB();

  res.json({
    status: "PAID_NOW",
    message: `WINNER! Paid Out ${t.winAmount} ETB`,
    ticket: t
  });
});

app.get("/api/unpaid", (req, res) => {
  if (!checkAdminPin(req, res)) return;
  const list = Object.values(state.tickets).filter(t => t.status === "WON_UNPAID").reverse();
  res.json(list);
});

app.get("/api/round/:num", (req, res) => {
  const num = Number(req.params.num);
  const found = state.roundsHistory.find(r => r.round === num);
  if (!found) return res.status(404).json({ error: "Round not found" });
  res.json(found);
});

app.get("/api/audit", (req, res) => {
  if (!checkAdminPin(req, res)) return;
  const all = Object.values(state.tickets);
  const activeTickets = all.filter(t => t.status !== "CANCELLED");
  const cancelledTickets = all.filter(t => t.status === "CANCELLED");

  const grossCut = all.reduce((s, t) => s + t.stake, 0);
  const totalCancelled = cancelledTickets.reduce((s, t) => s + t.stake, 0);
  const netSales = activeTickets.reduce((s, t) => s + t.stake, 0);
  const totalPaid = activeTickets.filter(t => t.status === "PAID").reduce((s, t) => s + t.winAmount, 0);
  const unpaidLiability = activeTickets.filter(t => t.status === "WON_UNPAID").reduce((s, t) => s + t.winAmount, 0);

  res.json({
    shopId: CURRENT_SHOP_ID,
    systemBalance: state.systemBalance,
    grossCutCount: all.length,
    grossCutAmount: grossCut,
    cancelledCount: cancelledTickets.length,
    cancelledAmount: totalCancelled,
    netSalesCount: activeTickets.length,
    netSalesAmount: netSales,
    paidCount: activeTickets.filter(t => t.status === "PAID").length,
    totalPaidAmount: totalPaid,
    unpaidAmount: unpaidLiability,
    netCashRemaining: netSales - totalPaid,
    recentTickets: all.slice(-30).reverse()
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`GOOD KENO (${CURRENT_SHOP_ID}) running on port ${PORT}`);
});
