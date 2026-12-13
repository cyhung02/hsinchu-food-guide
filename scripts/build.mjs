#!/usr/bin/env node
/* Cloudflare Pages 建置指令：node scripts/build.mjs
 * 1. 把 images/*.b64 解碼回圖片檔（GitHub 工具只能推文字檔，二進制圖片以 .b64 存放；
 *    若圖片本機檔已存在就跳過，之後若改用瀏覽器上傳真實圖片也能直接用）。
 * 2. 跑目錄驗證；驗證失敗 → exit 1 → Pages 建置失敗，舊版繼續跑。
 * 3. 解碼成功後刪除 .b64，不讓它們佔用部署內容。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const imgDir = join(ROOT, "images");

let decoded = 0, skipped = 0;
if (existsSync(imgDir)) {
  for (const f of readdirSync(imgDir)) {
    if (!f.endsWith(".b64")) continue;
    const target = join(imgDir, f.slice(0, -4));
    if (existsSync(target)) { skipped++; continue; }
    const buf = Buffer.from(readFileSync(join(imgDir, f), "utf8").replace(/\s+/g, ""), "base64");
    if (buf.length === 0) {
      console.error(`解碼失敗（空檔）：images/${f}`);
      process.exit(1);
    }
    writeFileSync(target, buf);
    decoded++;
  }
}
console.log(`圖片解碼：${decoded} 個新解出，${skipped} 個已存在跳過`);

// 驗證目錄
const v = spawnSync(process.execPath, [join(ROOT, "scripts", "validate-catalog.mjs")], { stdio: "inherit" });
if (v.status !== 0) {
  console.error("目錄驗證失敗，建置中止，舊版繼續跑。");
  process.exit(v.status ?? 1);
}

// 驗證通過後才清掉 .b64（部署內容不需要它們）
if (existsSync(imgDir)) {
  for (const f of readdirSync(imgDir)) {
    if (f.endsWith(".b64")) rmSync(join(imgDir, f));
  }
}
console.log("建置完成 ✅");
