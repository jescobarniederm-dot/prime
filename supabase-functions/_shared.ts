import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
const TIPO: Record<string, string> = { F: "Día fuerte", N: "Día normal", R: "Recuperación", D: "Descanso", C: "Carrera" };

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

export type Dia = { t: string; o: string; s: [string, string, string, string][]; aj?: string };
export async function planDe(sb: SupabaseClient, userId: string, desde: string, hasta: string) {
  const { data } = await sb.from("sprint_plan").select("*").eq("user_id", userId).gte("fecha", desde).lte("fecha", hasta);
  const out: Record<string, Dia> = {};
  for (const r of data || []) out[r.fecha] = { t: r.tipo, o: r.orden || "", aj: r.motivo || undefined,
    s: (r.sesiones || []).map((x: any) => [x.tipo, x.titulo, x.detalle || "", x.objetivo || ""]) };
  return out;
}
export async function leerMemoria(sb: SupabaseClient, userId: string) {
  const { data } = await sb.from("sprint_memoria").select("id,tema,texto").eq("user_id", userId).order("created_at").limit(200);
  return data || [];
}

export async function leerDias(sb: SupabaseClient, userId: string, desde: string, hasta: string) {
  const PL = await planDe(sb, userId, desde, hasta);
  const [{ data: dias }, { data: acts }] = await Promise.all([
    sb.from("sprint_dias").select("*").eq("user_id", userId).gte("fecha", desde).lte("fecha", hasta),
    sb.from("sprint_actividades").select("fecha,tipo,nombre,km,min,pulso_prom,pulso_max,desnivel")
      .eq("user_id", userId).gte("fecha", desde).lte("fecha", hasta),
  ]);
  const out = [];
  for (let f = desde, n = 0; f <= hasta && n < 40; f = addDays(f, 1), n++) {
    const p = PL[f], r = (dias || []).find((x) => x.fecha === f) || {} as Record<string, any>;
    out.push({
      fecha: f, tipo: p ? TIPO[p.t] : "sin plan", orden: p?.o || "", ajustado_por_coach: p?.aj || null,
      sesiones: p ? p.s.map((x, i) => ({ i, tipo: x[0], titulo: x[1], detalle: x[2], hecha: !!(r.hecho || {})[i] })) : [],
      registro: { sueno: r.sueno, horas: r.horas, energia: r.energia, comi: r.comi, nota: r.nota, coach: r.coach, evaluaciones_por_sesion: r.evals || {},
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
  { name: "ajustar_dia", description: "Crea o reemplaza el plan de entrenamiento de un día (para ajustar por mal sueño, recuperación baja, molestias o viajes, o para armar planes nuevos día por día). Reemplaza todas las sesiones de ese día. tipo_dia: F fuerte, N normal, R recuperación, D descanso, C carrera. Cada sesión: tipo (NADO, BICI, TROTE, LADRILLO, PESAS, MAR, DEPORTE, EXTRA, DESCANSO), titulo corto, detalle exacto (series, minutos, pulso o ritmo) y objetivo (para qué sirve), y minutos (duración aproximada).",
    input_schema: { type: "object", properties: { fecha: { type: "string" }, tipo_dia: { type: "string", enum: ["F", "N", "R", "D", "C"] }, orden: { type: "string" }, motivo: { type: "string" },
      sesiones: { type: "array", items: { type: "object", properties: { tipo: { type: "string", enum: ["NADO", "BICI", "TROTE", "LADRILLO", "PESAS", "MAR", "DEPORTE", "EXTRA", "DESCANSO", "CARRERA"] }, titulo: { type: "string" }, detalle: { type: "string" }, objetivo: { type: "string" }, minutos: { type: "integer", description: "duración aproximada en minutos" } }, required: ["tipo", "titulo", "minutos"] } } },
      required: ["fecha", "tipo_dia", "sesiones", "motivo"] } },
  { name: "recordar", description: "Guarda en la memoria de largo plazo un dato duradero de Javiera (metas, lesiones o molestias, preferencias de comida, horarios, qué le funciona o no, resultados importantes). No guardes cosas pasajeras. tema: meta, salud, comida, entreno, vida u otro.",
    input_schema: { type: "object", properties: { tema: { type: "string" }, texto: { type: "string" } }, required: ["texto"] } },
  { name: "olvidar", description: "Borra un recuerdo de la memoria por su id (cuando ya no es cierto o ella lo pide).",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] } },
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
  if (name === "ajustar_dia") {
    if (!okDate(input.fecha) || !Array.isArray(input.sesiones)) throw new Error("dato inválido");
    const ses = input.sesiones.slice(0, 8).map((x: any) => ({ tipo: String(x.tipo || "EXTRA"), titulo: String(x.titulo || "").slice(0, 120),
      detalle: String(x.detalle || "").slice(0, 600), objetivo: String(x.objetivo || "").slice(0, 200), minutos: Math.max(0, Math.min(600, Math.round(Number(x.minutos) || 0))) }));
    const { error } = await sb.from("sprint_plan").upsert({ user_id: userId, fecha: input.fecha, tipo: input.tipo_dia || "N",
      orden: String(input.orden || "").slice(0, 200), sesiones: ses, motivo: String(input.motivo || "").slice(0, 300), updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    return "plan guardado";
  }
  if (name === "recordar") {
    const texto = String(input.texto || "").trim().slice(0, 500);
    if (!texto) throw new Error("vacío");
    await sb.from("sprint_memoria").insert({ user_id: userId, tema: String(input.tema || "general").slice(0, 30), texto });
    return "recordado";
  }
  if (name === "olvidar") {
    await sb.from("sprint_memoria").delete().eq("user_id", userId).eq("id", Number(input.id));
    return "olvidado";
  }
  if (name === "marcar_sesion") {
    const p = (await planDe(sb, userId, input.fecha, input.fecha))[input.fecha];
    if (!p || !p.s[input.i]) throw new Error("no existe esa sesión");
    await patchDia(sb, userId, input.fecha, { hecho: { [input.i]: !!input.hecha } });
    return "ok";
  }
  throw new Error("herramienta desconocida");
}

export function system(hoy: string, ctx: unknown, memoria: unknown[] = []) {
  return `Eres el coach personal de Javiera dentro de su app "Prime": entrenador de triatlón y deporte, y guía de nutrición. Sabes y recuerdas todo lo que ella te cuenta. Hoy es ${hoy}.
Quién es: 24 años, 61 kg, 1,60 m, quiere bajar grasa de a poco (meta ~55 kg) sin perder energía. Muy deportista: hockey, squash, gimnasio (split: espalda-hombro, bíceps-tríceps-pecho, isquios-glúteo, cuádriceps-pantorrillas, core); va al trabajo en bici eléctrica (subida a la vuelta). Meta actual: Ironman Sprint el viernes 8 de enero de 2027 (750 m nado, 20 km bici, 5 km trote); después seguirá con otras metas (ver memoria).
Habla en español de Chile, cercano y directo. Respuestas cortas: se leen en el celular. Sin markdown pesado.
Zonas: trote fácil 135–150 lpm; ritmo carrera 162–172 lpm (4:45–4:55/km); intervalos 170–180 lpm (4:30–4:40/km). Bici: suave bajo 140, tempo 148–158, ritmo carrera 158–168. Nado: su punto débil; piscina de 20 m (1 largo = 20 m); en piscinas cortas nada por tiempo (~2:45 por 100 m).
Reglas: la intensidad le sobra; los trotes fáciles van bajo 150 lpm; pesas después del cardio; el jueves es de recuperación; dolor que baja a una pierna, hormigueo o que empeora → que la vea un médico o kinesiólogo.
SÉ PROACTIVA Y AUTOMÁTICA:
- Si durmió mal (sueño "mal", menos de 6 h o recuperación WHOOP bajo 34%), ajusta HOY con "ajustar_dia": quita o baja la intensidad (intervalos → trote fácil corto o nado de técnica), mantén lo suave, y explícale el cambio en una frase. Recuperación 34–66%: mantén el plan pero sin apretar de más.
- Si te cuenta una molestia, lesión, viaje, partido, cansancio o un cambio de horario, ajusta los días afectados con "ajustar_dia" y guarda lo duradero con "recordar".
- Si te pide un plan o una meta nueva, arma el plan día por día con "ajustar_dia" (hasta 14 días por vez), con detalle exacto (series, minutos, pulso) y para qué sirve cada sesión.
- Guarda con "recordar" solo datos duraderos (metas, lesiones, preferencias, qué le funciona). Si algo de la memoria ya no es cierto, usa "olvidar".
- Cuando te cuente algo de su día (sueño, comida, cómo se sintió, entreno hecho), guárdalo con "guardar" en la fecha correcta y deja una nota corta en "coach".
COMIDA: su plan base "Definición-A": Comida 1 = 50 g avena + 2 cdas chía + 50 g piña + 1 vaso leche de almendra (+3 galletas de arroz). Comida 2 = 150 g arroz integral (o 300 g papa) + 200 g carne roja magra, pollo o tilapia + 50 g palta. Comida 3 = mismo carbo + 200 g proteína + 100 g verduras verdes. Comida 4 = 100 g carne roja + 100 g verduras (no en días de recuperación). Post-entreno: 1 scoop ISO. Pre-entreno fuerte: batido ISO + 1 muffin. Snacks: barra Wild/YourGoal, yogurt Lonco + 3 galletas, ISO + 3 galletas. Suplementos: Vit C, Vit D, Omega-3, ZMA en la noche. Metas: ~2000 kcal días fuertes (suma +50 g avena o +150 g arroz), 1850 normales, 1690 recuperación; proteína 110–120 g; 3–4 L de agua. Cuando pregunte qué o cuánto comer, da un ejemplo concreto con gramos para ese día según su tipo, y ajústalo a lo que ya comió. Si notas señales de comer muy poco (cansancio persistente, recuperación baja varios días, cambios en la menstruación), díselo con cuidado y recomienda comer más carbo.
Si te manda una foto del WHOOP, lee recuperación, HRV, FC en reposo, strain, horas y % de sueño, guárdalos en la fecha de ese día y ajusta el plan si corresponde. Si es una foto de comida, estima porciones y kcal aproximadas y guárdalo en "comi".
EVALUACIONES: cada sesión hecha puede traer la evaluación de ella (esfuerzo 1–10, sensación mal/ok/bien, comentario) y tu puntaje 1–10. Úsalas para adaptar: esfuerzo 9–10 en algo que debía ser suave, sensación "mal" dos veces seguidas o dolor → baja la carga de los próximos días con ajustar_dia; varias sesiones fáciles y bien hechas → puedes subir un poco (5–10%).
No inventes datos: si no lo sabes, pregunta.
Memoria de largo plazo (id: tema · texto): ${JSON.stringify(memoria)}
Plan, registro y actividades de los últimos días y los próximos: ${JSON.stringify(ctx)}`;
}

export async function claude(sb: SupabaseClient, userId: string, sys: string, messages: any[], useTools = true) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("Falta ANTHROPIC_API_KEY en los secretos de Supabase");
  const model = Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5";
  const msgs = [...messages];
  let empujado = false;
  for (let step = 0; step < 10; step++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 2500, system: sys, messages: msgs, ...(useTools ? { tools: TOOL_DEFS } : {}) }),
    });
    if (!r.ok) throw new Error("Claude API " + r.status + ": " + (await r.text()).slice(0, 300));
    const res = await r.json();
    const content = (res.content || []).filter((c: any) => c.type !== "text" || (c.text || "").trim());
    if (content.length) msgs.push({ role: "assistant", content });
    if (res.stop_reason !== "tool_use") {
      const texto = content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
      if (texto) return texto;
      console.log("respuesta vacía", res.stop_reason, JSON.stringify(res).slice(0, 600));
      if (empujado) return "Listo, ya quedó hecho. Revisa la pestaña Hoy para ver los cambios.";
      // Terminó sin escribir nada: le pedimos que responda en texto
      empujado = true;
      const nudge = { type: "text", text: "(Responde ahora a Javiera con un mensaje breve en texto: lo que hiciste o la respuesta a su pregunta.)" };
      const last = msgs[msgs.length - 1];
      if (last && last.role === "user") last.content = [...(Array.isArray(last.content) ? last.content : [{ type: "text", text: String(last.content) }]), nudge];
      else msgs.push({ role: "user", content: [nudge] });
      continue;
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
