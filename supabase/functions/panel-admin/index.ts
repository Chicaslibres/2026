import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Función del servidor para el panel de administración (admin.html), el simulador (class20.html)
// y el almacén (subir.html). La subida al almacén es pública (con límite por IP);
// el resto de acciones requieren el código de administrador.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const LIMITE_HORA = 60; // archivos por hora y por conexión en la subida pública
const ESTADOS = ["nueva", "en_revision", "atendida", "cerrada"];
const TIPOS_SIM: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf",
};
const TIPOS_ALM: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic",
  "application/pdf": "pdf", "text/plain": "txt", "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
const CLAVES_TEXTOS = [
  "reloj_espera", "reloj_corriendo", "reloj_pausa", "reloj_fin", "reloj_marca",
  "estado_espera", "estado_corriendo", "estado_pausa", "estado_fin",
  "archivos_tag", "archivos_titulo", "archivos_sub", "archivos_vacio", "archivos_etiqueta",
  "aliados_tag", "aliados_titulo", "aliados_sub", "no_disponible_titulo", "no_disponible_sub",
];
const str = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const fail = (e: unknown) => { console.error(e); return json({ error: "servidor" }, 500); };

async function cfg() {
  const r = await db.from("simulador_config").select("*").eq("id", 1).single();
  if (r.error) throw r.error;
  return r.data;
}
async function setCfg(patch: Record<string, unknown>) {
  const r = await db.from("simulador_config").update({ ...patch, actualizado_en: new Date().toISOString() }).eq("id", 1);
  if (r.error) throw r.error;
}
function minutos(v: unknown, actual: number) {
  const m = Number(v);
  if (!Number.isFinite(m) || m <= 0) return actual;
  return Math.max(10, Math.min(86400, Math.round(m * 60)));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "metodo" }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "json" }, 400); }
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "desconocida";

  /* ---------- Subida pública al almacén (subir.html) ---------- */
  if (body.accion === "pub_url_subida" || body.accion === "pub_registrar") {
    try {
      const ipHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("alm:" + ip))))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      if (body.accion === "pub_url_subida") {
        const ext = TIPOS_ALM[String(body.tipo)];
        if (!ext) return json({ error: "tipo" }, 400);
        const desde = new Date(Date.now() - 3600_000).toISOString();
        const c = await db.from("almacen_solicitudes").select("id", { count: "exact", head: true })
          .eq("ip_hash", ipHash).gte("creado_en", desde);
        if (c.error) return fail(c.error);
        if ((c.count ?? 0) >= LIMITE_HORA) return json({ error: "limite" }, 429);
        const ins = await db.from("almacen_solicitudes").insert({ ip_hash: ipHash });
        if (ins.error) return fail(ins.error);
        const path = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
        const r = await db.storage.from("almacen").createSignedUploadUrl(path);
        if (r.error) return fail(r.error);
        return json({ path, signedUrl: r.data.signedUrl });
      }
      const path = str(body.path, 200);
      const tipo = String(body.tipo);
      if (!/^\d{4}-\d{2}\/[0-9a-f-]{36}\.[a-z]{3,4}$/.test(path) || !TIPOS_ALM[tipo] || !path.endsWith("." + TIPOS_ALM[tipo])) {
        return json({ error: "datos" }, 400);
      }
      // Solo se registra si el archivo existe de verdad en el bucket.
      const [carpeta, nombreObj] = path.split("/");
      const ls = await db.storage.from("almacen").list(carpeta, { search: nombreObj, limit: 1 });
      if (ls.error) return fail(ls.error);
      const obj = ls.data?.find((o) => o.name === nombreObj);
      if (!obj) return json({ error: "no_subido" }, 400);
      const tamano = Number((obj.metadata as any)?.size) || null;
      const r = await db.from("almacen_archivos").upsert(
        { path, tipo, nombre: str(body.nombre, 200) || "archivo", tamano }, { onConflict: "path", ignoreDuplicates: true });
      if (r.error) return fail(r.error);
      return json({ ok: true });
    } catch (e) {
      return fail(e);
    }
  }

  const v = await db.rpc("verificar_codigo_admin", { p_codigo: str(body.codigo, 100), p_ip: ip });
  if (v.error) return fail(v.error);
  if (v.data === "bloqueado") return json({ error: "bloqueado" }, 429);
  if (v.data !== "ok") return json({ error: "codigo" }, 401);

  try {
    switch (body.accion) {
      case "verificar":
        return json({ ok: true });

      /* ---------- Denuncias ---------- */
      case "listar": {
        const r = await db.from("denuncias").select("*").order("creado_en", { ascending: false }).limit(5000);
        if (r.error) return fail(r.error);
        return json({ datos: r.data });
      }
      case "actualizar": {
        const { id, estado, notas } = body;
        if (typeof id !== "string" || !ESTADOS.includes(estado)) return json({ error: "datos" }, 400);
        const r = await db.from("denuncias").update({ estado, notas: str(notas, 8000) || null }).eq("id", id);
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }
      case "firmar": {
        const paths = Array.isArray(body.paths) ? body.paths.filter((p: unknown) => typeof p === "string").slice(0, 20) : [];
        if (!paths.length) return json({ urls: [] });
        const r = await db.storage.from("evidencias").createSignedUrls(paths, 600);
        if (r.error) return fail(r.error);
        return json({ urls: r.data.map((x) => x.signedUrl ?? null) });
      }

      /* ---------- Simulador ---------- */
      case "sim_estado": {
        const [c, a, x] = await Promise.all([
          cfg(),
          db.from("simulador_archivos").select("*").order("orden").order("creado_en"),
          db.from("aliados").select("*").order("orden").order("creado_en"),
        ]);
        if (a.error) return fail(a.error);
        if (x.error) return fail(x.error);
        return json({ ahora: new Date().toISOString(), config: c, archivos: a.data, aliados: x.data });
      }
      case "sim_iniciar": {
        const c = await cfg();
        const dur = minutos(body.minutos, c.duracion_seg);
        await setCfg({ duracion_seg: dur, fin: new Date(Date.now() + dur * 1000).toISOString(), restante_pausa: null });
        return json({ ok: true });
      }
      case "sim_pausar": {
        const c = await cfg();
        if (!c.fin) return json({ ok: true });
        const rest = Math.max(0, Math.round((new Date(c.fin).getTime() - Date.now()) / 1000));
        await setCfg({ fin: null, restante_pausa: rest });
        return json({ ok: true });
      }
      case "sim_reanudar": {
        const c = await cfg();
        if (c.restante_pausa == null) return json({ ok: true });
        await setCfg({ fin: new Date(Date.now() + c.restante_pausa * 1000).toISOString(), restante_pausa: null });
        return json({ ok: true });
      }
      case "sim_reiniciar": {
        const c = await cfg();
        await setCfg({ duracion_seg: minutos(body.minutos, c.duracion_seg), fin: null, restante_pausa: null });
        return json({ ok: true });
      }
      case "sim_config": {
        const titulo = str(body.titulo, 160), descripcion = str(body.descripcion, 1000);
        const T = body.textos && typeof body.textos === "object" ? body.textos : {};
        const textos: Record<string, string> = {};
        for (const k of CLAVES_TEXTOS) if (typeof T[k] === "string") textos[k] = T[k].trim().slice(0, 400);
        await setCfg({ titulo, descripcion, visible: body.visible !== false, textos });
        return json({ ok: true });
      }
      case "archivo_url_subida": {
        const ext = TIPOS_SIM[String(body.tipo)];
        if (!ext) return json({ error: "tipo" }, 400);
        const path = `archivos/${crypto.randomUUID()}.${ext}`;
        const r = await db.storage.from("simulador").createSignedUploadUrl(path);
        if (r.error) return fail(r.error);
        return json({ path, signedUrl: r.data.signedUrl });
      }
      case "archivo_registrar": {
        const path = str(body.path, 200);
        if (!/^archivos\/[0-9a-f-]{36}\.(png|jpg|webp|gif|pdf)$/.test(path) || !TIPOS_SIM[String(body.tipo)]) return json({ error: "datos" }, 400);
        const n = await db.from("simulador_archivos").select("id", { count: "exact", head: true });
        const r = await db.from("simulador_archivos").insert({ path, tipo: body.tipo, nombre: str(body.nombre, 160) || "archivo", orden: n.count ?? 0 });
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }
      case "archivo_renombrar": {
        const nombre = str(body.nombre, 160);
        if (!nombre) return json({ error: "datos" }, 400);
        const r = await db.from("simulador_archivos").update({ nombre }).eq("id", str(body.id, 60));
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }
      case "archivo_borrar": {
        const f = await db.from("simulador_archivos").select("path").eq("id", str(body.id, 60)).single();
        if (f.error) return json({ error: "no_existe" }, 404);
        await db.storage.from("simulador").remove([f.data.path]);
        const r = await db.from("simulador_archivos").delete().eq("id", body.id);
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }

      /* ---------- Aliados ---------- */
      case "aliado_agregar": {
        let url = str(body.url, 500);
        if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
        try { new URL(url); } catch { return json({ error: "url" }, 400); }
        const nombre = str(body.nombre, 120) || new URL(url).hostname.replace(/^www\./, "");
        const n = await db.from("aliados").select("id", { count: "exact", head: true });
        const r = await db.from("aliados").insert({ nombre, url, orden: n.count ?? 0 });
        if (r.error) return json({ error: "url" }, 400);
        return json({ ok: true });
      }
      case "aliado_editar": {
        let url = str(body.url, 500);
        if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
        try { new URL(url); } catch { return json({ error: "url" }, 400); }
        const nombre = str(body.nombre, 120) || new URL(url).hostname.replace(/^www\./, "");
        const r = await db.from("aliados").update({ nombre, url }).eq("id", str(body.id, 60));
        if (r.error) return json({ error: "url" }, 400);
        return json({ ok: true });
      }
      case "aliado_visible": {
        const r = await db.from("aliados").update({ visible: !!body.visible }).eq("id", str(body.id, 60));
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }
      case "aliado_borrar": {
        const r = await db.from("aliados").delete().eq("id", str(body.id, 60));
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }

      /* ---------- Almacén ---------- */
      case "alm_url_subida": {
        const ext = TIPOS_ALM[String(body.tipo)];
        if (!ext) return json({ error: "tipo" }, 400);
        const path = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
        const r = await db.storage.from("almacen").createSignedUploadUrl(path);
        if (r.error) return fail(r.error);
        return json({ path, signedUrl: r.data.signedUrl });
      }
      case "alm_registrar": {
        const path = str(body.path, 200);
        const tipo = String(body.tipo);
        if (!/^\d{4}-\d{2}\/[0-9a-f-]{36}\.[a-z]{3,4}$/.test(path) || !TIPOS_ALM[tipo] || !path.endsWith("." + TIPOS_ALM[tipo])) {
          return json({ error: "datos" }, 400);
        }
        const tamano = Number.isFinite(Number(body.tamano)) ? Math.max(0, Math.round(Number(body.tamano))) : null;
        const r = await db.from("almacen_archivos").insert({ path, tipo, nombre: str(body.nombre, 200) || "archivo", tamano });
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }
      case "alm_listar": {
        const r = await db.from("almacen_archivos").select("*").order("creado_en", { ascending: false }).limit(2000);
        if (r.error) return fail(r.error);
        const paths = r.data.map((x) => x.path);
        const urls: (string | null)[] = [];
        for (let i = 0; i < paths.length; i += 500) {
          const s = await db.storage.from("almacen").createSignedUrls(paths.slice(i, i + 500), 3600);
          if (s.error) return fail(s.error);
          urls.push(...s.data.map((x) => x.signedUrl ?? null));
        }
        return json({ archivos: r.data.map((x, i) => ({ ...x, url: urls[i] })) });
      }
      case "alm_renombrar": {
        const nombre = str(body.nombre, 200);
        if (!nombre) return json({ error: "datos" }, 400);
        const r = await db.from("almacen_archivos").update({ nombre }).eq("id", str(body.id, 60));
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }
      case "alm_borrar": {
        const f = await db.from("almacen_archivos").select("path").eq("id", str(body.id, 60)).single();
        if (f.error) return json({ error: "no_existe" }, 404);
        await db.storage.from("almacen").remove([f.data.path]);
        const r = await db.from("almacen_archivos").delete().eq("id", body.id);
        if (r.error) return fail(r.error);
        return json({ ok: true });
      }

      default:
        return json({ error: "accion" }, 400);
    }
  } catch (e) {
    return fail(e);
  }
});
