#!/usr/bin/env node
/**
 * FinCompliance-Bench v1.1 — Zero-Dependency 9-Column Provenance CSV & Live URL / SFC API Verifier
 * Usage:
 *   node scripts/verify_urls.mjs <path/to/evidence.csv> [--concurrency 8] [--timeout 8000] [--schema-only]
 */

import fs from "node:fs";

const args = process.argv.slice(2);

function getFlagValue(flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  const parsed = Number(args[idx + 1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const schemaOnly = args.includes("--schema-only");
const valueFlags = new Set(["--concurrency", "--timeout"]);
let csvPath = null;
for (let i = 0; i < args.length; i++) {
  if (valueFlags.has(args[i])) {
    i++;
    continue;
  }
  if (!args[i].startsWith("--")) {
    csvPath = args[i];
    break;
  }
}

if (!csvPath) {
  console.error(
    "Usage: node scripts/verify_urls.mjs <path/to/evidence.csv> [--concurrency 8] [--timeout 8000] [--schema-only]"
  );
  process.exit(1);
}

const concurrency = getFlagValue("--concurrency", 8);
const timeoutMs = getFlagValue("--timeout", 8000);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    const next = clean[i + 1];
    if (inQuotes) {
      if (c === '"' && next === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        field += c;
      }
    } else {
      if (c === '"') {
        inQuotes = true;
      } else if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\r" && next === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        i++;
      } else if (c === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += c;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

async function checkUrl(rawUrl) {
  const url = rawUrl.split("#")[0].replace(/[),;，。；>]+$/g, "").trim();
  const isSec = /sec\.gov/i.test(url);
  const headers = {
    "User-Agent": isSec
      ? process.env.SEC_USER_AGENT || "FinComplianceBench/1.1 (+https://github.com/rigzin13199/FinCompliance-Bench)"
      : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0"
  };

  // Detect SFC enforcement press release refNo for direct official API verification
  const sfcPrMatch = url.match(/refNo=(\d{2}PR\d+)|enforcement-news\/(\d{2}PR\d+)/i);
  let sfcApiVerified = null;
  if (sfcPrMatch) {
    const refNo = sfcPrMatch[1] || sfcPrMatch[2];
    try {
      const apiRes = await fetch(
        `https://apps.sfc.hk/edistributionWeb/api/news/content?refNo=${refNo}&lang=EN`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (apiRes.ok) {
        const txt = await apiRes.text();
        sfcApiVerified = txt.includes(refNo) ? `SFC_API_OK(${refNo})` : `SFC_API_EMPTY(${refNo})`;
      } else {
        sfcApiVerified = `SFC_API_${apiRes.status}(${refNo})`;
      }
    } catch {
      sfcApiVerified = `SFC_API_TIMEOUT(${refNo})`;
    }
  }

  const attempts = [
    { method: "HEAD", reqHeaders: headers },
    { method: "GET", reqHeaders: { ...headers, Range: "bytes=0-2047" } },
    { method: "GET", reqHeaders: headers }
  ];

  let lastStatus = 0;
  let lastError = "";
  for (const attempt of attempts) {
    try {
      const res = await fetch(url, {
        method: attempt.method,
        redirect: "follow",
        headers: attempt.reqHeaders,
        signal: AbortSignal.timeout(timeoutMs)
      });
      lastStatus = res.status;
      // Drain small body quickly when doing plain GET
      if (attempt.method === "GET" && res.body) {
        await res.body.cancel().catch(() => {});
      }
      if (res.status >= 200 && res.status < 400) {
        return { ok: true, kind: "live", status: res.status, sfcApiVerified, url };
      }
      if (res.status === 404 || res.status === 410) {
        return { ok: false, kind: "dead_404", status: res.status, sfcApiVerified, url };
      }
    } catch (err) {
      lastError = err.name || "NetworkError";
    }
  }

  const kind = lastStatus === 0 ? "timeout_or_tls" : `http_${lastStatus}`;
  return { ok: false, kind, status: lastStatus, error: lastError, sfcApiVerified, url };
}

async function main() {
  const content = fs.readFileSync(csvPath, "utf8");
  const rows = parseCsv(content);
  if (rows.length < 2) {
    console.error("CSV has no data rows.");
    process.exit(1);
  }

  const header = rows[0];
  const dataRows = rows.slice(1);
  let schemaErrors = 0;
  let emptyCells = 0;
  let missingUrlRows = 0;
  const seenIds = new Set();
  let duplicateIds = 0;

  if (header.length !== 9) {
    console.error(`[SCHEMA FAIL] Header has ${header.length} columns (expected 9).`);
    schemaErrors++;
  }

  const urlQueue = [];
  dataRows.forEach((r, idx) => {
    const lineNo = idx + 2;
    if (r.length !== 9) {
      console.error(`[SCHEMA FAIL] Line ${lineNo}: has ${r.length} columns (expected 9).`);
      schemaErrors++;
      return;
    }
    const id = r[0].trim();
    if (seenIds.has(id)) duplicateIds++;
    seenIds.add(id);
    r.forEach((cell) => {
      if (!cell || !cell.trim()) emptyCells++;
    });
    const urls = r[8]
      .split(/\s*\|\s*/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u));
    if (urls.length === 0) {
      console.error(`[URL MISSING] Line ${lineNo} (${id}): no HTTP(S) URL in column 9.`);
      missingUrlRows++;
    } else {
      urls.forEach((u) => urlQueue.push({ id, lineNo, url: u }));
    }
  });

  console.log(`=== FinCompliance-Bench Provenance CSV Audit: ${csvPath} ===`);
  console.log(
    `Rows: ${dataRows.length} | Schema Errors: ${schemaErrors} | Duplicate IDs: ${duplicateIds} | Empty Cells: ${emptyCells} | Missing URL Rows: ${missingUrlRows} | URLs Queued: ${urlQueue.length}`
  );

  if (schemaOnly) {
    console.log("Mode: --schema-only (network checks skipped).");
    if (schemaErrors > 0 || duplicateIds > 0 || emptyCells > 0 || missingUrlRows > 0) process.exit(1);
    console.log("SCHEMA CHECK PASSED.");
    return;
  }

  let idx = 0;
  const results = [];
  async function worker() {
    while (idx < urlQueue.length) {
      const item = urlQueue[idx++];
      const res = await checkUrl(item.url);
      results.push({ ...item, ...res });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urlQueue.length) }, worker));

  const okCount = results.filter((r) => r.ok).length;
  const dead404 = results.filter((r) => r.kind === "dead_404");
  const netTimeouts = results.filter((r) => r.kind === "timeout_or_tls");
  const otherHttp = results.filter((r) => !r.ok && r.kind !== "dead_404" && r.kind !== "timeout_or_tls");
  const sfcChecked = results.filter((r) => r.sfcApiVerified);
  const sfcOk = sfcChecked.filter((r) => r.sfcApiVerified.startsWith("SFC_API_OK"));

  console.log(
    `\nLive Check: ${okCount}/${results.length} HTTP 2xx/3xx | Dead 404/410: ${dead404.length} | Timeout/TLS: ${netTimeouts.length} | Other Non-2xx: ${otherHttp.length} | SFC API refNos OK: ${sfcOk.length}/${sfcChecked.length}`
  );

  if (dead404.length > 0) {
    console.log("\n--- TRUE DEAD LINKS (404/410) ---");
    for (const f of dead404) {
      console.log(`  Line ${f.lineNo} [${f.id}] status=${f.status} ${f.sfcApiVerified || ""} -> ${f.url}`);
    }
  }
  if (netTimeouts.length > 0) {
    console.log("\n--- TIMEOUT / TLS RESET (Verify manually; may be regional/cross-border gov throttling) ---");
    for (const f of netTimeouts) {
      console.log(`  Line ${f.lineNo} [${f.id}] ${f.error || "Timeout"} ${f.sfcApiVerified || ""} -> ${f.url}`);
    }
  }
  if (otherHttp.length > 0) {
    console.log("\n--- OTHER NON-2XX (May be WAF/UA challenge; verify in browser) ---");
    for (const f of otherHttp) {
      console.log(`  Line ${f.lineNo} [${f.id}] status=${f.status} ${f.sfcApiVerified || ""} -> ${f.url}`);
    }
  }

  if (schemaErrors > 0 || duplicateIds > 0 || emptyCells > 0 || missingUrlRows > 0 || dead404.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
