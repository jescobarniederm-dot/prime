import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { addDays, admin, allowed, claude, cors, json, leerDias, leerMemoria, system, userFrom, ymdCL } from "./_shared.ts";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

// POST { mensaje: string, foto_path?: string }
// Guarda el mensaje y la respuesta en sprint_chat y devuelve { texto }.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await userFrom(req);
    if (!user) return json({ error: "Inicia sesión" }, 401);
    if (!allowed(user.email)) return json({ error: "Esta app es privada" }, 403);
    const { mensaje, foto_path } = await req.json();
    const texto = String(mensaje || "").slice(0, 4000).trim() || (foto_path ? "Te mando una foto." : "");
    if (!texto) return json({ error: "Mensaje vacío" }, 400);
    const sb = admin();

    // historial (últimos 20 mensajes)
    const { data: hist } = await sb.from("sprint_chat").select("role,content").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(20);
    // Historial limpio: sin mensajes vacíos y sin dos seguidos del mismo rol
    const h: { role: string; content: string }[] = [];
    for (const m of (hist || []).reverse()) {
      const c = String(m.content || "").trim();
      if (!c) continue;
      if (h.length && h[h.length - 1].role === m.role) h[h.length - 1].content += "\n" + c;
      else h.push({ role: m.role, content: c });
    }
    while (h.length && h[0].role !== "user") h.shift();
    const pendiente = h.length && h[h.length - 1].role === "user" ? h.pop()!.content : "";

    // contenido del mensaje nuevo (con foto si hay)
    const content: any[] = [];
    if (foto_path) {
      if (!String(foto_path).startsWith(user.id + "/")) return json({ error: "Foto no válida" }, 400);
      const { data: blob, error } = await sb.storage.from("sprint-fotos").download(foto_path);
      if (error || !blob) return json({ error: "No pude leer la foto" }, 400);
      const mt = blob.type && blob.type.startsWith("image/") ? blob.type : "image/jpeg";
      content.push({ type: "image", source: { type: "base64", media_type: mt, data: encodeBase64(new Uint8Array(await blob.arrayBuffer())) } });
    }
    content.push({ type: "text", text: (pendiente ? "(Antes te escribí, sin respuesta: " + pendiente + ")\n" : "") + texto });

    await sb.from("sprint_chat").insert({ user_id: user.id, role: "user", content: texto, foto_path: foto_path || null });

    const hoy = ymdCL();
    const [ctx, mem] = await Promise.all([leerDias(sb, user.id, addDays(hoy, -6), addDays(hoy, 3)), leerMemoria(sb, user.id)]);
    const msgs = [...h.map((m) => ({ role: m.role, content: m.content })), { role: "user", content }];
    const respuesta = await claude(sb, user.id, system(hoy, ctx, mem), msgs);

    await sb.from("sprint_chat").insert({ user_id: user.id, role: "assistant", content: respuesta });
    return json({ texto: respuesta });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
