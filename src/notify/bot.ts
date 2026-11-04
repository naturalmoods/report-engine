import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "../core/config.ts";
import type { Db } from "../core/db.ts";
import { sourceEnv } from "../core/env.ts";
import { log } from "../core/log.ts";
import { approve, send, type Deps } from "../delivery/flow.ts";
import { AiText } from "../report/ai.ts";
import { draftsMessage, reportButtons } from "./alerts.ts";
import { notify, tgCall, type TgDeps } from "./telegram.ts";

type Msg = { chat: { id: number }; text?: string; reply_to_message?: { text?: string } };
type Update = { update_id: number; message?: Msg; callback_query?: { id: string; data?: string; message?: Msg } };

export interface Bot {
  db: Db;
  clients: Client[];
  outDir: string;
  baseUrl: string | undefined;
  sendDeps: () => Deps; // R2 + Postal; only requested when something is sent or uploaded
  regenerate: (client: Client, month: string, ai: AiText) => Promise<string>; // report with the edited text → new preview link
}

// Telegram control instead of approve/send commands. The cron starts `bot` every minute, one run long-polls getUpdates
// for POLL_S seconds (supercronic does not start a job while its previous run is still going).
// - any message in the chat: the reports awaiting sending, with buttons (draftsMessage)
// - "ask:<id>:<month>": confirmation with the recipients; "yes:<id>:<month>": approve (if draft) + send; "no": nothing
// - "edt:<id>:<month>": the AI text as an editable message; the reply to it is the new text (regenerate, new preview)
// - "skp:<id>:<month>": confirmation; "rmv:<id>:<month>": the unsent report row is deleted, so it leaves the list
//   (the data stays, `report <month> --client <id>` makes it again)
// Only the TELEGRAM_CHAT_ID chat is obeyed. callback_data and the replied message come from the client, so the client id
// and month are checked against the config and the reports table. Updates are confirmed before handling: a crash loses
// a press (press again) instead of repeating it every minute; a repeated "yes" is harmless, send does not send a sent report again.
const POLL_S = 50;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const EDIT = "Szerkesztés:";
const HEADS = { summary: "Összefoglaló:", workItems: "A hónap munkái:", suggestions: "Javaslatok:" } as const;

export const formatAiText = (ai: AiText): string =>
  [HEADS.summary, ai.summary, "", HEADS.workItems, ...ai.workItems.map((i) => `- ${i}`), "", HEADS.suggestions, ...ai.suggestions.map((i) => `- ${i}`)].join("\n");

// The edited text back: everything before the first heading is ignored (the copied instruction lines); list lines may start with -, • or *.
export function parseAiText(text: string): AiText {
  const parts: Record<keyof typeof HEADS, string[]> = { summary: [], workItems: [], suggestions: [] };
  let cur: keyof typeof HEADS | undefined;
  for (const line of text.split("\n").map((l) => l.trim())) {
    const head = (Object.keys(HEADS) as (keyof typeof HEADS)[]).find((k) => line.toLowerCase() === HEADS[k].toLowerCase());
    if (head) cur = head;
    else if (cur && line) parts[cur].push(cur === "summary" ? line : line.replace(/^[-•*]\s*/, ""));
  }
  if (!cur) throw new Error(`nem találom a fejléceket (${Object.values(HEADS).join(", ")}); hagyd meg őket a szövegben`);
  const r = AiText.safeParse({ summary: parts.summary.join(" "), workItems: parts.workItems.filter(Boolean), suggestions: parts.suggestions.filter(Boolean) });
  if (!r.success) throw new Error("üres az összefoglaló, vagy túl sok a pont (munkák legfeljebb 8, javaslatok legfeljebb 3)");
  return r.data;
}

// shortcut: drafts made before ai.json existed (until 2026-11) have the text only in the rendered page; this reads the AI block
// of index.html back (format of aiBlock in src/report/index.ts). Delete once those reports are sent.
const UNESC: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
export function aiFromPage(page: string): AiText | undefined {
  const block = /<section class="ai">([\s\S]*?)<\/section>/.exec(page)?.[1];
  if (!block) return undefined;
  const un = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (m) => UNESC[m]);
  const list = (h: string) => [...(new RegExp(`<h3>${h}</h3><ul>([\\s\\S]*?)</ul>`).exec(block)?.[1] ?? "").matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => un(m[1]));
  return { summary: un(/<p>([\s\S]*?)<\/p>/.exec(block)?.[1] ?? ""), workItems: list("A hónap munkái"), suggestions: list("Javaslatok") };
}

export async function pollBot(bot: Bot, deps: TgDeps & { timeout?: number } = {}): Promise<void> {
  const { db, clients } = bot;
  const chatId = sourceEnv("telegram", deps.env).TELEGRAM_CHAT_ID;
  const timeout = deps.timeout ?? POLL_S;
  const res = await tgCall("getUpdates", { timeout, allowed_updates: ["message", "callback_query"] }, deps, (timeout + 10) * 1000);
  const updates = ((await res.json()) as { result: Update[] }).result;
  if (!updates.length) return;
  await tgCall("getUpdates", { offset: Math.max(...updates.map((u) => u.update_id)) + 1, timeout: 0, limit: 1 }, deps);
  const ours = (m?: Msg) => String(m?.chat.id) === chatId;
  const say = (text: string, markup?: Parameters<typeof notify>[2]) => notify(text, deps, markup);

  // The report a button or reply points to, if it exists and is not sent yet.
  async function target(id: string | undefined, month: string | undefined) {
    const client = clients.find((c) => c.id === id);
    const status = client && MONTH.test(month ?? "") ? (db.prepare("SELECT status FROM reports WHERE client_id = ? AND month = ?").pluck().get(client.id, month) as string | undefined) : undefined;
    if (!client || !status) return void (await say(`${id} ${month}: nincs ilyen riport.`));
    if (status === "sent") return void (await say(`${client.name} ${month}: már ki van küldve.`));
    return { client, month: month!, status };
  }

  async function pending() {
    const months = db.prepare("SELECT DISTINCT month FROM reports WHERE status IN ('draft', 'approved') ORDER BY month").pluck().all() as string[];
    const msgs = months.map((m) => draftsMessage(db, clients, m, bot.baseUrl)).filter((m) => !!m);
    if (!msgs.length) await say("report-engine: nincs kiküldésre váró riport.");
    for (const m of msgs) await say(m.text, m.buttons);
  }

  async function press(data: string) {
    const [action, id, month] = data.split(":");
    if (action === "no") return void (await say("Rendben, nem csinálok semmit."));
    const t = await target(id, month);
    if (!t) return;
    const { client } = t;
    if (action === "ask") {
      const to = client.recipients.map((r) => r.email).join(", ") || "nincs címzett a configban";
      await say(`${client.name} ${t.month}: jóváhagyom és kiküldöm ide: ${to}?`, [[
        { text: "Igen, küldöm", callback_data: `yes:${client.id}:${t.month}` },
        { text: "Mégse", callback_data: "no" },
      ]]);
    } else if (action === "yes") {
      if (t.status === "draft") approve(db, client.id, t.month);
      const r = await send(bot.sendDeps(), client, t.month);
      await say(r === "sent" ? `${client.name} ${t.month}: kiküldve ${client.recipients.length} címzettnek.` : `${client.name} ${t.month}: már ki van küldve.`);
    } else if (action === "skp") {
      await say(`${client.name} ${t.month}: kihagyjam ezt a riportot? Nem megy ki, és eltűnik a listából.`, [[
        { text: "Igen, kihagyom", callback_data: `rmv:${client.id}:${t.month}` },
        { text: "Mégse", callback_data: "no" },
      ]]);
    } else if (action === "rmv") {
      db.prepare("DELETE FROM reports WHERE client_id = ? AND month = ? AND status != 'sent'").run(client.id, t.month);
      await say(`${client.name} ${t.month}: kihagyva. Ha mégis kell, a szerveren: report ${t.month} --client ${client.id} --live`);
    } else if (action === "edt") {
      if (t.status !== "draft") return void (await say(`${client.name} ${t.month}: már jóvá van hagyva, nem szerkeszthető.`));
      const dir = join(bot.outDir, client.id, t.month);
      let ai: AiText | undefined;
      try {
        ai = JSON.parse(readFileSync(join(dir, "ai.json"), "utf8"));
      } catch {
        try {
          ai = aiFromPage(readFileSync(join(dir, "index.html"), "utf8"));
        } catch {} // no AI text (without --live, or failed): an empty template
      }
      const note = ai ? "" : "\nEhhez a riporthoz nincs elmentett szöveg: az előnézetből másold át, vagy írd meg újra.";
      await say(`${EDIT} ${client.id} ${t.month}\nMásold ki, írd át, és küldd vissza válaszként erre az üzenetre. A fejléceket hagyd meg, a pontok „-” jellel kezdődjenek.${note}\n\n${formatAiText(ai ?? { summary: "", workItems: [], suggestions: [] })}`, { force_reply: true });
    }
  }

  // A reply to an "Szerkesztés: <id> <month>" message: the new AI text.
  async function edited(m: Msg) {
    const [, id, month] = m.reply_to_message!.text!.split("\n")[0].split(" ");
    const t = await target(id, month);
    if (!t) return;
    if (t.status !== "draft") return void (await say(`${t.client.name} ${t.month}: már jóvá van hagyva, nem szerkeszthető.`));
    let ai: AiText;
    try {
      ai = parseAiText(m.text ?? "");
    } catch (e) {
      return void (await say(`Nem mentettem: ${(e as Error).message}. Javítsd, és küldd újra válaszként a szerkesztő üzenetre.`));
    }
    const url = await bot.regenerate(t.client, t.month, ai);
    await say(`${t.client.name} ${t.month}: a szöveg frissítve. Előnézet: ${url}`, reportButtons(t.client, t.month));
  }

  for (const u of updates) {
    try {
      if (u.message && ours(u.message)) await (u.message.reply_to_message?.text?.startsWith(EDIT) ? edited(u.message) : pending());
      const q = u.callback_query;
      if (!q) continue;
      // Without an answer the button keeps spinning in the app. A failed answer (a press older than Telegram's answer window,
      // e.g. made during a deploy) must not stop the action itself.
      await tgCall("answerCallbackQuery", { callback_query_id: q.id }, deps).catch((e) => log("warn", "gombnyomás-nyugta nem ment el", { reason: (e as Error).message }));
      if (ours(q.message)) await press(q.data ?? "");
    } catch (e) {
      await say(`report-engine, Telegram-parancs: ${(e as Error).message}`);
    }
  }
}
