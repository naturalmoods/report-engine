import { sourceEnv } from "../core/env.ts";
import { log, scrub } from "../core/log.ts";

// Bot API sendMessage: text is 1-4096 characters (https://core.telegram.org/bots/api#sendmessage; not verified with Context7).
// It goes without parse_mode, so plain text: client and error texts need no escaping.
// Safe truncation: we stay under 4000 code points, so UTF-16 counting cannot exceed the limit either.
const MAX = 4000;

export const clip = (text: string, max = MAX): string => {
  const cp = [...text];
  return cp.length <= max ? text : `${cp.slice(0, max - 1).join("")}…`;
};

export type TgDeps = { env?: NodeJS.ProcessEnv; fetch?: typeof fetch };
export type Keyboard = { text: string; callback_data: string }[][];

// One Bot API call; throws on a missing TELEGRAM_* variable or a non-2xx answer. The token is in the URL, it must not reach a log.
export async function tgCall(method: string, body: object, deps: TgDeps = {}, timeoutMs = 15_000): Promise<Response> {
  const env = sourceEnv("telegram", deps.env);
  const res = await (deps.fetch ?? fetch)(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    // Telegram's own reason (e.g. "query is too old"); it never contains the token.
    let why = "";
    try {
      why = ((await res.json()) as { description?: string }).description ?? "";
    } catch {}
    throw new Error(`${method}: HTTP ${res.status}${why && ` (${why})`}`);
  }
  return res;
}

// Never throws: on missing TELEGRAM_* variables or on error it warns in the log, the command keeps running.
// Every text goes through the scrubber. markup: inline buttons under the message, or a forced reply (src/notify/bot.ts handles both). True if it was sent.
export async function notify(text: string, deps: TgDeps = {}, markup?: Keyboard | { force_reply: true }): Promise<boolean> {
  try {
    const env = sourceEnv("telegram", deps.env);
    await tgCall("sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: scrub(clip(text)),
      disable_web_page_preview: true,
      ...(markup && { reply_markup: Array.isArray(markup) ? { inline_keyboard: markup } : markup }),
    }, deps);
    return true;
  } catch (e) {
    log("warn", "telegram-üzenet nem ment el", { reason: (e as Error).message });
    return false;
  }
}
