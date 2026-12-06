// Lector automático de precios de Valor real.
// Corre en GitHub Actions. Lee la tabla "fuentes" y guarda un precio nuevo en "precios" por cada una.
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://bxantnrmipxwkbmupjqw.supabase.co";
const SUPABASE_KEY = "sb_publishable_QAhB5XR8yIp8xyoidOqM5Q_7o8T9-uC";
const UA = "ValorRealBot/1.0 (+https://valor-real-eta.vercel.app)";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// --- Mercado Libre (API oficial) ---
let mlToken = null;
async function mlPrecio(ref) {
  const m = String(ref).match(/MLA-?(\d+)/);
  if (!m) throw new Error("No encontré un ID de publicación MLA en: " + ref);
  if (String(ref).includes("/p/")) throw new Error("Es una página de catálogo (/p/), usá el link de una publicación");
  if (!mlToken) {
    const r = await fetch("https://api.mercadolibre.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: process.env.ML_CLIENT_ID,
        client_secret: process.env.ML_CLIENT_SECRET,
      }),
    });
    if (!r.ok) throw new Error("Token de Mercado Libre: HTTP " + r.status);
    mlToken = (await r.json()).access_token;
  }
  const r = await fetch(
    `https://api.mercadolibre.com/items/MLA${m[1]}/sale_price?context=channel_marketplace`,
    { headers: { Authorization: `Bearer ${mlToken}`, "User-Agent": UA } }
  );
  if (!r.ok) throw new Error("Mercado Libre: HTTP " + r.status);
  const j = await r.json();
  const precio = Number(j.amount);
  const reg = Number(j.regular_amount);
  return { precio, cartel: reg > precio ? reg : null };
}

// --- Otras tiendas: datos estructurados (JSON-LD) de la página del producto ---
async function paginaPrecio(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "es-AR" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const html = await r.text();
  const bloques = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const b of bloques) {
    let j;
    try { j = JSON.parse(b[1]); } catch { continue; }
    const nodos = [].concat(j, j && j["@graph"] ? j["@graph"] : []);
    for (const n of nodos) {
      if (!n || ![].concat(n["@type"] || []).includes("Product")) continue;
      const o = [].concat(n.offers || [])[0];
      if (!o) continue;
      const p = Number(o.price ?? o.lowPrice);
      if (p > 0) return { precio: p, cartel: null };
    }
  }
  throw new Error("La página no tiene precio en datos estructurados");
}

// --- Programa principal ---
const { error: eLogin } = await sb.auth.signInWithPassword({
  email: process.env.BOT_EMAIL,
  password: process.env.BOT_PASSWORD,
});
if (eLogin) throw new Error("Login: " + eLogin.message);

const { data: fuentes, error: eF } = await sb.from("fuentes").select("*");
if (eF) throw new Error("Leer fuentes: " + eF.message);
console.log(`Fuentes a revisar: ${fuentes.length}`);

let ok = 0, fallos = 0;
for (const f of fuentes) {
  try {
    const { precio, cartel } = f.tipo === "ml_item" ? await mlPrecio(f.referencia) : await paginaPrecio(f.referencia);
    if (!(precio > 0)) throw new Error("Precio inválido");
    const { error } = await sb.from("precios").insert({
      producto_id: f.producto_id,
      tienda_id: f.tienda_id,
      precio,
      precio_cartel: cartel,
      fuente: "automatica",
    });
    if (error) throw new Error("Guardar: " + error.message);
    console.log(`OK    ${f.referencia} -> $${precio}${cartel ? " (cartel $" + cartel + ")" : ""}`);
    ok++;
  } catch (e) {
    console.log(`FALLÓ ${f.referencia} -> ${e.message}`);
    fallos++;
  }
  await new Promise((r) => setTimeout(r, 2000)); // pausa entre pedidos
}
console.log(`Listo: ${ok} guardados, ${fallos} con error.`);
if (ok === 0 && fallos > 0) process.exit(1);
