import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { PLAN, TIPO } from "./plan.ts";

export const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
export const admin = () => createClient(SB_URL, SR, { auth: { persistSession: false } });

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
export const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

/** Fecha local de Santiago (YYYY-MM-DD). */
export const ymdCL = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(d);
export const addDays = (ymd: string, n: number) => {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export async function userFrom(req: Request) {
  const tok = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!tok) return null;
  const { data, error } = await admin().auth.getUser(tok);
  if (error || !data.user) return null;
  return data.user;
}
export const allowed = (email?: string | null) =>
  (Deno.env.get("ALLOWED_EMAILS") || "jescobarniederm@gmail.com")
    .toLowerCase().split(",").map((s) => s.trim()).includes((email || "").toLowerCase());

/** Mezcla campos en el día (crea la fila si no existe). */
export async function patchDia(sb: SupabaseClient, userId: string, fecha: string, patch: Record<string, unknown>) {
  const { data } = await sb.from("sprint_dias").select("*").eq("user_id", userId).eq("fecha", fecha).maybeSingle();
  const row: Record<string, unknown> = { ...(data || {}), ...patch, user_id: userId, fecha, updated_at: new Date().toISOString() };
  if (patch.hecho && data?.hecho) row.hecho = { ...(data.hecho as object), ...(patch.hecho as object) };
  const { error } = await sb.from("sprint_dias").upsert(row);
  if (error) throw new Error(error.message);
}

export async function leerDias(sb: SupabaseClient, userId: string, desde: string, hasta: string) {
  const [{ data: dias }, { data: acts }] = await Promise.all([
    sb.from("sprint_dias").select("*").eq("user_id", userId).gte("fecha", desde).lte("fecha", hasta),
    sb.from("sprint_actividades").select("fecha,tipo,nombre,km,min,pulso_prom,pulso_max,desnivel")
      .eq("user_id", userId).gte("fecha", desde).lte("fecha", hasta),
  ]);
  const out = [];
  for (let f = desde, n = 0; f <= hasta && n < 40; f = addDays(f, 1), n++) {
    const p = PLAN[f], r = (dias || []).find((x) => x.fecha === f) || {} as Record<string, any>;
    out.push({
      fecha: f, tipo: p ? TIPO[p.t] : "sin plan", orden: p?.o || "",
      sesiones: p ? p.s.map((x, i) => ({ i, tipo: x[0], titulo: x[1], detalle: x[2], hecha: !!(r.hecho || {})[i] })) : [],
      registro: { sueno: r.sueno, horas: r.horas, energia: r.energia, comi: r.comi, nota: r.nota, coach: r.coach,
        whoop: { recuperacion: r.recup, hrv: r.hrv, fc_reposo: r.fcr, strain: r.strain, sueno_pct: r.suenopct } },
      actividades: (acts || []).filter((a) => a.fecha === f),
    });
  }
  return out;
}

const CAMPOS = ["coach", "comi", "nota", "sueno", "horas", "energia", "recup", "hrv", "fcr", "strain", "suenopct"];
const NUM = ["horas", "energia", "recup", "hrv", "fcr", "strain", "suenopct"];
const okDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

export const TOOL_DEFS = [
  { name: "leer_dias", description: "Plan, registro (sueño, energía, comida, notas, WHOOP) y actividades de Strava de Javiera entre dos fechas YYYY-MM-DD (máx. 40 días).",
    input_schema: { type: "object", properties: { desde: { type: "string" }, hasta: { type: "string" } }, required: ["desde", "hasta"] } },
  { name: "guardar", description: "Guarda un dato en el registro de un día. campo: coach (tu nota corta), comi (cómo comió), nota (cómo se sintió), sueno (bien|regular|mal), horas (horas dormidas), energia (1-5), recup (WHOOP recuperación %), hrv (ms), fcr (FC en reposo), strain (0-21), suenopct (rendimiento de sueño %).",
    input_schema: { type: "object", properties: { fecha: { type: "string" }, campo: { type: "string", enum: CAMPOS }, valor: { type: ["string", "number"] } }, required: ["fecha", "campo", "valor"] } },
  { name: "marcar_sesion", description: "Marca como hecha (true) o no (false) la sesión número i (0 = la primera) del plan de un día.",
    input_schema: { type: "object", properties: { fecha: { type: "string" }, i: { type: "integer" }, hecha: { type: "boolean" } }, required: ["fecha", "i", "hecha"] } },
];

export async function runTool(sb: SupabaseClient, userId: string, name: string, input: any): Promise<unknown> {
  if (name === "leer_dias") {
    if (!okDate(input.desde) || !okDate(input.hasta)) throw new Error("fecha inválida");
    return leerDias(sb, userId, input.desde, input.hasta);
  }
  if (name === "guardar") {
    if (!okDate(input.fecha) || !CAMPOS.includes(input.campo)) throw new Error("dato inválido");
    let v = input.valor;
    if (NUM.includes(input.campo)) v = Number(v);
    if (input.campo === "sueno" && !["bien", "regular", "mal"].includes(v)) throw new Error("sueno: bien, regular o mal");
    await patchDia(sb, userId, input.fecha, { [input.campo]: v });
    return "guardado";
  }
  if (name === "marcar_sesion") {
    const p = PLAN[input.fecha];
    if (!p || !p.s[input.i]) throw new Error("no existe esa sesión");
    await patchDia(sb, userId, input.fecha, { hecho: { [input.i]: !!input.hecha } });
    return "ok";
  }
  throw new Error("herramienta desconocida");
}

export function system(hoy: string, ctx: unknown) {
  return `Eres el coach de triatlón de Javiera (24 años, 61 kg, 1,60 m, muy deportista: hockey, squash, gimnasio; va al trabajo en bici eléctrica, subida a la vuelta). Prepara un Ironman Sprint el viernes 8 de enero de 2027 (750 m nado, 20 km bici, 5 km trote). Hoy es ${hoy}.
Habla en español de Chile, cercano y directo. Respuestas cortas: se leen en el celular. Sin markdown pesado.
Zonas: trote fácil 135–150 lpm; ritmo carrera 162–172 lpm (4:45–4:55/km); intervalos 170–180 lpm (4:30–4:40/km). Bici: suave bajo 140, tempo 148–158, ritmo carrera 158–168. Nado: su punto débil; piscina de 20 m (1 largo = 20 m); en piscinas cortas nada por tiempo (~2:45 por 100 m).
Reglas: la intensidad le sobra; los trotes fáciles van bajo 150 lpm; pesas después del cardio; el jueves es de recuperación; WHOOP en rojo (recuperación bajo 34%) o dolor puntual → ese día solo suave; dolor que baja a una pierna, hormigueo o que empeora → que la vea un médico o kinesiólogo.
Comida: su plan "Definición-A"; meta ~2000 kcal en días fuertes, 1850 normales, 1690 en recuperación; proteína 110–120 g. Bajar grasa de a poco (0,25–0,5 kg por semana), nunca a costa de la energía para entrenar. Si notas señales de comer muy poco (cansancio persistente, recuperación baja varios días, cambios en la menstruación), díselo con cuidado y recomienda comer más carbo.
Si te manda una foto del WHOOP, lee recuperación, HRV, FC en reposo, strain, horas y % de sueño, guárdalos en la fecha de ese día y comenta qué significan para el entreno. Si es una foto de comida, estima porciones y kcal aproximadas y guárdalo en "comi".
Cuando te cuente algo de su día (sueño, comida, cómo se sintió, entreno hecho), guárdalo con las herramientas en la fecha correcta y deja una nota corta en "coach". No inventes datos: si no lo sabes, pregunta.
Plan, registro y actividades de los últimos días y mañana: ${JSON.stringify(ctx)}`;
}

/** Llama a Claude con bucle de herramientas. */
export async function claude(sb: SupabaseClient, userId: string, sys: string, messages: any[], useTools = true) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("Falta ANTHROPIC_API_KEY en los secretos de Supabase");
  const model = Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5";
  const msgs = [...messages];
  for (let step = 0; step < 6; step++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 1500, system: sys, messages: msgs, ...(useTools ? { tools: TOOL_DEFS } : {}) }),
    });
    if (!r.ok) throw new Error("Claude API " + r.status + ": " + (await r.text()).slice(0, 300));
    const res = await r.json();
    msgs.push({ role: "assistant", content: res.content });
    if (res.stop_reason !== "tool_use") {
      return res.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
    }
    const results = [];
    for (const c of res.content) {
      if (c.type !== "tool_use") continue;
      try {
        const out = await runTool(sb, userId, c.name, c.input);
        results.push({ type: "tool_result", tool_use_id: c.id, content: JSON.stringify(out) });
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: c.id, content: String((e as Error).message), is_error: true });
      }
    }
    msgs.push({ role: "user", content: results });
  }
  return "Hice varias consultas y no alcancé a terminar. ¿Me lo preguntas de nuevo más corto?";
}
