import type { Client } from "../core/config.ts";
import type { Db } from "../core/db.ts";
import { staleSources } from "../core/health.ts";
import { previewUrl } from "../delivery/flow.ts";
import { registry } from "../sources/registry.ts";
import { notify, type Keyboard } from "./telegram.ts";

type Deps = Parameters<typeof notify>[1];
export type Failure = { client_id: string; source: string; error: string };

const first = (s: string) => s.split("\n")[0].slice(0, 200);

// At command start: the highest id of runs so far. Only rows newer than this are the command's own runs.
// ponytail: an error of a concurrent other command (e.g. uptime during a long collect) can get in too; separate run-id tracking is needed if this bothers.
export const baseline = (db: Db): number => db.prepare("SELECT coalesce(max(id), 0) FROM runs").pluck().get() as number;

export const failuresSince = (db: Db, since: number): Failure[] =>
  db.prepare("SELECT client_id, source, coalesce(error, '') AS error FROM runs WHERE id > ? AND status = 'error' ORDER BY id").all(since) as Failure[];

// One aggregated message, not one per client: client, source, first line of the error.
export const failureMessage = (command: string, fs: Failure[]): string =>
  `report-engine, ${command}: ${fs.length} hibás futás\n${fs.map((f) => `- ${f.client_id} / ${f.source}: ${first(f.error)}`).join("\n")}`;

// A repeating error (uptime writes the same network error every 5 minutes) alerts at most hourly:
// the same command+client+source+error-first-line is not sent again within an hour. The state is in source_state
// (client_id='_', source='alerts'); recorded only after a successful send, so a Telegram outage does not swallow an alert.
export async function alertFailures(db: Db, command: string, since: number, deps?: Deps & { now?: number }): Promise<void> {
  const now = deps?.now ?? Date.now();
  db.prepare("DELETE FROM source_state WHERE client_id = '_' AND source = 'alerts' AND value < ?").run(new Date(now - 7 * 86_400_000).toISOString());
  const key = (f: Failure) => `${command}|${f.client_id}|${f.source}|${first(f.error)}`;
  const last = db.prepare("SELECT value FROM source_state WHERE client_id = '_' AND source = 'alerts' AND key = ?").pluck();
  const fresh = failuresSince(db, since).filter((f) => {
    const t = last.get(key(f)) as string | undefined;
    return !t || now - Date.parse(t) >= 3600_000;
  });
  if (!fresh.length || !(await notify(failureMessage(command, fresh), deps))) return;
  const set = db.prepare("INSERT INTO source_state (client_id, source, key, value) VALUES ('_', 'alerts', ?, ?) ON CONFLICT (client_id, source, key) DO UPDATE SET value = excluded.value");
  for (const f of fresh) set.run(key(f), new Date(now).toISOString());
}

// Dead-man: an enabled source has not run successfully for 36 hours (core/health.ts, same as status --health).
export const staleMessage = (stale: { client: string; source: string; last: string | null }[]): string =>
  `report-engine: elavult forrás, 36 órája nem futott sikeresen\n${stale.map((s) => `- ${s.client} / ${s.source} (utolsó siker: ${s.last ?? "soha"})`).join("\n")}`;

export async function alertStale(db: Db, clients: Client[], deps?: Deps): Promise<void> {
  const stale = staleSources(db, clients, registry.map((s) => s.id));
  if (stale.length) await notify(staleMessage(stale), deps);
}

// State-change events of a source after the pre-command events.id: once per change, so no throttle is needed.
async function alertEvents(db: Db, sinceEventId: number, source: string, types: string[], header: string, deps?: Deps): Promise<void> {
  const ev = (db.prepare("SELECT client_id, type, title FROM events WHERE id > ? AND source = ? ORDER BY id").all(sinceEventId, source) as { client_id: string; type: string; title: string }[])
    .filter((e) => types.includes(e.type));
  if (ev.length) await notify(`report-engine, ${header}\n${ev.map((e) => `- ${e.client_id}: ${e.title}`).join("\n")}`, deps);
}

// Uptime downtime and recovery.
export const alertDowntime = (db: Db, sinceEventId: number, deps?: Deps) => alertEvents(db, sinceEventId, "uptime", ["downtime_start", "downtime_end"], "uptime", deps);
// AI crawler access lost or restored (aibots, in the daily collect).
export const alertAiAccess = (db: Db, sinceEventId: number, deps?: Deps) => alertEvents(db, sinceEventId, "aibots", ["access_blocked", "access_restored"], "AI-botok elérése", deps);

export const maxEventId = (db: Db): number => db.prepare("SELECT coalesce(max(id), 0) FROM events").pluck().get() as number;

// After the report (and on any message to the bot): reports awaiting approval or sending, with the preview link and
// "Jóváhagyás és küldés" / "Szöveg szerkesztése" / "Kihagyás" buttons per client (src/notify/bot.ts).
export function draftsMessage(db: Db, clients: Client[], month: string, baseUrl: string | undefined): { text: string; buttons: Keyboard } | undefined {
  const drafts = clients.filter((c) => ["draft", "approved"].includes(db.prepare("SELECT status FROM reports WHERE client_id = ? AND month = ?").pluck().get(c.id, month) as string));
  if (!drafts.length) return undefined;
  const line = (c: Client) => `- ${c.name}: ${(baseUrl && previewUrl(db, baseUrl, c.id, month)) || "nincs előnézeti link"}`;
  return { text: `report-engine: ${month} riportok kiküldésre várnak\n${drafts.map(line).join("\n")}`, buttons: drafts.flatMap((c) => reportButtons(c, month)) };
}

// The buttons of one report (src/notify/bot.ts). callback_data is 1-64 bytes (Bot API), the prefixes are equally long;
// a longer client id gets no button, rather than the whole message failing.
export const reportButtons = (c: Client, month: string): Keyboard =>
  [["ask", "Jóváhagyás és küldés"], ["edt", "Szöveg szerkesztése"], ["skp", "Kihagyás"]]
    .map(([p, label]) => [{ text: `${label}: ${c.name}`, callback_data: `${p}:${c.id}:${month}` }])
    .filter(([b]) => Buffer.byteLength(b.callback_data) <= 64);

export const crashMessage = (command: string, e: unknown): string => `report-engine, ${command}: a parancs leállt: ${first(e instanceof Error ? e.message : String(e))}`;
