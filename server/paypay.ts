// Port of backend/app/services/paypay_import.py.
import { HttpError, millisOf, parseCents, zonedDate } from "./core";
import { AccountRow, TransactionRow } from "./models";
import { FinanceService } from "./finance";

function decode(content: ArrayBuffer): string {
  for (const encoding of ["utf-8", "shift_jis"]) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(content);
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    } catch {
      continue;
    }
  }
  throw new HttpError(422, "PayPay CSV must be UTF-8 or Shift_JIS encoded");
}

/** Minimal RFC 4180 reader (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Decimal string in the CSV → [cents, decimal text as Python's Decimal(str) prints it]. */
function amount(value: string | undefined): { cents: number; text: string } {
  const cleaned = (value ?? "").replace(/,/g, "").trim();
  if (!cleaned || cleaned === "-") return { cents: 0, text: "0" };
  const cents = parseCents(cleaned);
  if (cents === null) throw new HttpError(422, "PayPay CSV contains an invalid amount");
  return { cents, text: cleaned };
}

const REQUIRED = ["取引日", "出金金額（円）", "入金金額（円）", "取引内容", "取引先", "取引方法"];

export async function previewPayPayImport(finance: FinanceService, account: AccountRow, content: ArrayBuffer) {
  if (account.account_type !== "credit" && account.account_type !== "wallet") {
    throw new HttpError(422, "PayPay CSV import is available for credit cards and e-money accounts");
  }
  const rows = parseCsv(decode(content));
  const header = rows.shift() ?? [];
  if (!REQUIRED.every((name) => header.includes(name))) throw new HttpError(422, "This does not look like a PayPay transaction-history CSV");
  const existing = await finance.db.all<TransactionRow>("SELECT * FROM transactions WHERE user_id = ? AND account_id = ?", finance.userId, account.id);
  const candidates = [];
  for (const cells of rows) {
    if (cells.length === 1 && cells[0] === "") continue; // blank line, as csv.DictReader skips
    const row: Record<string, string | undefined> = Object.fromEntries(header.map((name, i) => [name, cells[i]]));
    const method = (row["取引方法"] ?? "").trim();
    const detail = (row["取引内容"] ?? "").trim();
    const isCharge = detail === "チャージ";
    const cardRow = method.includes("PayPayカード") || method.includes("クレジット");
    const walletRow = method === "PayPay残高";
    // PayPay charges move money from a bank account or the card to the PayPay
    // balance; their source varies, so they are entered by hand, not imported.
    if (isCharge) continue;
    if (account.account_type === "credit" && !cardRow) continue;
    if (account.account_type === "wallet" && !walletRow) continue;
    const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec((row["取引日"] ?? "").trim());
    if (!m) throw new HttpError(422, "PayPay CSV contains an invalid transaction date");
    const occurredAt = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+09:00`;
    const occurredDate = `${m[1]}-${m[2]}-${m[3]}`;
    const outgoing = amount(row["出金金額（円）"]);
    const incoming = amount(row["入金金額（円）"]);
    const picked = isCharge || incoming.cents ? incoming : outgoing;
    if (picked.cents <= 0) continue;
    const [kind, type] = isCharge ? ["transfer", "transfer"] : ["transaction", incoming.cents ? "income" : "expense"];
    const duplicate = existing.find((tx) => tx.amount_cents === picked.cents && zonedDate(millisOf(tx.occurred_at), "Asia/Tokyo") === occurredDate);
    candidates.push({
      source_id: (row["取引番号"] || `${occurredAt}:${picked.text}:${detail}`).trim(),
      occurred_at: occurredAt,
      amount: picked.text,
      title: (row["取引先"] || detail || "PayPay取引").trim(),
      description: `PayPay CSV / ${detail} / ${method}`.replace(/^[ /]+|[ /]+$/g, ""),
      type, kind, transaction_method: method,
      duplicate: !!duplicate,
      duplicate_transaction_id: duplicate ? duplicate.id : null,
      duplicate_title: duplicate ? duplicate.title : null,
    });
  }
  return candidates;
}
