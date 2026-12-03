import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

// supabase-js never throws when a save fails, it returns { error }. Many saves in the data bank are "best effort"
// (wrapped in try/catch), so a failed write used to vanish without a trace. This logs every failed database
// write, and every missing table, to Supabase > Edge Functions > (function) > Logs. It changes nothing else.
const loggingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (!res.ok) {
    try {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url;
      const method = (
        init?.method ??
        (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const read = method === "GET" || method === "HEAD";
      if (url.includes("/rest/v1/") && (!read || res.status === 404 || res.status >= 500)) {
        const what = (url.split("/rest/v1/")[1] ?? "").split("?")[0];
        const msg = await res.clone().text().catch(() => "");
        console.error(
          `[db ${read ? "read" : "write"} failed] ${method} ${what} -> ${res.status} ${msg.slice(0, 300)}`,
        );
      }
    } catch {
      /* logging must never break a request */
    }
  }
  return res;
};

export const admin = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    {
      auth: { persistSession: false },
      global: { fetch: loggingFetch },
    },
  );

export const handle =
  (fn: (req: Request) => Promise<Response>) => async (req: Request) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
    try {
      return await fn(req);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      return json({ error: (e as Error).message }, status);
    }
  };

export async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data, error } = await admin().auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, "Please sign in again");
  // Only approved emails may use the app (list lives in the allowed_users table).
  const email = (data.user.email ?? "").toLowerCase();
  const { data: row } = await admin()
    .from("allowed_users")
    .select("email")
    .eq("email", email)
    .maybeSingle();
  if (!row) throw new HttpError(403, "This account is not approved for access");
  return data.user;
}

export async function ownedWebsite(userId: string, websiteId: string) {
  const { data } = await admin()
    .from("websites")
    .select("*")
    .eq("id", websiteId)
    .eq("user_id", userId)
    .maybeSingle();
  if (!data) throw new HttpError(404, "Website not found");
  return data as {
    id: string;
    user_id: string;
    url: string;
    name: string | null;
  };
}

export const iso = (d: Date) => d.toISOString().slice(0, 10);
export const daysAgo = (n: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return iso(d);
};


// ---------- Serper: several API keys, used one after the other ----------
// Secrets: SERPER_API_KEY (first), SERPER_API_KEY_2, SERPER_API_KEY_3. The first key is used until it runs out of credits
// (or is rejected), then the second, then the third. A key that failed is skipped for a while, so no calls are wasted on it.
export function serperKeys(): string[] {
  const names = ["SERPER_API_KEY", "SERPER_API_KEY_2", "SERPER_API_KEY_3"];
  const keys = names
    .map((n) => (Deno.env.get(n) ?? "").trim())
    .filter((k) => k.length > 0);
  return [...new Set(keys)];
}

const serperSkipUntil = new Map<string, number>(); // key -> time (ms) until which it is skipped

export async function serperFetch(
  path: string,
  body: Record<string, unknown>,
  timeoutMs = 15000,
): Promise<Response> {
  const keys = serperKeys();
  if (!keys.length) throw new Error("SERPER_API_KEY is not set");
  const now = Date.now();
  let order = keys.filter((k) => (serperSkipUntil.get(k) ?? 0) <= now);
  if (!order.length) {
    // every key was marked as finished: try them all again (credits may have been topped up)
    serperSkipUntil.clear();
    order = keys;
  }
  let last: Response | null = null;
  for (const key of order) {
    const r = await fetch(`https://google.serper.dev/${path}`, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.ok) return r;
    let res = r;
    let finished = r.status === 401 || r.status === 402 || r.status === 403;
    if (r.status === 400) {
      const txt = await r.text().catch(() => "");
      if (/credit/i.test(txt)) {
        finished = true;
        res = new Response(txt, { status: 402 }); // "not enough credits" is sent as 400 by Serper
      } else {
        res = new Response(txt, { status: 400 });
      }
    }
    if (finished) {
      serperSkipUntil.set(key, Date.now() + 60 * 60 * 1000); // skip for 1 hour
    } else if (r.status === 429) {
      serperSkipUntil.set(key, Date.now() + 10 * 1000); // rate limit: skip only briefly
    } else {
      return res; // other errors (500, bad request): the next key would fail the same way
    }
    last = res;
  }
  return last as Response;
}