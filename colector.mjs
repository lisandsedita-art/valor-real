// Lector automático de precios de Valor real (versión 2).
// Corre en GitHub Actions todos los días.
// 1) Busca cada producto de la tabla "productos" en las tiendas VTEX (Carrefour, Jumbo, Disco...) que tengan "dominio".
// 2) Además revisa las páginas sueltas de la tabla "fuentes" (si hay).
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://bxantnrmipxwkbmupjqw.supabase.co";
const SUPABASE_KEY = "sb_publishable_QAhB5XR8yIp8xyoidOqM5Q_7o8T9-uC";
const UA = "ValorRealBot/1.0 (+https://valor-real-eta.vercel.app)";
const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Utilidades de texto ----------
const norm = (s) =>
  String(s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/([a-z])(\d)/g, "$1 $2");
const tokens = (s) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);

// ---------- Tiendas VTEX: búsqueda automática por producto ----------
async function vtexPrecio(dominio, prod) {
  const term = prod.ean || prod.nombre;
  const url = `https://${dominio}/api/catalog_system/pub/products/search?ft=${encodeURIComponent(term)}&_from=0&_to=19`;
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const lista = await r.json();
  const buscados = tokens(prod.nombre);
  for (const p of lista) {
    const delProducto = tokens(`${p.productName} ${p.brand || ""}`);
    const coincide = prod.ean
      ? (p.items || []).some((i) => i.ean === prod.ean)
      : buscados.every((t) => delProducto.includes(t));
    if (!coincide) continue;
    for (const item of p.items || []) {
      if (prod.ean && item.ean !== prod.ean) continue;
      for (const s of item.sellers || []) {
        const o = s.commertialOffer;
        if (o && o.AvailableQuantity > 0 && o.Price > 0) {
          return { precio: o.Price, cartel: o.ListPrice > o.Price ? o.ListPrice : null, nombre: p.productName };
        }
      }
    }
  }
  throw new Error("No encontré el producto con stock");
}

// ---------- Mercado Libre (API oficial, requiere aplicación aprobada) ----------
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
        client_id: process.env.ML_CLIENT_ID || "",
        client_secret: process.env.ML_CLIENT_SECRET || "",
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

// ---------- Páginas sueltas con datos estructurados (JSON-LD) ----------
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
      if (/OutOfStock|SoldOut|Discontinued/i.test(String(o.availability || ""))) {
        throw new Error("Sin stock: el precio no es comprable, se omite");
      }
      const p = Number(o.price ?? o.lowPrice);
      if (p > 0) {
        if (!o.availability && /Agotado/i.test(html)) throw new Error("La página dice 'Agotado', se omite");
        return { precio: p, cartel: null };
      }
    }
  }
  throw new Error("La página no tiene precio en datos estructurados");
}

// ---------- Programa principal ----------
const { error: eLogin } = await sb.auth.signInWithPassword({
  email: process.env.BOT_EMAIL,
  password: process.env.BOT_PASSWORD,
});
if (eLogin) throw new Error("Login: " + eLogin.message);

let ok = 0, fallos = 0;
async function guardar(producto_id, tienda_id, d, etiqueta) {
  const { error } = await sb.from("precios").insert({
    producto_id, tienda_id, precio: d.precio, precio_cartel: d.cartel, fuente: "automatica",
  });
  if (error) throw new Error("Guardar: " + error.message);
  console.log(`OK    ${etiqueta} -> $${d.precio}${d.cartel ? " (cartel $" + d.cartel + ")" : ""}`);
  ok++;
}

// 1) Búsqueda automática en tiendas VTEX
const { data: prods, error: eP } = await sb.from("productos").select("id,nombre,ean");
const { data: tvtex, error: eT } = await sb.from("tiendas").select("id,nombre,dominio").not("dominio", "is", null);
if (eP || eT) throw new Error("Leer productos/tiendas: " + (eP || eT).message);
console.log(`Productos: ${prods.length} · Tiendas con búsqueda automática: ${tvtex.length}`);
for (const prod of prods) {
  for (const t of tvtex) {
    const etiqueta = `${prod.nombre} @ ${t.nombre}`;
    try {
      await guardar(prod.id, t.id, await vtexPrecio(t.dominio, prod), etiqueta);
    } catch (e) {
      console.log(`FALLÓ ${etiqueta} -> ${e.message}`);
      fallos++;
    }
    await pausa(1500);
  }
}

// 2) Páginas sueltas (tabla "fuentes")
const { data: fuentes, error: eF } = await sb.from("fuentes").select("*");
if (eF) throw new Error("Leer fuentes: " + eF.message);
for (const f of fuentes) {
  try {
    const d = f.tipo === "ml_item" ? await mlPrecio(f.referencia) : await paginaPrecio(f.referencia);
    if (!(d.precio > 0)) throw new Error("Precio inválido");
    await guardar(f.producto_id, f.tienda_id, d, f.referencia);
  } catch (e) {
    console.log(`FALLÓ ${f.referencia} -> ${e.message}`);
    fallos++;
  }
  await pausa(2000);
}

console.log(`Listo: ${ok} guardados, ${fallos} con error.`);
if (ok === 0 && fallos > 0) process.exit(1);
