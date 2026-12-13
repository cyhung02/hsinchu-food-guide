#!/usr/bin/env node
/* 抽卡資格有效期檢查（Codex P0-3）。
 * 所有店家的 checked_date 都是同一天時，抽卡池會在同一天歸零（目前是 2027-01-12）。
 * 本腳本不自動延長查核有效期，只報告：每天、三餐預設抵達時間各有多少間店可抽，
 * 以及哪一天開始有某一餐抽不到（候選池歸零）。
 * 用法：node scripts/check-expiry.mjs [--days 45]
 * exit 0：今天三餐都還抽得到；exit 1：今天已有某一餐抽不到（要立刻安排目錄更新）。
 * 跑在 .github/workflows/catalog-health.yml（手動／目錄變更時觸發）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseCalendarDate, parseTime, CHECK_VALID_DAYS } from "./catalog-schema.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MEALS = {
  breakfast: { label: "早餐", def: "08:30", window: [360, 660] },
  lunch: { label: "午餐", def: "12:30", window: [660, 900] },
  dinner: { label: "晚餐", def: "18:30", window: [1020, 1260] },
};
const MS_PER_DAY = 86400000;
const MINUTES_PER_DAY = 1440;

const daysArg = Number(process.argv.find((a) => a.startsWith("--days="))?.slice(7) ?? 45);
const DAYS = Number.isFinite(daysArg) && daysArg > 0 ? Math.min(daysArg, 90) : 45;

const taipeiFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function taipeiParts(date) {
  const p = {};
  for (const { type, value } of taipeiFmt.formatToParts(date)) p[type] = value;
  return p;
}
function taipeiToday(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * MS_PER_DAY);
  const p = taipeiParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}
function getDayHours(weekly, timestamp) {
  return weekly?.[new Date(timestamp).getUTCDay()] ?? [];
}
function toRanges(hours, offset) {
  if (hours === "closed" || !hours) return [];
  const ranges = [];
  for (const { opens, closes } of hours) {
    const start = parseTime(opens);
    const end = closes === "24:00" ? MINUTES_PER_DAY : parseTime(closes);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) continue;
    ranges.push([offset + start, offset + end + (end < start ? MINUTES_PER_DAY : 0)]);
  }
  return ranges;
}
/* 與 app.js checkEligibility 同規則（簡化版：只算預設抵達時間，不含 drawPaused 檢查）。 */
function eligibleOn(shop, meal, dateStr) {
  const { def, window: [mealStart, mealEnd] } = MEALS[meal];
  const arrivalMinute = parseTime(def);
  if (arrivalMinute < mealStart || arrivalMinute >= mealEnd) return false;
  if (!shop.meal_tags.includes(meal)) return false;
  const arrivalDay = parseCalendarDate(dateStr);
  const checkedDay = parseCalendarDate(shop.checked_date);
  if (!Number.isFinite(checkedDay) || checkedDay > arrivalDay) return false;
  if (arrivalDay - checkedDay > CHECK_VALID_DAYS * MS_PER_DAY) return false;
  const weekly = shop.hours;
  if (weekly === null || weekly === undefined) return false;
  const today = getDayHours(weekly, arrivalDay);
  if (today === "closed") return false;
  const yesterday = getDayHours(weekly, arrivalDay - MS_PER_DAY);
  const ranges = [...toRanges(yesterday, -MINUTES_PER_DAY), ...toRanges(today, 0)].sort(([a], [b]) => a - b);
  if (ranges.length === 0) return false;
  let openUntil = arrivalMinute;
  for (const [start, end] of ranges) {
    if (start > openUntil) break;
    openUntil = Math.max(openUntil, end);
    if (openUntil >= arrivalMinute + 30) return true;
  }
  return false;
}

const manifest = JSON.parse(readFileSync(join(ROOT, "data", "manifest.json"), "utf8"));
const shops = JSON.parse(readFileSync(join(ROOT, manifest.catalog), "utf8"));

const rows = [];
let zeroDate = null;
for (let d = 0; d < DAYS; d++) {
  const date = taipeiToday(d);
  const row = { date };
  for (const meal of Object.keys(MEALS)) {
    row[meal] = shops.filter((s) => eligibleOn(s, meal, date)).length;
  }
  rows.push(row);
  if (zeroDate === null && Object.values(MEALS).some((_, i) => row[Object.keys(MEALS)[i]] === 0)) {
    zeroDate = date;
  }
}

console.log(`目錄 ${manifest.catalog}（${shops.length} 間），台北今天 ${rows[0].date}，預設抵達時間可抽店數：`);
console.log("日期        早餐 午餐 晚餐");
for (const r of rows) {
  const mark = (r.breakfast === 0 || r.lunch === 0 || r.dinner === 0) ? " ← 有一餐抽不到" : "";
  console.log(`${r.date}  ${String(r.breakfast).padStart(4)} ${String(r.lunch).padStart(4)} ${String(r.dinner).padStart(4)}${mark}`);
  if (zeroDate !== null && r.date === zeroDate) break; // 印到歸零那天就好，後面全是 0
}
const today = rows[0];
const todayZero = Object.keys(MEALS).filter((m) => today[m] === 0);
if (todayZero.length > 0) {
  console.error(`\n❌ 今天已有餐別抽不到：${todayZero.map((m) => MEALS[m].label).join("、")}（checked_date 已過 30 天有效期）。請立刻安排目錄更新，不要只改日期——查核確實完成後才能刷新 checked_date。`);
  process.exit(1);
}
if (zeroDate) {
  const daysLeft = Math.round((parseCalendarDate(zeroDate) - parseCalendarDate(rows[0].date)) / MS_PER_DAY);
  console.log(`\n⚠️ 抽卡池將在 ${zeroDate}（${daysLeft} 天後）開始有餐別抽不到。請在那之前完成每週更新、刷新 checked_date。`);
} else {
  console.log(`\n✅ 未來 ${DAYS} 天內三餐都抽得到。`);
}
