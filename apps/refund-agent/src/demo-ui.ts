export const DEMO_UI_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Focused, zero-dependency local demonstration UI for M8 Refund-Resolution Reference Agent.
 * - API key kept strictly in page memory (password input only; never web storage or URLs).
 * - All dynamic values rendered via `document.createElement` and `textContent` only.
 */
export function renderRefundDemoHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Tomato AI — Refund-Resolution Reference Agent</title>
<style>
  :root {
    --bg: #0f1117; --surface: #161a23; --surface-2: #1e2430;
    --border: #2a3140; --text: #eef1f6; --muted: #98a2b3;
    --accent: #ef4444; --ok: #22c55e; --warn: #f59e0b;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 14px; }
  header { padding: 14px 24px; background: var(--surface); border-bottom: 1px solid var(--border); display: flex; flex-wrap: wrap; gap: 10px; justify-content: space-between; align-items: center; }
  .brand { font-size: 17px; font-weight: 700; } .brand span { color: var(--accent); }
  main { max-width: 1120px; margin: 0 auto; padding: 20px 24px 40px; display: grid; gap: 16px; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  h2 { margin: 0 0 10px; font-size: 15px; }
  label { display: block; font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
  input, textarea, select, button { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; font-size: 13px; }
  input, textarea { width: 100%; }
  textarea { min-height: 74px; resize: vertical; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 10px; }
  button { cursor: pointer; font-weight: 600; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.approve { background: #14532d; border-color: var(--ok); color: #dcfce7; }
  button.reject { background: #450a0a; border-color: var(--accent); color: #fee2e2; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
  .muted { color: var(--muted); font-size: 12px; }
  .pre { background: var(--surface-2); padding: 10px; border-radius: 6px; font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: var(--surface-2); border: 1px solid var(--border); }
  .pill.pending { border-color: var(--warn); color: #fcd34d; }
  .pill.approved { border-color: var(--ok); color: #86efac; }
  .pill.rejected { border-color: var(--accent); color: #fca5a5; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
</style>
</head>
<body>
<header>
  <div>
    <div class="brand"><span>Tomato</span> Refund-Resolution Reference Agent (M8)</div>
    <div class="muted">Simulated drafts only · Calls Tomato AI gateway exclusively · Zero direct provider access</div>
  </div>
  <div class="row" style="margin-top:0">
    <input id="apiKeyInput" type="password" style="width:240px" autocomplete="off" placeholder="Team API key (tmt_...)" aria-label="Team API key" />
    <button id="loadBtn" type="button">Load Orders &amp; Drafts</button>
  </div>
</header>
<main>
  <div id="notice" class="card muted">Enter a Tomato AI team API key (kept strictly in JS memory) and submit a simulated refund request.</div>

  <div class="grid">
    <div class="card">
      <h2>1. Submit Refund Request</h2>
      <label for="orderIdInput">Order ID (optional — extracted from message if omitted)</label>
      <input id="orderIdInput" type="text" placeholder="e.g. ORD-1002" value="ORD-1002" />
      <label for="messageInput">Customer Message (treated strictly as untrusted data)</label>
      <textarea id="messageInput">Order ORD-1002 arrived damaged. The ceramic mug handle is cracked.</textarea>
      <div class="row">
        <label style="display:flex;gap:6px;align-items:center;margin:0"><input id="evidenceCheck" type="checkbox" style="width:auto" checked /> Evidence provided</label>
        <label style="display:flex;gap:6px;align-items:center;margin:0"><input id="replaceCheck" type="checkbox" style="width:auto" /> Prefer replacement</label>
      </div>
      <div class="row">
        <button id="submitBtn" class="primary" type="button">Resolve via Tomato Gateway</button>
      </div>
    </div>

    <div class="card">
      <h2>2. Latest Resolution &amp; Calculation</h2>
      <div id="resultHost" class="muted">No request submitted yet.</div>
    </div>
  </div>

  <div class="card">
    <h2>3. Simulated Refund Drafts (Human Approval Gate)</h2>
    <div id="draftsHost" class="muted">Load drafts after entering your team API key.</div>
  </div>

  <div class="card">
    <h2>4. Fixture Orders Reference</h2>
    <div id="ordersHost" class="muted">Click "Load Orders &amp; Drafts" to inspect available deterministic order fixtures.</div>
  </div>
</main>
<script>
(function() {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  };
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };
  function getKey() { return byId("apiKeyInput").value.trim(); }
  function setNotice(msg) { byId("notice").textContent = msg; }

  async function api(path, opts) {
    const key = getKey();
    if (!key) throw new Error("Enter a team API key first.");
    const res = await fetch(path, Object.assign({}, opts, {
      headers: Object.assign({ "authorization": "Bearer " + key, "content-type": "application/json" }, (opts && opts.headers) || {})
    }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && data.error.message) || ("HTTP " + res.status));
    return data;
  }

  function renderDrafts(drafts) {
    const host = byId("draftsHost");
    clear(host);
    if (!drafts || drafts.length === 0) {
      host.appendChild(el("div", "muted", "No simulated refund drafts created yet."));
      return;
    }
    const t = el("table");
    const tr0 = el("tr");
    ["Order", "Resolution", "Amount", "Policy", "Status", "Human Action"].forEach((h) => tr0.appendChild(el("th", "", h)));
    t.appendChild(tr0);
    for (const d of drafts) {
      const tr = el("tr");
      tr.appendChild(el("td", "", d.order_id));
      tr.appendChild(el("td", "", d.resolution));
      tr.appendChild(el("td", "", d.currency + " " + Number(d.refund_amount).toFixed(2)));
      tr.appendChild(el("td", "", d.policy_reference));
      const pCls = d.status === "approved" ? "approved" : d.status === "rejected" ? "rejected" : "pending";
      const sTd = el("td");
      sTd.appendChild(el("span", "pill " + pCls, d.status));
      tr.appendChild(sTd);
      const aTd = el("td");
      if (d.status === "pending_human_approval") {
        const appBtn = el("button", "approve", "Approve");
        appBtn.addEventListener("click", async () => {
          try {
            await api("/api/refunds/drafts/" + encodeURIComponent(d.draft_id) + "/approve", {
              method: "POST",
              body: JSON.stringify({ reviewer: "demo-human-reviewer", note: "Approved via local demo UI" })
            });
            setNotice("Simulated draft " + d.draft_id + " approved by human reviewer.");
            await loadLists();
          } catch (err) { setNotice("Error: " + err.message); }
        });
        const rejBtn = el("button", "reject", "Reject");
        rejBtn.style.marginLeft = "6px";
        rejBtn.addEventListener("click", async () => {
          try {
            await api("/api/refunds/drafts/" + encodeURIComponent(d.draft_id) + "/reject", {
              method: "POST",
              body: JSON.stringify({ reviewer: "demo-human-reviewer", note: "Rejected via local demo UI" })
            });
            setNotice("Simulated draft " + d.draft_id + " rejected by human reviewer.");
            await loadLists();
          } catch (err) { setNotice("Error: " + err.message); }
        });
        aTd.appendChild(appBtn);
        aTd.appendChild(rejBtn);
      } else {
        aTd.textContent = d.decided_by || "decided";
      }
      tr.appendChild(aTd);
      t.appendChild(tr);
    }
    host.appendChild(t);
  }

  function renderOrders(orders) {
    const host = byId("ordersHost");
    clear(host);
    const t = el("table");
    const tr0 = el("tr");
    ["Order", "Status", "Category", "Items", "Delivered"].forEach((h) => tr0.appendChild(el("th", "", h)));
    t.appendChild(tr0);
    for (const o of orders) {
      const tr = el("tr");
      tr.appendChild(el("td", "", o.order_id));
      tr.appendChild(el("td", "", o.status));
      tr.appendChild(el("td", "", o.category));
      tr.appendChild(el("td", "", o.items.map((i) => i.name + " (INR " + (i.unit_price_paise / 100).toFixed(2) + ")").join(", ")));
      tr.appendChild(el("td", "", o.delivered_at ? o.delivered_at.slice(0, 10) : "in transit"));
      t.appendChild(tr);
    }
    host.appendChild(t);
  }

  async function loadLists() {
    const [ordersRes, draftsRes] = await Promise.all([api("/api/orders"), api("/api/refunds/drafts")]);
    renderOrders(ordersRes.orders || []);
    renderDrafts(draftsRes.drafts || []);
  }

  byId("loadBtn").addEventListener("click", async () => {
    try { await loadLists(); setNotice("Loaded orders and team-scoped drafts."); }
    catch (err) { setNotice("Error: " + err.message); }
  });

  byId("submitBtn").addEventListener("click", async () => {
    try {
      setNotice("Running 10-step refund workflow through Tomato AI gateway...");
      const data = await api("/api/refunds/resolve", {
        method: "POST",
        body: JSON.stringify({
          order_id: byId("orderIdInput").value.trim() || undefined,
          customer_message: byId("messageInput").value,
          evidence_provided: byId("evidenceCheck").checked,
          prefer_replacement: byId("replaceCheck").checked
        })
      });
      const host = byId("resultHost");
      clear(host);
      host.appendChild(el("div", "pre", JSON.stringify({
        resolution: data.resolution,
        calculation: data.calculation,
        draft_status: data.draft ? data.draft.status : null,
        gateway_audit: data.gateway_audit,
        workflow_steps: data.ticket.workflow_steps
      }, null, 2)));
      await loadLists();
      setNotice("Workflow completed. Draft requires human approval before marking approved.");
    } catch (err) {
      setNotice("Error: " + err.message);
    }
  });
})();
</script>
</body>
</html>`;
}
