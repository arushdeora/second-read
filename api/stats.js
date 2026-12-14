// Owner-only numbers for the /stats page: users, usage, Claude cost, PayPal + Razorpay (India) revenue and profit.
// POST { days: 30 } with the owner's Google sign-in. Everyone else gets 403.
// The owner's Jarvis app on the laptop can also read it with the private key in STATS_KEY (header x-stats-key).
import { timingSafeEqual } from "node:crypto";
import { guard, fail } from "./_lib.js";
import { isOwner, subscriptionReport, billingEnabled, razorpayEnabled, inrPayments } from "./_billing.js";
import { dbEnabled } from "./_db.js";
import { selectAll, priceOf, SEARCH_PRICE } from "./_stats.js";

export const config = { maxDuration: 60 };
const env = k => String(process.env[k] || "").trim();
// Private key for the owner's Jarvis app. Ignored unless STATS_KEY is set and at least 24 characters long.
function keyOk(req) {
  const want = env("STATS_KEY"), got = String(req.headers["x-stats-key"] || "").trim();
  if (want.length < 24 || !got || got.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
const round = (x, n = 2) => Number((x || 0).toFixed(n));

export default async function handler(req, res) {
  let body;
  if (keyOk(req)) {
    if (req.method !== "POST") return res.status(405).json({ code: "method_not_allowed" });
    body = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
  } else {
    body = await guard(req, res, { cost: 0 }); if (!body) return;
    if (!isOwner(req.srUser)) return res.status(403).json({ code: "owner_only" });
  }
  if (!dbEnabled()) return res.status(200).json({ code: "no_database" });
  try {
    const days = Math.max(1, Math.min(365, Number(body.days) || 30));
    const now = new Date();
    const start = new Date(now); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - (days - 1));
    const sinceISO = start.toISOString();
    const dayList = Array.from({ length: days }, (_, i) => new Date(start.getTime() + i * 864e5).toISOString().slice(0, 10));

    const [events, active, subs, reviews] = await Promise.all([
      selectAll("events", `select=created_at,tool,mode,status,user_hash,plan,words,cost_usd,searches,in_tokens,out_tokens,model&created_at=gte.${encodeURIComponent(sinceISO)}&order=created_at.asc`),
      selectAll("active_days", "select=user_hash,day,plan&order=day.asc"),
      selectAll("subscriptions", "select=id,user_hash,created_at&order=created_at.desc", 500),
      selectAll("feedback", "select=id,created_at,tool,score,comment,kind&kind=in.(review,review_approved)&order=created_at.desc", 2000),
    ]);

    // Users: everyone except the owner. "New" = first day we ever saw them.
    const firstSeen = new Map();
    for (const a of active) if (a.plan !== "owner" && !firstSeen.has(a.user_hash)) firstSeen.set(a.user_hash, a.day);
    const daily = Object.fromEntries(dayList.map(d => [d, { day: d, users: new Set(), newUsers: 0, checks: 0, cost: 0, claude: 0, detector: 0, revenue: 0 }]));
    for (const a of active) if (a.plan !== "owner" && daily[a.day]) daily[a.day].users.add(a.user_hash);
    for (const [, d] of firstSeen) if (daily[d]) daily[d].newUsers++;

    // Usage and Claude cost (the owner's own checks cost real money too, so they count toward cost).
    const tools = {};
    let checks = 0, failed = 0, words = 0, aiCost = 0, ownerCost = 0, limitHits = 0, proSignups = 0, searches = 0, claudeCost = 0, detectorCost = 0;
    for (const e of events) {
      const d = daily[String(e.created_at).slice(0, 10)];
      const cost = Number(e.cost_usd) || 0;
      // cost_usd = Claude tokens + web searches + outside AI detectors (Sapling). Recompute the Claude part
      // from the stored tokens; what's left is what the outside detectors cost.
      const [pin, pout] = priceOf(e.model);
      const claude = Math.min(cost, ((Number(e.in_tokens) || 0) * pin + (Number(e.out_tokens) || 0) * pout) / 1e6 + (Number(e.searches) || 0) * SEARCH_PRICE);
      aiCost += cost; claudeCost += claude; detectorCost += cost - claude; if (e.plan === "owner") ownerCost += cost;
      if (d) { d.cost += cost; d.claude += claude; d.detector += cost - claude; }
      if (e.tool === "billing") { if (e.mode === "pro_signup") proSignups++; continue; }
      if (e.status === 402) { limitHits++; continue; }
      if (e.status >= 400) { failed++; continue; }
      checks++; words += Number(e.words) || 0; searches += Number(e.searches) || 0;
      if (d) d.checks++;
      const label = e.tool === "write" ? (e.mode || "write") : e.tool === "humanize" ? "humanize" : e.tool;
      const t = tools[label] = tools[label] || { tool: label, checks: 0, words: 0, cost: 0 };
      t.checks++; t.words += Number(e.words) || 0; t.cost += cost;
    }

    // Revenue: actual PayPal payments for every subscription we've seen, plus Razorpay (India) payments
    // read straight from Razorpay (so Razorpay passes in the subscriptions table are skipped here, to avoid counting them twice).
    let gross = 0, fees = 0, net = 0, proActive = 0; const currencies = new Set(), subStatus = {}, subList = [];
    const isInr = id => /^PASS-[MY]-pay_/.test(String(id || ""));
    const inrList = razorpayEnabled() ? await inrPayments(sinceISO).catch(e => { console.error("Razorpay stats failed", e && e.message); return { error: true, payments: [] }; }) : null;
    if (billingEnabled()) {
      const reports = await Promise.all(subs.filter(s => !isInr(s.id)).slice(0, 100).map(s => subscriptionReport(s.id, sinceISO).catch(() => null)));
      subList.push(...reports.filter(Boolean).map(r => ({ id: r.id.slice(0, 6) + "…", status: r.status, plan: r.plan || null, lastPayment: r.lastPayment || null, nextBilling: r.nextBilling || null, check: r.check || null })));
      for (const r of reports.filter(Boolean)) {
        if (r.status === "ACTIVE") proActive++;
        subStatus[r.status] = (subStatus[r.status] || 0) + 1;
        for (const p of r.payments) {
          gross += p.gross; fees += p.fee; net += p.net; currencies.add(p.currency);
          const d = daily[String(p.time).slice(0, 10)]; if (d) d.revenue += p.net;
        }
      }
    }

    // One-time Pro passes (PayPal or Razorpay) never show as ACTIVE subscriptions: count a pass as a
    // Pro member while it is still running (1 month = 31 days, 1 year = 366 days from when it was bought).
    for (const sub of subs) {
      const m = /^PASS-([MY])-/.exec(String(sub.id || "")); if (!m) continue;
      const end = Date.parse(sub.created_at) + (m[1] === "Y" ? 366 : 31) * 864e5;
      if (end > now.getTime()) proActive++;
    }

    // India: rupee totals for the stats page, and the same money in USD (at INR_PER_USD) inside the overall revenue.
    let inr = null;
    if (inrList) {
      const rate = Number(env("INR_PER_USD") || 88) || 88, toUsd = x => x / rate;
      const paid = inrList.payments.filter(p => p.status === "captured" || p.status === "refunded");
      const sum = k => Math.round(paid.reduce((t, p) => t + p[k], 0) * 100) / 100;
      for (const p of paid) {
        gross += toUsd(p.amount - p.refunded); fees += toUsd(p.fee); net += toUsd(p.net);
        const d = daily[p.time.slice(0, 10)]; if (d) d.revenue += toUsd(p.net);
      }
      if (paid.length) currencies.add("USD");
      inr = {
        error: !!inrList.error, rate, payments: paid.length,
        months: paid.filter(p => p.period === "month" && p.status === "captured").length, years: paid.filter(p => p.period === "year" && p.status === "captured").length,
        refunds: paid.filter(p => p.refunded > 0).length, failed: inrList.payments.filter(p => p.status === "failed").length,
        gross: sum("amount"), refunded: sum("refunded"), fees: sum("fee"), tax: sum("tax"), net: sum("net"),
        netUsd: round(sum("net") / rate),
        list: inrList.payments.filter(p => p.status !== "created").slice(0, 100),
      };
    }

    const fixedMonthly = Number(env("FIXED_MONTHLY_COSTS_USD")) || 0;
    const fixed = fixedMonthly * days / 30;
    const allUsers = new Set(); for (const d of Object.values(daily)) for (const u of d.users) allUsers.add(u);
    // Returning = active in this period but first seen before it started (or, per day, before that day).
    const startDay = dayList[0];
    let returningUsers = 0; for (const u of allUsers) if ((firstSeen.get(u) || startDay) < startDay) returningUsers++;
    // Each sign-in day in the period, split into new (first ever visit that day) and returning users.
    // Users are shown by a short anonymous ID only: EssayWiz doesn't store names or emails.
    const userDay = new Map();
    for (const e of events) {
      if (e.plan === "owner" || !e.user_hash) continue;
      const k = e.user_hash + "|" + String(e.created_at).slice(0, 10);
      const v = userDay.get(k) || { last: e.created_at, checks: 0 };
      v.last = e.created_at; if (e.tool !== "billing" && e.status < 400) v.checks++;
      userDay.set(k, v);
    }
    const logins = { new: [], returning: [] };
    for (const a of active) {
      if (a.plan === "owner" || !daily[a.day]) continue;
      const v = userDay.get(a.user_hash + "|" + a.day) || {};
      const row = { day: a.day, at: v.last || null, user: String(a.user_hash).slice(0, 6), plan: a.plan || "free", checks: v.checks || 0 };
      (firstSeen.get(a.user_hash) === a.day ? logins.new : logins.returning).push(row);
    }
    const byRecent = (x, y) => String(y.at || y.day).localeCompare(String(x.at || x.day));
    logins.new.sort(byRecent); logins.returning.sort(byRecent);
    logins.new = logins.new.slice(0, 100); logins.returning = logins.returning.slice(0, 100);
    const today = daily[dayList[dayList.length - 1]];

    return res.status(200).json({
      days, since: sinceISO, generatedAt: now.toISOString(),
      summary: {
        users: allUsers.size, newUsers: Object.values(daily).reduce((n, d) => n + d.newUsers, 0), returningUsers,
        activeToday: today ? today.users.size : 0, totalUsers: firstSeen.size,
        checks, failed, limitHits, words, searches,
        proActive, proSignups, subscriptionsKnown: subs.length, subStatus, subList,
        gross: round(gross), fees: round(fees), net: round(net), currency: [...currencies].join("/") || "USD",
        aiCost: round(aiCost, 4), claudeCost: round(claudeCost, 4), detectorCost: round(detectorCost, 4), ownerAiCost: round(ownerCost, 4), costPerCheck: checks ? round(aiCost / checks, 4) : 0,
        fixedMonthly, fixed: round(fixed), profit: round(net - aiCost - fixed),
      },
      daily: dayList.map(d => ({ day: d, users: daily[d].users.size, newUsers: daily[d].newUsers, returning: Math.max(0, daily[d].users.size - daily[d].newUsers), checks: daily[d].checks, cost: round(daily[d].cost, 4), claude: round(daily[d].claude, 4), detector: round(daily[d].detector, 4), revenue: round(daily[d].revenue) })),
      logins,
      tools: Object.values(tools).map(t => ({ ...t, cost: round(t.cost, 4), avgCost: round(t.cost / t.checks, 4) })).sort((a, b) => b.checks - a.checks),
      billing: billingEnabled(), razorpay: razorpayEnabled(), inr,
      reviews: {
        count: reviews.length,
        average: reviews.length ? round(reviews.reduce((n, r) => n + (Number(r.score) || 0), 0) / reviews.length, 1) : 0,
        stars: [5, 4, 3, 2, 1].map(k => ({ stars: k, count: reviews.filter(r => Number(r.score) === k).length })),
        approved: reviews.filter(r => r.kind === "review_approved").length,
        latest: reviews.slice(0, 50).map(r => ({ id: r.id, at: r.created_at, tool: r.tool, stars: Number(r.score) || 0, comment: r.comment || "", approved: r.kind === "review_approved" })),
      },
    });
  } catch (e) { return fail(res, e); }
}
