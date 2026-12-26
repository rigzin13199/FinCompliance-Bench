#!/usr/bin/env node
/**
 * FinCompliance-Bench v1.1 — Zero-Dependency 9-Column Provenance CSV & Live URL / SFC API Verifier
 * Usage:
 *   node scripts/verify_urls.mjs <path/to/evidence.csv> [--concurrency 8] [--timeout 8000] [--schema-only] [--strict-network]
 */

import fs from "node:fs";

const args = process.argv.slice(2);

function getPositiveIntFlag(flag, fallback, maxVal = Number.MAX_SAFE_INTEGER) {
  const idx = args.indexOf(flag);
  if (idx === -1) return fallback;
  if (idx + 1 >= args.length) {
    console.error(`[ARG FAIL] Missing value for ${flag}; expected a positive integer.`);
    process.exit(1);
  }
  const raw = args[idx + 1];
  if (!/^\d+$/.test(raw)) {
    console.error(`[ARG FAIL] Invalid value for ${flag}: "${raw}" (must be a positive integer >= 1).`);
    process.exit(1);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxVal) {
    console.error(`[ARG FAIL] Invalid value for ${flag}: "${raw}" (must be integer in [1, ${maxVal}]).`);
    process.exit(1);
  }
  return parsed;
}

const schemaOnly = args.includes("--schema-only");
const strictNetwork = args.includes("--strict-network");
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
    "Usage: node scripts/verify_urls.mjs <path/to/evidence.csv> [--concurrency 8] [--timeout 8000] [--schema-only] [--strict-network]"
  );
  process.exit(1);
}

const concurrency = getPositiveIntFlag("--concurrency", 8, 128);
const timeoutMs = getPositiveIntFlag("--timeout", 8000, 2147483647);

const OFFICIAL_ZH_HEADERS = [
  "证据编号",
  "步骤",
  "类别(香港法例/内地监管/跨境通道/两地罚单)",
  "发布机构",
  "文件标题或受罚主体",
  "发布或生效日期",
  "关键数值或罚则摘要",
  "证据等级(L1/L2/L3)",
  "官方直链URL"
];

const OFFICIAL_EN_HEADERS = [
  "evidence_id",
  "step",
  "category",
  "issuer",
  "title_or_entity",
  "date",
  "key_fact_summary",
  "evidence_tier",
  "source_url"
];

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;
  let malformedQuote = false;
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
        // Strict RFC 4180: after closing quote, next char must be delimiter, newline, or EOF
        if (next !== undefined && next !== "," && next !== "\r" && next !== "\n") {
          malformedQuote = true;
        }
      } else {
        field += c;
      }
    } else {
      if (c === '"') {
        if (!fieldStart) {
          malformedQuote = true;
        }
        inQuotes = true;
        fieldStart = false;
      } else if (c === ",") {
        row.push(field);
        field = "";
        fieldStart = true;
      } else if (c === "\r" && next === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        fieldStart = true;
        i++;
      } else if (c === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        fieldStart = true;
      } else {
        field += c;
        fieldStart = false;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return {
    rows: rows.filter((r) => !(r.length === 1 && r[0].trim() === "")),
    unclosedQuote: inQuotes,
    malformedQuote
  };
}

function isValidHostname(hostname) {
  if (!hostname || hostname.length > 253) return false;
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true; // IPv6 literal
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  const isIpv4 = labels.length === 4 && labels.every((l) => /^\d{1,3}$/.test(l) && Number(l) <= 255);
  if (isIpv4) return true;
  return labels.every((l) => l.length >= 1 && l.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(l));
}

function parseValidHttpUrl(raw) {
  let cleaned = raw.split("#")[0].replace(/[,;，。；>]+$/g, "").trim();
  while (cleaned.endsWith(")")) {
    const opens = (cleaned.match(/\(/g) || []).length;
    const closes = (cleaned.match(/\)/g) || []).length;
    if (closes > opens) cleaned = cleaned.slice(0, -1);
    else break;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isValidHostname(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function matchesHeaderSet(actual, expected) {
  return actual.length === expected.length && actual.every((h, i) => h.trim() === expected[i]);
}

async function checkUrl(rawUrl) {
  const parsed = parseValidHttpUrl(rawUrl);
  if (!parsed) {
    return { ok: false, kind: "invalid_url", status: 0, sfcApiVerified: null, url: rawUrl };
  }
  const url = parsed.href;
  const isSec = /(^|\.)sec\.gov$/i.test(parsed.hostname);
  const headers = {
    "User-Agent": isSec
      ? process.env.SEC_USER_AGENT || "FinComplianceBench/1.1 (+https://github.com/rigzin13199/FinCompliance-Bench)"
      : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0"
  };

  // Detect SFC enforcement press release refNo ONLY on genuine sfc.hk hosts
  const isSfcHost = /(^|\.)sfc\.hk$/i.test(parsed.hostname);
  const sfcPrMatch = isSfcHost ? url.match(/refNo=(\d{2}PR\d+)|enforcement-news\/(\d{2}PR\d+)/i) : null;
  let sfcApiVerified = null;
  if (sfcPrMatch) {
    const refNo = (sfcPrMatch[1] || sfcPrMatch[2]).toUpperCase();
    try {
      const apiRes = await fetch(
        `https://apps.sfc.hk/edistributionWeb/api/news/content?refNo=${encodeURIComponent(refNo)}&lang=EN`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (apiRes.ok) {
        const data = await apiRes.json().catch(() => null);
        const apiRef = String(data?.newsRefNo || data?.refNo || "").toUpperCase();
        const hasHeadline = Boolean(data && (data.headline || data.title || data.content));
        sfcApiVerified =
          apiRef === refNo && hasHeadline ? `SFC_API_OK(${refNo})` : `SFC_API_MISMATCH(${refNo})`;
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
      if (attempt.method === "GET" && res.body) {
        await res.body.cancel().catch(() => {});
      }
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, kind: "live", status: res.status, sfcApiVerified, url };
      }
      // Fall back from HEAD to GET before declaring 404/410 or unresolved 3xx, since some servers reject HEAD
      if (attempt.method === "HEAD") {
        continue;
      }
      if (res.status === 404 || res.status === 410) {
        return { ok: false, kind: "dead_404", status: res.status, sfcApiVerified, url };
      }
      if (res.status >= 300 && res.status < 400) {
        return { ok: false, kind: `unresolved_${res.status}`, status: res.status, sfcApiVerified, url };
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
  const { rows, unclosedQuote, malformedQuote } = parseCsv(content);
  if (unclosedQuote) {
    console.error("[SCHEMA FAIL] Unclosed double quote detected in CSV.");
    process.exit(1);
  }
  if (malformedQuote) {
    console.error("[SCHEMA FAIL] Malformed double-quote boundary detected in CSV (strict RFC 4180).");
    process.exit(1);
  }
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
  } else if (!matchesHeaderSet(header, OFFICIAL_ZH_HEADERS) && !matchesHeaderSet(header, OFFICIAL_EN_HEADERS)) {
    console.error(
      `[SCHEMA FAIL] Header names do not match official 9-column ZH or EN schema. Got: ${header.join(", ")}`
    );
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
    const rawParts = r[8].split("|");
    const hasEmptyPart = rawParts.some((u) => !u.trim());
    const rawTokens = rawParts.map((u) => u.trim()).filter(Boolean);
    const validUrls = rawTokens.map((u) => parseValidHttpUrl(u)).filter(Boolean);
    if (hasEmptyPart || validUrls.length === 0 || validUrls.length !== rawTokens.length) {
      console.error(`[URL INVALID/MISSING] Line ${lineNo} (${id}): column 9 must contain valid HTTP(S) URL(s) with valid hostname and no empty pipe segments.`);
      missingUrlRows++;
    } else {
      validUrls.forEach((parsed) => urlQueue.push({ id, lineNo, url: parsed.href }));
    }
  });

  const uniqueQueuedUrls = new Set(urlQueue.map((u) => u.url)).size;
  console.log(`=== FinCompliance-Bench Provenance CSV Audit: ${csvPath} ===`);
  console.log(
    `Rows: ${dataRows.length} | Schema Errors: ${schemaErrors} | Duplicate IDs: ${duplicateIds} | Empty Cells: ${emptyCells} | Missing/Invalid URL Rows: ${missingUrlRows} | URLs Queued: ${urlQueue.length} (${uniqueQueuedUrls} unique)`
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
  const workerCount = Math.min(concurrency, urlQueue.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  if (results.length !== urlQueue.length) {
    console.error(`[INTERNAL FAIL] Checked ${results.length} URLs, expected ${urlQueue.length}.`);
    process.exit(1);
  }

  const okCount = results.filter((r) => r.ok).length;
  const dead404 = results.filter((r) => r.kind === "dead_404");
  const netTimeouts = results.filter((r) => r.kind === "timeout_or_tls");
  const otherHttp = results.filter((r) => !r.ok && r.kind !== "dead_404" && r.kind !== "timeout_or_tls");
  const sfcChecked = results.filter((r) => r.sfcApiVerified);
  const sfcOk = sfcChecked.filter((r) => r.sfcApiVerified.startsWith("SFC_API_OK"));
  const sfcFailedList = sfcChecked.filter((r) => !r.sfcApiVerified.startsWith("SFC_API_OK"));
  const sfcFailed = sfcFailedList.length;

  console.log(
    `\nLive Check: ${okCount}/${results.length} HTTP 2xx | Dead 404/410: ${dead404.length} | Timeout/TLS: ${netTimeouts.length} | Other Non-2xx: ${otherHttp.length} | SFC API refNos OK: ${sfcOk.length}/${sfcChecked.length}`
  );

  if (dead404.length > 0) {
    console.log("\n--- TRUE DEAD LINKS (404/410) ---");
    for (const f of dead404) {
      console.log(`  Line ${f.lineNo} [${f.id}] status=${f.status} ${f.sfcApiVerified || ""} -> ${f.url}`);
    }
  }
  if (netTimeouts.length > 0) {
    console.log("\n--- UNVERIFIED / TIMEOUT / TLS RESET (Not counted as verified live; check manually or use --strict-network) ---");
    for (const f of netTimeouts) {
      console.log(`  Line ${f.lineNo} [${f.id}] ${f.error || "Timeout"} ${f.sfcApiVerified || ""} -> ${f.url}`);
    }
  }
  if (otherHttp.length > 0) {
    console.log("\n--- OTHER NON-2XX (Not counted as verified live; unresolved 3xx or WAF/UA challenge) ---");
    for (const f of otherHttp) {
      console.log(`  Line ${f.lineNo} [${f.id}] status=${f.status} ${f.sfcApiVerified || ""} -> ${f.url}`);
    }
  }
  if (sfcFailedList.length > 0) {
    console.log("\n--- SFC API VERIFICATION FAILURES ---");
    for (const f of sfcFailedList) {
      console.log(`  Line ${f.lineNo} [${f.id}] ${f.sfcApiVerified} -> ${f.url}`);
    }
  }

  const hasUnverifiedNet = netTimeouts.length > 0 || otherHttp.length > 0 || sfcFailed > 0;
  if (hasUnverifiedNet && !strictNetwork) {
    console.log(
      "\nWARNING: Some URLs or SFC API checks could not be verified over the current network. Re-run with --strict-network to fail on unverified checks."
    );
  }

  if (
    schemaErrors > 0 ||
    duplicateIds > 0 ||
    emptyCells > 0 ||
    missingUrlRows > 0 ||
    dead404.length > 0 ||
    (strictNetwork && hasUnverifiedNet)
  ) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
