import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { addDays, admin, allowed, claude, cors, json, leerDias, leerMemoria, patchDia, system, userFrom, ymdCL } from "./_shared.ts";

// POST { modo: "manana" | "noche" | "manual" }
// Con header x-cron-secret (tarea diaria) sincroniza a todos; con sesión, solo a esa persona.
type Tok = { user_id: string; proveedor: string; access_token: string; refresh_token: string | null; expires_at: string | null };

async function token(sb: SupabaseClient, t: Tok): Promise<string> {
  if (t.expires_at && new Date(t.expires_at).getTime() - Date.now() > 10 * 60e3) return t.access_token;
  let r: Response, tok: any;
  if (t.proveedor === "strava") {
    r = await fetch("https://www.strava.com/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: Deno.env.get("STRAVA_CLIENT_ID"), client_secret: Deno.env.get("STRAVA_CLIENT_SECRET"), grant_type: "refresh_token", refresh_token: t.refresh_token }),
    });
    tok = await r.json();
    if (!r.ok) throw new Error("Strava: hay que reconectar");
    tok.expires_at = new Date(tok.expires_at * 1000).toISOString();
  } else {
    r = await fetch("https://api.prod.whoop.com/oauth/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token || "", scope: "offline",
        client_id: Deno.env.get("WHOOP_CLIENT_ID")!, client_secret: Deno.env.get("WHOOP_CLIENT_SECRET")! }),
    });
    tok = await r.json();
    if (!r.ok) throw new Error("WHOOP: hay que reconectar");
    tok.expires_at = new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString();
  }
  await sb.from("sprint_tokens").update({ access_token: tok.access_token, refresh_token: tok.refresh_token || t.refresh_token,
    expires_at: tok.expires_at, updated_at: new Date().toISOString() }).eq("user_id", t.user_id).eq("proveedor", t.proveedor);
  return tok.access_token;
}

const TIPOS: Record<string, string> = { Run: "Trote", Ride: "Bici", VirtualRide: "Spinning", Swim: "Nado", WeightTraining: "Pesas", Workout: "Entreno", Walk: "Caminata", EBikeRide: "Bici eléctrica" };

async function resumenDia(sb: SupabaseClient, userId: string, f: string) {
  const { data } = await sb.from("sprint_actividades").select("tipo,km,min,pulso_prom,pulso_max").eq("user_id", userId).eq("fecha", f).order("inicio");
  const txt = (data || []).map((a) => `${a.tipo} ${Number(a.km) ? a.km + " km en " : ""}${a.min} min${a.pulso_prom ? `, pulso ${Math.round(a.pulso_prom)}${a.pulso_max ? ` (máx. ${Math.round(a.pulso_max)})` : ""}` : ""}`).join(" · ");
  await patchDia(sb, userId, f, { garmin: txt });
}

async function syncStrava(sb: SupabaseClient, t: Tok) {
  const at = await token(sb, t);
  const after = Math.floor(Date.now() / 1000) - 4 * 86400;
  const r = await fetch(`https://www.strava.com/api/v3/athlete/activities?after=${after}&per_page=60`, { headers: { Authorization: `Bearer ${at}` } });
  if (!r.ok) throw new Error("Strava " + r.status);
  const acts = await r.json();
  const fechas = new Set<string>();
  for (const a of acts) {
    const fecha = String(a.start_date_local).slice(0, 10);
    fechas.add(fecha);
    await sb.from("sprint_actividades").upsert({
      id: "strava-" + a.id, user_id: t.user_id, fuente: "strava", fecha, inicio: a.start_date,
      tipo: TIPOS[a.sport_type] || TIPOS[a.type] || a.sport_type, nombre: a.name,
      km: Math.round((a.distance || 0) / 10) / 100, min: Math.round((a.moving_time || 0) / 60),
      pulso_prom: a.average_heartrate ?? null, pulso_max: a.max_heartrate ?? null, desnivel: a.total_elevation_gain ?? null,
      raw: { id: a.id, sport_type: a.sport_type, elapsed_time: a.elapsed_time, average_speed: a.average_speed },
    });
  }
  for (const f of fechas) await resumenDia(sb, t.user_id, f);
  return acts.length;
}

async function whoopGet(at: string, path: string, start: string) {
  const r = await fetch(`https://api.prod.whoop.com/developer${path}?start=${encodeURIComponent(start)}&limit=25`, { headers: { Authorization: `Bearer ${at}` } });
  if (!r.ok) throw new Error("WHOOP " + path + " " + r.status);
  return ((await r.json()).records || []) as any[];
}

async function syncWhoop(sb: SupabaseClient, t: Tok) {
  const at = await token(sb, t);
  const start = new Date(Date.now() - 4 * 86400e3).toISOString();
  const [rec, sleep, cyc] = await Promise.all([
    whoopGet(at, "/v2/recovery", start), whoopGet(at, "/v2/activity/sleep", start), whoopGet(at, "/v2/cycle", start),
  ]);
  const por: Record<string, Record<string, number>> = {};
  const set = (f: string, k: string, v: unknown) => { if (v != null && !Number.isNaN(Number(v))) (por[f] ||= {})[k] = Math.round(Number(v) * 10) / 10; };
  for (const s of sleep) {
    if (s.nap || s.score_state !== "SCORED" || !s.end) continue;
    const f = ymdCL(new Date(s.end)), st = s.score?.stage_summary || {};
    set(f, "suenopct", s.score?.sleep_performance_percentage);
    if (st.total_in_bed_time_milli) set(f, "horas_w", (st.total_in_bed_time_milli - (st.total_awake_time_milli || 0)) / 3.6e6);
  }
  for (const r of rec) {
    if (r.score_state !== "SCORED") continue;
    const sl = sleep.find((s) => s.id === r.sleep_id);
    const f = ymdCL(new Date(sl?.end || r.created_at));
    set(f, "recup", r.score?.recovery_score); set(f, "hrv", r.score?.hrv_rmssd_milli); set(f, "fcr", r.score?.resting_heart_rate);
  }
  for (const c of cyc) { if (c.score?.strain != null) set(ymdCL(new Date(c.end || Date.now())), "strain", c.score.strain); }
  // Pulso de cada entrenamiento del WHOOP -> actividad de Strava que empieza a la misma hora (±20 min)
  try {
    const wos = await whoopGet(at, "/v2/activity/workout", start);
    const { data: acts } = await sb.from("sprint_actividades").select("id,fecha,inicio").eq("user_id", t.user_id).gte("inicio", start);
    const tocadas = new Set<string>();
    for (const w of wos) {
      const sc = w.score || {};
      if (w.score_state !== "SCORED" || sc.average_heart_rate == null) continue;
      const ws = new Date(w.start).getTime();
      let mejor: any = null, dif = 20 * 60e3;
      for (const a of acts || []) { const d = Math.abs(new Date(a.inicio).getTime() - ws); if (d <= dif) { dif = d; mejor = a; } }
      if (!mejor) continue;
      await sb.from("sprint_actividades").update({ pulso_prom: sc.average_heart_rate, pulso_max: sc.max_heart_rate ?? null }).eq("id", mejor.id);
      tocadas.add(mejor.fecha);
    }
    for (const f of tocadas) await resumenDia(sb, t.user_id, f);
  } catch (_) { /* sin permiso de workouts: seguimos con lo demás */ }
  for (const [f, v] of Object.entries(por)) {
    const { horas_w, ...rest } = v;
    const { data } = await sb.from("sprint_dias").select("horas").eq("user_id", t.user_id).eq("fecha", f).maybeSingle();
    await patchDia(sb, t.user_id, f, { ...rest, ...(horas_w != null && data?.horas == null ? { horas: horas_w } : {}) });
  }
  return Object.keys(por).length;
}

async function notaCoach(sb: SupabaseClient, userId: string, modo: string) {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return;
  const hoy = ymdCL();
  const [ctx, mem] = await Promise.all([leerDias(sb, userId, addDays(hoy, -6), addDays(hoy, 2)), leerMemoria(sb, userId)]);
  const pedido = modo === "manana"
    ? `Escribe la nota de la mañana para hoy (${hoy}): mira su recuperación y sueño del WHOOP y el plan de hoy. Si durmió mal o la recuperación está baja, AJUSTA el plan de hoy con la herramienta ajustar_dia. Luego responde solo con la nota para ella, en 2-3 frases: cómo encarar el día y, si cambiaste algo, qué y por qué.`
    : `Escribe el resumen de la noche de hoy (${hoy}): compara lo que hizo (actividades de Strava y sesiones marcadas, con pulso vs. zonas) con el plan, comenta comida y sueño si hay datos, y termina con una frase sobre mañana. Máximo 4 frases. Solo la nota.`;
  const txt = await claude(sb, userId, system(hoy, ctx, mem), [{ role: "user", content: pedido }], modo === "manana");
  if (txt) await patchDia(sb, userId, hoy, { coach: txt });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = admin();
    const body = await req.json().catch(() => ({}));
    const modo = ["manana", "noche"].includes(body.modo) ? body.modo : "manual";
    let users: string[];
    const cron = req.headers.get("x-cron-secret");
    if (cron) {
      const { data } = await sb.from("sprint_config").select("value").eq("key", "cron_secret").single();
      if (!data || cron !== data.value) return json({ error: "no autorizado" }, 401);
      const { data: t } = await sb.from("sprint_tokens").select("user_id");
      const { data: d } = await sb.from("sprint_dias").select("user_id").limit(50);
      users = [...new Set([...(t || []), ...(d || [])].map((x) => x.user_id))];
    } else {
      const user = await userFrom(req);
      if (!user) return json({ error: "Inicia sesión" }, 401);
      if (!allowed(user.email)) return json({ error: "Esta app es privada" }, 403);
      users = [user.id];
    }
    const out: Record<string, unknown> = {};
    for (const uid of users) {
      const res: Record<string, unknown> = {};
      const { data: toks } = await sb.from("sprint_tokens").select("*").eq("user_id", uid).order("proveedor");
      for (const t of (toks || []) as Tok[]) {
        try { res[t.proveedor] = t.proveedor === "strava" ? await syncStrava(sb, t) : await syncWhoop(sb, t); }
        catch (e) { res[t.proveedor] = "error: " + (e as Error).message; }
      }
      if (modo !== "manual") {
        try { await notaCoach(sb, uid, modo); res.coach = "ok"; } catch (e) { res.coach = "error: " + (e as Error).message; }
      }
      out[uid] = res;
    }
    return json({ ok: true, modo, resultado: out });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
