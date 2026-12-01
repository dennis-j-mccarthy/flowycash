import { prisma } from "@/lib/prisma";
import { loadState } from "@/lib/load-state";
import { reconcile, type BankTransaction } from "@/lib/reconcile";
import { decryptToken, plaid, todayKey } from "@/lib/plaid";
import { addDays, lastResetDate } from "@/lib/catchup";

// One sync of one linked bank login: read the tracked account's balance,
// pull transactions posted since the last cursor, and (when apply is true)
// write today's balance reset plus "already cleared" moves through the same
// reconcile() the screenshot path uses. Never deletes anything.

export interface SyncResult {
  itemId: string;
  institutionName: string;
  account: { id: string; name: string; mask: string; balance: number; posted: number | null } | null;
  accounts: { id: string; name: string; mask: string; balance: number; type: string }[];
  transactions: BankTransaction[];
  unknown: UnknownRow[]; // posted at the bank, nothing on the calendar matches (already in the balance)
  applied: { reset: boolean; moved: number } | null;
  error?: string;
}

export interface UnknownRow { date: string; name: string; amount: number; type: "income" | "expense" }

export const unknownKey = (r: { date: string; name: string; amount: number }) => `${r.date}|${r.name}|${r.amount}`;

function parseList<T>(s: string | null | undefined): T[] {
  try { const v = JSON.parse(s || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}

// Rows the user already added or dropped stay gone, even when the same
// transactions come back from the bank on the next pull.
function mergeUnknown(prev: string, add: UnknownRow[], dismissed: Set<string>, minDate: string): UnknownRow[] {
  const list = parseList<UnknownRow>(prev);
  const seen = new Set(list.map(unknownKey));
  add.forEach((r) => { const k = unknownKey(r); if (!seen.has(k)) { list.push(r); seen.add(k); } });
  return list
    .filter((r) => r.date >= minDate && !dismissed.has(unknownKey(r)))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 200);
}

type Item = Awaited<ReturnType<typeof prisma.plaidItem.findFirstOrThrow>>;

export async function syncItem(item: Item, opts: { apply: boolean }): Promise<SyncResult> {
  const token = decryptToken(item.accessToken);
  const api = plaid();
  const base: SyncResult = { itemId: item.itemId, institutionName: item.institutionName, account: null, accounts: [], transactions: [], unknown: [], applied: null };
  try {
    const bal = await api.accountsBalanceGet({ access_token: token });
    const accounts = bal.data.accounts.map((a) => ({
      id: a.account_id,
      name: a.official_name || a.name,
      mask: a.mask || "",
      // "available" is what the bank will honour right now: posted minus
      // pending charges and holds. "current" is only what has posted, which
      // reads like yesterday's balance. Prefer available for spending
      // accounts; credit cards only report current.
      balance: Number((String(a.type) === "depository" ? (a.balances.available ?? a.balances.current) : (a.balances.current ?? a.balances.available)) ?? 0),
      posted: a.balances.current == null ? null : Number(a.balances.current),
      available: a.balances.available,
      type: String(a.type),
      subtype: String(a.subtype || ""),
    }));
    base.accounts = accounts.map(({ id, name, mask, balance, type }) => ({ id, name, mask, balance, type }));

    // Which account does the calendar follow? The chosen one, else the only
    // checking account, else nothing until the user picks.
    let tracked = accounts.find((a) => a.id === item.trackedAccountId) || null;
    if (!tracked) {
      const checking = accounts.filter((a) => a.type === "depository" && a.subtype === "checking");
      if (checking.length === 1) tracked = checking[0];
    }
    if (tracked) base.account = { id: tracked.id, name: tracked.name, mask: tracked.mask, balance: tracked.balance, posted: tracked.posted };

    // Transactions since the last cursor. Only posted rows; pending ones are
    // not in the balance yet and would double count.
    let cursor = item.cursor || undefined;
    const added: BankTransaction[] = [];
    for (let i = 0; i < 20; i++) {
      const page = await api.transactionsSync({ access_token: token, cursor, count: 500 });
      page.data.added.forEach((t) => {
        if (t.pending) return;
        if (tracked && t.account_id !== tracked.id) return;
        added.push({ date: t.date, name: t.merchant_name || t.name, amount: -Number(t.amount), runningBalance: null });
      });
      cursor = page.data.next_cursor;
      if (!page.data.has_more) break;
    }
    base.transactions = added;

    const now = new Date();
    const update: Record<string, unknown> = { lastSyncedAt: now, status: "ok", lastError: "" };
    if (tracked) {
      update.lastBalance = tracked.balance;
      if (!item.trackedAccountId) { update.trackedAccountId = tracked.id; update.trackedName = tracked.name; update.trackedMask = tracked.mask; }
    }

    // Match the new posted rows against the calendar whenever there is a
    // tracked account, so the panel can show what the bank has that the
    // calendar does not. Writes happen only under apply.
    // Only the recent window matters: anything before the last balance reset
    // (and never more than 14 days back) is already baked into a balance the
    // user accepted. On a first link this keeps 90 days of history from
    // landing in the panel as 800 "unknown" rows.
    let matched: ReturnType<typeof reconcile> | null = null;
    const today = todayKey();
    const dismissed = new Set(parseList<string>(item.dismissed));
    let since = addDays(today, -14);
    if (tracked && added.length) {
      const state = await loadState(item.userId);
      const lastReset = lastResetDate(state);
      if (lastReset && lastReset < today && lastReset > since) since = lastReset;
      const recent = added.filter((t) => t.date >= since);
      base.transactions = recent;
      if (recent.length) {
        matched = reconcile({ accounts: [{ name: tracked.name, last4: tracked.mask, balance: tracked.balance }], transactions: recent }, state);
        base.unknown = matched.unaccounted
          .map((u) => ({ date: u.date, name: u.name, amount: u.amount, type: (u.type === "income" ? "income" : "expense") as "income" | "expense" }))
          .filter((u) => !dismissed.has(unknownKey(u)));
      }
    }
    // Remember the list on every pull, read-only or not, so the panel is
    // stable and a dismissed row does not reappear on the next Check balance.
    const mergedUnknown = mergeUnknown(item.lastUnknown, base.unknown, dismissed, since);
    update.lastUnknown = JSON.stringify(mergedUnknown);
    base.unknown = mergedUnknown;

    if (opts.apply && tracked) {
      await prisma.balanceReset.upsert({
        where: { userId_date: { userId: item.userId, date: today } },
        update: { amount: tracked.balance },
        create: { userId: item.userId, date: today, amount: tracked.balance },
      });
      let moved = 0;
      if (matched) {
        for (const m of matched.moved) {
          await prisma.override.upsert({
            where: { transactionId_occurrenceDate: { transactionId: m.txId, occurrenceDate: m.occurrenceDate } },
            update: { movedTo: m.to },
            create: { transactionId: m.txId, occurrenceDate: m.occurrenceDate, movedTo: m.to },
          });
          moved++;
        }
      }
      update.cursor = cursor; // consume the cursor only once the rows have been acted on
      base.applied = { reset: true, moved };
    }
    await prisma.plaidItem.update({ where: { id: item.id }, data: update });
    return base;
  } catch (e) {
    const err = e as { response?: { data?: { error_code?: string; error_message?: string } }; message?: string };
    const code = err.response?.data?.error_code || "";
    const msg = err.response?.data?.error_message || err.message || "sync failed";
    await prisma.plaidItem.update({
      where: { id: item.id },
      data: { status: code === "ITEM_LOGIN_REQUIRED" ? "login_required" : "error", lastError: `${code} ${msg}`.trim() },
    });
    return { ...base, error: `${code} ${msg}`.trim() };
  }
}
