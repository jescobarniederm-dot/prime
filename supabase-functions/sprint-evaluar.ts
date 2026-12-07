import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { addDays, admin, allowed, claude, cors, json, leerDias, leerMemoria, patchDia, planDe, system, userFrom, ymdCL } from "./_shared.ts";

// POST { fecha, i, rpe (1-10), sensacion ("mal"|"ok"|"bien"), comentario? }
// Guarda la evaluación de la sesión, la califica con el coach y, si hace falta, ajusta los próximos días.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await userFrom(req);
    if (!user) return json({ error: "Inicia sesión" }, 401);
    if (!allowed(user.email)) return json({ error: "Esta app es privada" }, 403);
    const b = await req.json();
    const fecha = String(b.fecha || ""), i = Number(b.i);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !Number.isInteger(i)) return json({ error: "Datos inválidos" }, 400);
    const rpe = Math.max(1, Math.min(10, Math.round(Number(b.rpe) || 5)));
    const sensacion = ["mal", "ok", "bien"].includes(b.sensacion) ? b.sensacion : "ok";
    const comentario = String(b.comentario || "").slice(0, 600).trim();
    const sb = admin();
    const p = (await planDe(sb, user.id, fecha, fecha))[fecha];
    if (!p || !p.s[i]) return json({ error: "No existe esa sesión" }, 400);

    const { data: dia } = await sb.from("sprint_dias").select("evals,hecho").eq("user_id", user.id).eq("fecha", fecha).maybeSingle();
    const evals = { ...((dia?.evals as Record<string, unknown>) || {}) };
    evals[i] = { rpe, sensacion, comentario, at: new Date().toISOString() };
    await patchDia(sb, user.id, fecha, { evals, hecho: { ...((dia?.hecho as object) || {}), [i]: true } });

    const hoy = ymdCL();
    const [ctx, mem] = await Promise.all([leerDias(sb, user.id, addDays(fecha, -6), addDays(hoy, 3)), leerMemoria(sb, user.id)]);
    const s = p.s[i];
    const pedido = `Javiera terminó esta sesión del ${fecha}: ${s[0]} "${s[1]}" (plan: ${s[2] || "sin detalle"}).
Su evaluación: esfuerzo ${rpe}/10, sensación "${sensacion}"${comentario ? `, comentario: "${comentario}"` : ""}.
Compara con lo que registraron Strava/WHOOP ese día (distancia, minutos, pulso vs. sus zonas) y con el objetivo de la sesión.
1) Califícala de 1 a 10 por qué tan bien la completó según el plan (cumplimiento, zonas correctas, sin pasarse en lo suave) y cómo se sintió.
2) Si hace falta, ajusta los próximos días con ajustar_dia (y guarda con recordar si hay una molestia o algo duradero). No cambies nada si no es necesario.
Responde SOLO con JSON: {"puntaje": n, "resumen": "1-2 frases: qué estuvo bien y qué mejorar, para el celular", "ajuste": "qué cambiaste en el plan, o null"}`;
    const txt = await claude(sb, user.id, system(hoy, ctx, mem), [{ role: "user", content: pedido }], true);
    let r: any = {};
    try { r = JSON.parse((txt.match(/\{[\s\S]*\}/) || ["{}"])[0]); } catch { r = { resumen: txt.slice(0, 300) }; }
    const ev = { ...(evals[i] as object), puntaje: Math.max(1, Math.min(10, Math.round(Number(r.puntaje) || 0))) || null,
      resumen: String(r.resumen || "").slice(0, 400), ajuste: r.ajuste ? String(r.ajuste).slice(0, 300) : null };
    const { data: dia2 } = await sb.from("sprint_dias").select("evals").eq("user_id", user.id).eq("fecha", fecha).maybeSingle();
    await patchDia(sb, user.id, fecha, { evals: { ...((dia2?.evals as object) || {}), [i]: ev } });
    return json({ ok: true, eval: ev });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
