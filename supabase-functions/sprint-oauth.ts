import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const admin = () => createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
async function userFrom(req: Request) {
  const tok = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!tok) return null;
  const { data, error } = await admin().auth.getUser(tok);
  return error ? null : data.user;
}
const allowed = (email?: string | null) => (Deno.env.get("ALLOWED_EMAILS") || "jescobarniederm@gmail.com").toLowerCase().split(",").map((s) => s.trim()).includes((email || "").toLowerCase());

// POST (con sesión) { proveedor: "strava" | "whoop" } -> { url } para autorizar
// GET  ?code=...&state=...  -> callback del proveedor: guarda los tokens y vuelve a la app
const REDIRECT = `${SB_URL}/functions/v1/sprint-oauth`;
const enc = new TextEncoder();

async function secret() {
  const { data } = await admin().from("sprint_config").select("value").eq("key", "state_secret").single();
  return data!.value as string;
}
async function sign(payload: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode(await secret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(payload)));
  return Array.from(s, (b) => b.toString(16).padStart(2, "0")).join("");
}
const page = (msg: string, ok: boolean) => {
  const app = Deno.env.get("APP_URL");
  if (app) return Response.redirect(app + (app.includes("?") ? "&" : "?") + (ok ? "conectado=1" : "error_con=" + encodeURIComponent(msg)), 302);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:18px system-ui;padding:32px;background:#0a2a4a;color:#fff">${msg}<br><br>Puedes cerrar esta pestaña y volver a la app.</body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);

  if (req.method === "POST") {
    const user = await userFrom(req);
    if (!user) return json({ error: "Inicia sesión" }, 401);
    if (!allowed(user.email)) return json({ error: "Esta app es privada" }, 403);
    const { proveedor } = await req.json();
    const payload = `${user.id}.${proveedor}.${Date.now()}`;
    const state = btoa(payload).replace(/=+$/, "") + "." + (await sign(payload));
    if (proveedor === "strava") {
      const id = Deno.env.get("STRAVA_CLIENT_ID");
      if (!id) return json({ error: "Falta STRAVA_CLIENT_ID en los secretos" }, 500);
      return json({ url: `https://www.strava.com/oauth/authorize?client_id=${id}&response_type=code&redirect_uri=${encodeURIComponent(REDIRECT)}&approval_prompt=auto&scope=activity:read_all&state=${encodeURIComponent(state)}` });
    }
    if (proveedor === "whoop") {
      const id = Deno.env.get("WHOOP_CLIENT_ID");
      if (!id) return json({ error: "Falta WHOOP_CLIENT_ID en los secretos" }, 500);
      const scope = "offline read:recovery read:cycles read:sleep read:workout";
      return json({ url: `https://api.prod.whoop.com/oauth/oauth2/auth?response_type=code&client_id=${id}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(state)}` });
    }
    return json({ error: "Proveedor desconocido" }, 400);
  }

  // Callback
  const code = url.searchParams.get("code"), state = url.searchParams.get("state") || "";
  if (url.searchParams.get("error")) return page("No se autorizó la conexión.", false);
  const [b64, sig] = state.split(".");
  let payload = "";
  try { payload = atob(b64 + "===".slice((b64.length + 3) % 4)); } catch { /* inválido */ }
  if (!code || !payload || sig !== (await sign(payload))) return page("Enlace inválido. Vuelve a intentar desde la app.", false);
  const [userId, proveedor, ts] = payload.split(".");
  if (Date.now() - Number(ts) > 15 * 60e3) return page("El enlace venció. Vuelve a intentar desde la app.", false);

  let tok: any;
  if (proveedor === "strava") {
    const r = await fetch("https://www.strava.com/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: Deno.env.get("STRAVA_CLIENT_ID"), client_secret: Deno.env.get("STRAVA_CLIENT_SECRET"), code, grant_type: "authorization_code" }),
    });
    const txt = await r.text();
    try { tok = JSON.parse(txt); } catch { tok = {}; }
    if (!r.ok) { console.log("Strava token error", r.status, txt.slice(0, 500)); return page("Strava rechazó la conexión (" + r.status + ")", false); }
    tok.expires_at = new Date(tok.expires_at * 1000).toISOString();
  } else if (proveedor === "whoop") {
    const r = await fetch("https://api.prod.whoop.com/oauth/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT,
        client_id: Deno.env.get("WHOOP_CLIENT_ID")!, client_secret: Deno.env.get("WHOOP_CLIENT_SECRET")! }),
    });
    const txt = await r.text();
    try { tok = JSON.parse(txt); } catch { tok = {}; }
    if (!r.ok) { console.log("WHOOP token error", r.status, txt.slice(0, 500)); return page("WHOOP rechazó la conexión (" + r.status + ": " + (tok.error_description || tok.error || txt.slice(0, 120)) + ")", false); }
    tok.expires_at = new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString();
  } else return page("Proveedor desconocido.", false);

  const { error } = await admin().from("sprint_tokens").upsert({
    user_id: userId, proveedor, access_token: tok.access_token, refresh_token: tok.refresh_token || null,
    expires_at: tok.expires_at, updated_at: new Date().toISOString(),
  });
  if (error) return page("No pude guardar la conexión.", false);
  return page(`¡${proveedor === "strava" ? "Strava" : "WHOOP"} conectado!`, true);
});
