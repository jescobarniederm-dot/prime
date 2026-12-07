import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { addDays, admin, allowed, claude, cors, json, leerDias, leerMemoria, SB_URL, system, userFrom, ymdCL } from "./_shared.ts";
import { sendPush } from "./webpush.ts";

// POST con x-cron-secret (cada 30 min): manda los avisos que tocan según el horario de cada usuaria.
// POST con sesión { prueba: true }: manda un aviso de prueba.

const TZ = "America/Santiago";
function ahoraCL() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { min: Number(p.hour) * 60 + Number(p.minute), fds: p.weekday === "Sat" || p.weekday === "Sun" };
}
const aMin = (h: string) => { const [a, b] = h.split(":").map(Number); return a * 60 + b; };

async function vapid(sb: SupabaseClient) {
  const { data } = await sb.from("sprint_config").select("key,value").in("key", ["vapid_private_jwk", "vapid_public"]);
  const m = Object.fromEntries((data || []).map((r) => [r.key, r.value]));
  return { jwk: JSON.parse(m.vapid_private_jwk), pub: m.vapid_public as string, subject: "mailto:jescobarniederm@gmail.com" };
}

async function enviar(sb: SupabaseClient, userId: string, title: string, body: string, tag: string, url = "./") {
  const v = await vapid(sb);
  const { data: subs } = await sb.from("sprint_push").select("*").eq("user_id", userId);
  const res = [];
  for (const s of subs || []) {
    try {
      const r = await sendPush(s, { title, body: body.slice(0, 600), tag, url }, v);
      if (r.status === 404 || r.status === 410) await sb.from("sprint_push").delete().eq("endpoint", s.endpoint);
      res.push(r.status + (r.text ? " " + r.text : ""));
    } catch (e) { res.push("error " + (e as Error).message); }
  }
  return res;
}

async function llamarSync(modo: string, secreto: string) {
  const r = await fetch(`${SB_URL}/functions/v1/sprint-sync`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-cron-secret": secreto }, body: JSON.stringify({ modo }),
  });
  return r.ok;
}

const FALLBACK: Record<string, string> = {
  c1: "50 g avena + 2 cdas chía + fruta + 1 vaso leche vegetal (+3 galletas de arroz si entrenas fuerte).",
  c2: "150 g arroz integral (o 300 g papa) + 200 g carne/pollo/tilapia + 50 g palta.",
  snack: "Yogurt Lonco + 3 galletas de arroz, o una barra Wild. Si entrenas después: batido ISO.",
  c3: "150 g arroz o 300 g papa + 200 g proteína + 100 g verduras verdes.",
};

async function textoComida(sb: SupabaseClient, userId: string, slot: string, nombre: string, hora: string) {
  try {
    const hoy = ymdCL();
    const [ctx, mem] = await Promise.all([leerDias(sb, userId, addDays(hoy, -1), addDays(hoy, 1)), leerMemoria(sb, userId)]);
    const pedido = `Escribe el texto de una notificación del celular para su ${nombre.toLowerCase()} de hoy (${hora}). Máximo 180 caracteres, sin saludo, sin markdown, sin comillas. Di exactamente qué comer con gramos según su plan Definición-A y el tipo de día de hoy. Si hoy le queda un entrenamiento después de esta comida, ajústalo (pre-entreno) y si ya entrenó, post-entreno. Si ya registró lo que comió hoy, compénsalo. Responde solo con el texto.`;
    const t = await claude(sb, userId, system(hoy, ctx, mem), [{ role: "user", content: pedido }], false);
    return t.replace(/^["“]|["”]$/g, "").trim() || FALLBACK[slot];
  } catch (_) { return FALLBACK[slot] || "Hora de comer según tu plan."; }
}

async function yaEnviado(sb: SupabaseClient, userId: string, fecha: string, slot: string, texto: string) {
  const { error } = await sb.from("sprint_notif_log").insert({ user_id: userId, fecha, slot, texto });
  return !!error; // si ya existía, no se vuelve a mandar
}

async function tick(sb: SupabaseClient) {
  const { min, fds } = ahoraCL();
  const hoy = ymdCL();
  const { data: cfg } = await sb.from("sprint_config").select("value").eq("key", "cron_secret").single();
  const secreto = cfg!.value as string;
  const { data: users } = await sb.from("sprint_ajustes").select("*").eq("notif", true);
  const out: Record<string, unknown> = {};
  for (const u of users || []) {
    const h = u.horario || {};
    const { data: log } = await sb.from("sprint_notif_log").select("slot").eq("user_id", u.user_id).eq("fecha", hoy);
    const hecho = new Set((log || []).map((x) => x.slot));
    const res: string[] = [];

    // Mañana: espera a que el WHOOP tenga el sueño de hoy (hasta la hora límite)
    if (h.manana && !hecho.has("manana") && min >= aMin(h.manana) && min < aMin(h.manana_limite || "10:00") + 30) {
      await llamarSync("manual", secreto);
      const { data: d0 } = await sb.from("sprint_dias").select("recup").eq("user_id", u.user_id).eq("fecha", hoy).maybeSingle();
      if (d0?.recup != null || min >= aMin(h.manana_limite || "10:00")) {
        await llamarSync("manana", secreto);
        const { data: d } = await sb.from("sprint_dias").select("recup,horas,suenopct,coach").eq("user_id", u.user_id).eq("fecha", hoy).maybeSingle();
        const datos = [d?.horas != null ? `${String(Math.round(d.horas * 10) / 10).replace(".", ",")} h de sueño` : "", d?.recup != null ? `recuperación ${Math.round(d.recup)}%` : ""].filter(Boolean).join(" · ");
        const icon = d?.recup == null ? "☀️" : d.recup >= 67 ? "🟢" : d.recup >= 34 ? "🟡" : "🔴";
        const body = (datos ? datos + "\n" : "") + (d?.coach || "Abre la app para ver tu plan de hoy.");
        if (!(await yaEnviado(sb, u.user_id, hoy, "manana", body))) res.push("manana " + (await enviar(sb, u.user_id, `${icon} Buenos días`, body, "manana")));
      }
    }

    // Después de entrenar: si llegó una actividad nueva de hoy, pedir la evaluación
    if (min >= 7 * 60 && min <= 22 * 60 + 30) {
      if (!(h.manana && min >= aMin(h.manana) && min < aMin(h.manana_limite || "10:00") + 30)) await llamarSync("manual", secreto);
      const { data: acts } = await sb.from("sprint_actividades").select("id,tipo,km,min").eq("user_id", u.user_id).eq("fecha", hoy);
      const { data: dd } = await sb.from("sprint_dias").select("evals").eq("user_id", u.user_id).eq("fecha", hoy).maybeSingle();
      const nEval = Object.keys((dd?.evals as object) || {}).length;
      for (const a of acts || []) {
        const slot = "eval-" + a.id;
        if (hecho.has(slot) || (acts || []).length <= nEval) continue;
        const det = `${Number(a.km) ? String(a.km).replace(".", ",") + " km en " : ""}${a.min} min`;
        if (!(await yaEnviado(sb, u.user_id, hoy, slot, det))) res.push(slot + " " + (await enviar(sb, u.user_id, `¿Cómo te fue en ${String(a.tipo).toLowerCase()}?`, `${det}. Toca para calificarlo y que el coach ajuste lo que viene.`, slot, "./?eval=" + hoy)));
      }
    }

    // Comidas
    for (const c of h.comidas || []) {
      const hora = (fds && c.hora_fds) || c.hora;
      const dif = min - aMin(hora);
      if (dif < 0 || dif > 25 || hecho.has(c.slot)) continue;
      const txt = await textoComida(sb, u.user_id, c.slot, c.nombre, hora);
      if (!(await yaEnviado(sb, u.user_id, hoy, c.slot, txt))) res.push(c.slot + " " + (await enviar(sb, u.user_id, `🍽️ ${c.nombre}`, txt, c.slot)));
    }

    // Noche: resumen del día
    if (h.noche && !hecho.has("noche")) {
      const dif = min - aMin(h.noche);
      if (dif >= 0 && dif <= 25) {
        await llamarSync("noche", secreto);
        const { data: d } = await sb.from("sprint_dias").select("coach").eq("user_id", u.user_id).eq("fecha", hoy).maybeSingle();
        const body = d?.coach || "Abre la app para ver cómo te fue hoy.";
        if (!(await yaEnviado(sb, u.user_id, hoy, "noche", body))) res.push("noche " + (await enviar(sb, u.user_id, "🌙 Cómo te fue hoy", body, "noche")));
      }
    }
    out[u.user_id] = res;
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = admin();
    const body = await req.json().catch(() => ({}));
    const cron = req.headers.get("x-cron-secret");
    if (cron) {
      const { data } = await sb.from("sprint_config").select("value").eq("key", "cron_secret").single();
      if (!data || cron !== data.value) return json({ error: "no autorizado" }, 401);
      return json({ ok: true, resultado: await tick(sb) });
    }
    const user = await userFrom(req);
    if (!user) return json({ error: "Inicia sesión" }, 401);
    if (!allowed(user.email)) return json({ error: "Esta app es privada" }, 403);
    if (body.prueba) {
      const r = await enviar(sb, user.id, "Prime 💪", "¡Listo! Así te van a llegar los avisos: en la mañana, a cada comida y en la noche.", "prueba");
      return json({ ok: r.length > 0 && r.every((x) => x.startsWith("2")), resultado: r });
    }
    return json({ error: "nada que hacer" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
