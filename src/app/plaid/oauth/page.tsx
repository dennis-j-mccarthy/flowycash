"use client";

import { useEffect, useState } from "react";
import { usePlaidLink } from "react-plaid-link";

// OAuth banks (U.S. Bank, Chase, ...) send the user to the bank's own site to
// sign in, then back here. Plaid Link must be re-opened with the SAME link
// token it was opened with plus this page's full URL; it then finishes on its
// own and hands us the public token. BankLink saves that token to localStorage
// before opening Link so we can find it here.

const TOKEN_KEY = "flowycash-plaid-link-token";
const PICK_KEY = "flowycash-plaid-pick";

export default function PlaidOAuthReturn() {
  const [token, setToken] = useState<string | null>(null);
  const [href, setHref] = useState<string>("");
  const [msg, setMsg] = useState("Finishing your bank connection…");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let t: string | null = null;
    try { t = localStorage.getItem(TOKEN_KEY); } catch {}
    setHref(window.location.href);
    if (!t) { setFailed(true); setMsg("This window lost track of the connection. Open Connect bank in the calendar and start again."); return; }
    setToken(t);
  }, []);

  const { open, ready } = usePlaidLink({
    token,
    receivedRedirectUri: href || undefined,
    onSuccess: async (public_token, metadata) => {
      setMsg("Reading your accounts…");
      try {
        const res = await fetch("/api/plaid/exchange", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public_token, metadata }) });
        const r = await res.json();
        if (r.error && !r.ok) throw new Error(String(r.error));
        try {
          sessionStorage.setItem(PICK_KEY, JSON.stringify({ itemId: r.itemId, institutionName: r.institutionName || metadata.institution?.name || "Bank", accounts: r.accounts || [], account: r.account || null }));
          localStorage.removeItem(TOKEN_KEY);
        } catch {}
        window.location.replace("/app?bank=1");
      } catch (e) {
        setFailed(true);
        setMsg(e instanceof Error ? e.message : String(e));
      }
    },
    onExit: (err) => {
      try { localStorage.removeItem(TOKEN_KEY); } catch {}
      if (err) { setFailed(true); setMsg(err.display_message || err.error_message || "The bank connection was not completed."); }
      else window.location.replace("/app?bank=1");
    },
  });

  useEffect(() => { if (token && href && ready) open(); }, [token, href, ready, open]);

  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", fontFamily: "system-ui, -apple-system, sans-serif", background: "#f8fafc", color: "#0f172a", padding: 24 }}>
      <div style={{ maxWidth: 420, textAlign: "center" }}>
        <div style={{ fontWeight: 800, fontSize: 22, letterSpacing: -0.5, marginBottom: 10 }}>flowycash</div>
        <p style={{ fontSize: 15, lineHeight: 1.5, color: failed ? "#b91c1c" : "#334155" }}>{msg}</p>
        {failed && <a href="/app" style={{ display: "inline-block", marginTop: 14, padding: "10px 16px", borderRadius: 10, background: "#0f172a", color: "#fff", textDecoration: "none", fontWeight: 600 }}>Back to the calendar</a>}
      </div>
    </div>
  );
}
