// Admin only: how many Serper credits are left, added up over all Serper keys the app uses
// (SERPER_API_KEY, SERPER_API_KEY_2, SERPER_API_KEY_3). Keys stay on the server, the browser only gets the numbers.
import { admin, handle, HttpError, json, requireUser, serperKeys } from "../_shared/utils.ts";

Deno.serve(
  handle(async (req) => {
    const user = await requireUser(req);
    const { data: row } = await admin()
      .from("allowed_users")
      .select("role")
      .eq("email", (user.email ?? "").toLowerCase())
      .maybeSingle();
    if (row?.role !== "admin") throw new HttpError(403, "Admins only");

    const keys = serperKeys();
    if (!keys.length) throw new HttpError(400, "SERPER_API_KEY is not set in the Supabase secrets");

    // Serper names the number "balance"; the other names are only a safety net
    const pick = (j: Record<string, unknown>, ...names: string[]) => {
      for (const n of names) {
        const v = j[n];
        if (typeof v === "number") return v;
        if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
      }
      return null;
    };

    const perKey: { key: number; balance: number | null; ok: boolean }[] = [];
    let rateLimit: number | null = null;
    for (let i = 0; i < keys.length; i++) {
      try {
        const r = await fetch("https://google.serper.dev/account", {
          headers: { "X-API-KEY": keys[i] },
        });
        const text = await r.text();
        let j: Record<string, unknown> = {};
        try {
          j = JSON.parse(text);
        } catch {
          /* not json */
        }
        if (!r.ok) {
          perKey.push({ key: i + 1, balance: null, ok: false });
          continue;
        }
        const b = pick(j, "balance", "credits", "remainingCredits", "remaining");
        perKey.push({ key: i + 1, balance: b, ok: true });
        rateLimit = rateLimit ?? pick(j, "rateLimit", "rate_limit", "qps");
      } catch {
        perKey.push({ key: i + 1, balance: null, ok: false });
      }
    }
    if (!perKey.some((k) => k.ok))
      throw new HttpError(400, "Serper rejected the API keys. Check SERPER_API_KEY, SERPER_API_KEY_2 and SERPER_API_KEY_3.");

    const known = perKey.filter((k) => k.balance !== null);
    const balance = known.length ? known.reduce((s, k) => s + (k.balance as number), 0) : null;
    return json({ balance, rateLimit, perKey, checkedAt: new Date().toISOString() });
  }),
);