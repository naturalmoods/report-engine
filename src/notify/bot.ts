import type { Client } from "../core/config.ts";
import type { Db } from "../core/db.ts";
import { sourceEnv } from "../core/env.ts";
import { approve, send, type Deps } from "../delivery/flow.ts";
import { draftsMessage } from "./alerts.ts";
import { notify, tgCall, type TgDeps } from "./telegram.ts";

type Chat = { chat: { id: number } };
type Update = { update_id: number; message?: Chat; callback_query?: { id: string; data?: string; message?: Chat } };

// Telegram control instead of approve/send commands. The cron starts `bot` every minute, one run long-polls getUpdates
// for POLL_S seconds (supercronic does not start a job while its previous run is still going).
// - any message in the chat: the reports awaiting sending, with buttons (draftsMessage)
// - "ask:<id>:<month>" button: confirmation with the recipients; "yes:<id>:<month>": approve (if draft) + send; "no": nothing.
// Only the TELEGRAM_CHAT_ID chat is obeyed. callback_data comes from the client, so the client id and month are checked
// against the config and the reports table. Updates are confirmed before handling: a crash loses a press (press again)
// instead of repeating it every minute; a repeated "yes" is harmless, send does not send a sent report again.
const POLL_S = 50;

export async function pollBot(db: Db, clients: Client[], sendDeps: () => Deps, baseUrl: string | undefined, deps: TgDeps & { timeout?: number } = {}): Promise<void> {
  const chatId = sourceEnv("telegram", deps.env).TELEGRAM_CHAT_ID;
  const timeout = deps.timeout ?? POLL_S;
  const res = await tgCall("getUpdates", { timeout, allowed_updates: ["message", "callback_query"] }, deps, (timeout + 10) * 1000);
  const updates = ((await res.json()) as { result: Update[] }).result;
  if (!updates.length) return;
  await tgCall("getUpdates", { offset: Math.max(...updates.map((u) => u.update_id)) + 1, timeout: 0, limit: 1 }, deps);
  const ours = (m?: Chat) => String(m?.chat.id) === chatId;

  const statusOf = (id: string, month: string) => db.prepare("SELECT status FROM reports WHERE client_id = ? AND month = ?").pluck().get(id, month) as string | undefined;

  async function pending() {
    const months = db.prepare("SELECT DISTINCT month FROM reports WHERE status IN ('draft', 'approved') ORDER BY month").pluck().all() as string[];
    const msgs = months.map((m) => draftsMessage(db, clients, m, baseUrl)).filter((m) => !!m);
    if (!msgs.length) await notify("report-engine: nincs kiküldésre váró riport.", deps);
    for (const m of msgs) await notify(m.text, deps, m.buttons);
  }

  async function press(data: string) {
    const [action, id, month] = data.split(":");
    if (action === "no") return void (await notify("Rendben, nem küldöm ki.", deps));
    const client = clients.find((c) => c.id === id);
    const status = client && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? statusOf(client.id, month) : undefined;
    if (!client || !status) return void (await notify(`${id} ${month}: nincs ilyen riport.`, deps));
    if (status === "sent") return void (await notify(`${client.name} ${month}: már ki van küldve.`, deps));
    if (action === "ask") {
      const to = client.recipients.map((r) => r.email).join(", ") || "nincs címzett a configban";
      await notify(`${client.name} ${month}: jóváhagyom és kiküldöm ide: ${to}?`, deps, [[
        { text: "Igen, küldöm", callback_data: `yes:${client.id}:${month}` },
        { text: "Mégse", callback_data: "no" },
      ]]);
    } else if (action === "yes") {
      if (status === "draft") approve(db, client.id, month);
      const r = await send(sendDeps(), client, month);
      await notify(r === "sent" ? `${client.name} ${month}: kiküldve ${client.recipients.length} címzettnek.` : `${client.name} ${month}: már ki van küldve.`, deps);
    }
  }

  for (const u of updates) {
    try {
      if (u.message && ours(u.message)) await pending();
      const q = u.callback_query;
      if (!q) continue;
      // Without an answer the button keeps spinning in the app.
      await tgCall("answerCallbackQuery", { callback_query_id: q.id }, deps);
      if (ours(q.message)) await press(q.data ?? "");
    } catch (e) {
      await notify(`report-engine, Telegram-parancs: ${(e as Error).message}`, deps);
    }
  }
}
