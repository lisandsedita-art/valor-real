// Lector automático de precios de Valor real (versión 3).
// Corre en GitHub Actions todos los días.
// 1) DESCUBRE productos solo: recorre el catálogo de cada tienda VTEX (Carrefour, Jumbo, Disco, Naldo...) y búsquedas de electro,
//    junta los que están en 2 o más grupos de tiendas (mismo código de barras) y guarda sus precios.
// 1c) Cada día busca también las marcas de los productos que ya tiene: así el catálogo crece solo.
// 2) Busca por nombre los productos cargados a mano que no tienen código de barras.
// 3) Revisa las páginas sueltas de la tabla "fuentes" (si hay).
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://bxantnrmipxwkbmupjqw.supabase.co";
const SUPABASE_KEY = "sb_publishable_QAhB5XR8yIp8xyoidOqM5Q_7o8T9-uC";
const UA = "ValorRealBot/1.0 (+https://valor-real-eta.vercel.app)";
const MAX_POR_TIENDA = 2500; // límite de la API de VTEX por búsqueda
const PAGINA = 50;
const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
const registro = [];
const log = (m) => { console.log(m); registro.push(String(m)); };

const norm = (s) =>
  String(s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/([a-z])(\d)/g, "$1 $2");
const tokens = (s) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);

// ---------- VTEX: catálogo completo (los más vendidos primero) ----------
async function catalogoVtex(dominio, filtro = "", max = MAX_POR_TIENDA) {
  const out = [];
  for (let desde = 0; desde < max; desde += PAGINA) {
    const url = `https://${dominio}/api/catalog_system/pub/products/search?O=OrderByTopSaleDESC${filtro}&_from=${desde}&_to=${desde + PAGINA - 1}`;
    let r;
    for (let intento = 0; intento < 4; intento++) {
      r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
      if (r.status !== 429) break;
      await pausa(8000 * (intento + 1)); // la tienda pidió ir más despacio
    }
    if (!r.ok) {
      if (desde === 0) throw new Error("HTTP " + r.status);
      break;
    }
    const lista = await r.json();
    if (!Array.isArray(lista) || lista.length === 0) break;
    for (const p of lista) {
      for (const item of p.items || []) {
        const ean = String(item.ean || "").trim();
        if (!/^\d{8,14}$/.test(ean)) continue;
        const o = (item.sellers || []).map((s) => s.commertialOffer).find((x) => x && x.AvailableQuantity > 0 && x.Price > 0);
        if (!o) continue;
        out.push({
          ean,
          nombre: item.nameComplete || p.productName,
          marca: p.brand || null,
          precio: o.Price,
          cartel: o.ListPrice > o.Price && o.ListPrice <= o.Price * 2.5 ? o.ListPrice : null,
        });
      }
    }
    await pausa(1200);
  }
  return out;
}

// ---------- VTEX: búsquedas de electrodomésticos y tecnología ----------
const PALABRAS_ELECTRO = [
  "licuadora", "pava electrica", "tostadora", "microondas", "batidora", "cafetera", "freidora",
  "aspiradora", "ventilador", "aire acondicionado", "heladera", "lavarropas", "televisor",
  "smart tv", "celular", "auriculares", "parlante", "notebook", "planchita", "secador de pelo",
];

// ---------- VTEX: búsqueda por nombre (productos sin código de barras) ----------
async function vtexPrecio(dominio, prod) {
  const url = `https://${dominio}/api/catalog_system/pub/products/search?ft=${encodeURIComponent(prod.nombre)}&_from=0&_to=19`;
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const lista = await r.json();
  const buscados = tokens(prod.nombre);
  for (const p of lista) {
    const delProducto = tokens(`${p.productName} ${p.brand || ""}`);
    if (!buscados.every((t) => delProducto.includes(t))) continue;
    for (const item of p.items || []) {
      for (const s of item.sellers || []) {
        const o = s.commertialOffer;
        if (o && o.AvailableQuantity > 0 && o.Price > 0) {
          return { precio: o.Price, cartel: o.ListPrice > o.Price && o.ListPrice <= o.Price * 2.5 ? o.ListPrice : null };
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

// ---------- Coto: no usa VTEX, busca con Constructor.io ----------
// Lee un dato dentro de un objeto con una ruta como "data.price[store=200].listPrice"
function leer(obj, ruta) {
  let cur = obj;
  for (const parte of String(ruta).split(".")) {
    if (cur == null) return undefined;
    const m = parte.match(/^([^\[]+)(?:\[([^=\]]+)=([^\]]+)\])?$/);
    if (!m) return undefined;
    cur = cur[m[1]];
    if (m[2] !== undefined) {
      cur = Array.isArray(cur) ? cur.find((x) => x && String(x[m[2]]) === m[3]) : undefined;
    }
  }
  return cur;
}
async function cotoPagina(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  return (j.response && j.response.results) || [];
}
function cotoParse(it, c) {
  let ean = String(leer(it, c.ean) ?? "").trim();
  if (/^0\d{13}$/.test(ean)) ean = ean.slice(1); // GTIN-14 -> EAN-13
  const precio = Number(leer(it, c.precio));
  if (!/^\d{8,14}$/.test(ean) || !(precio > 0)) return null;
  const marca = leer(it, c.marca);
  return { ean, nombre: String(leer(it, c.nombre) || ""), marca: marca ? String(marca) : null, precio, cartel: null };
}

// ---------- Descubrimiento por marcas (bola de nieve) ----------
async function leerTodo(tabla, cols) {
  const out = [];
  for (let d = 0; ; d += 1000) {
    const { data, error } = await sb.from(tabla).select(cols).range(d, d + 999);
    if (error) throw new Error(`Leer ${tabla}: ` + error.message);
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}
// Marcas de los productos que ya tenemos, las más frecuentes primero, que no se buscaron en los últimos 7 días
async function marcasPendientes(cuantas) {
  const cuenta = new Map();
  for (const p of await leerTodo("productos", "marca")) {
    const nombre = String(p.marca || "").trim();
    if (nombre.length < 3) continue;
    const k = norm(nombre);
    const e = cuenta.get(k) || { nombre, n: 0 };
    e.n++;
    cuenta.set(k, e);
  }
  const recientes = new Set();
  for (const h of await leerTodo("marcas_buscadas", "marca,ultima")) {
    if (Date.now() - new Date(h.ultima).getTime() < 7 * 24 * 3600 * 1000) recientes.add(norm(h.marca));
  }
  return [...cuenta.entries()]
    .filter(([k]) => !recientes.has(k))
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, cuantas)
    .map(([, e]) => e.nombre);
}

// ---------- Programa principal ----------
const { error: eLogin } = await sb.auth.signInWithPassword({
  email: process.env.BOT_EMAIL,
  password: process.env.BOT_PASSWORD,
});
if (eLogin) throw new Error("Login: " + eLogin.message);

// Configuración que se puede cambiar desde la base, sin tocar este archivo (tabla config_colector)
const cfg = {};
{
  const { data } = await sb.from("config_colector").select("clave,valor");
  (data || []).forEach((r) => { cfg[r.clave] = r.valor; });
}
const PALABRAS = Array.isArray(cfg.palabras) && cfg.palabras.length ? cfg.palabras : PALABRAS_ELECTRO;
const MAX_BUSQUEDA = Number(cfg.max_por_busqueda) || 200;
log(`Configuración: ${PALABRAS.length} palabras de búsqueda, hasta ${MAX_BUSQUEDA} resultados por búsqueda`);

const MARCAS_POR_CORRIDA = Number(cfg.marcas_por_corrida) || 60;
const marcas = await marcasPendientes(MARCAS_POR_CORRIDA);
log(`Marcas para buscar hoy: ${marcas.length}`);

let ok = 0, fallos = 0;
async function guardar(producto_id, tienda_id, d, etiqueta) {
  const { error } = await sb.from("precios").insert({
    producto_id, tienda_id, precio: d.precio, precio_cartel: d.cartel, fuente: "automatica",
  });
  if (error) throw new Error("Guardar: " + error.message);
  log(`OK    ${etiqueta} -> $${d.precio}${d.cartel ? " (cartel $" + d.cartel + ")" : ""}`);
  ok++;
}

async function mapaEan() {
  const m = new Map();
  for (let d = 0; ; d += 1000) {
    const { data, error } = await sb.from("productos").select("id,ean").not("ean", "is", null).range(d, d + 999);
    if (error) throw new Error("Leer productos: " + error.message);
    data.forEach((p) => m.set(p.ean, p.id));
    if (data.length < 1000) break;
  }
  return m;
}

const { data: tvtex, error: eT } = await sb.from("tiendas").select("id,nombre,dominio,grupo").not("dominio", "is", null);
if (eT) throw new Error("Leer tiendas: " + eT.message);

// 1) Descubrimiento automático por código de barras
const catalogo = new Map(); // ean -> { nombre, marca, tiendas: {tiendaId: {precio,cartel}}, grupos:Set }
for (const t of tvtex) {
  try {
    const items = await catalogoVtex(t.dominio);
    log(`Catálogo ${t.nombre}: ${items.length} productos con código de barras y stock`);
    let nElectro = 0;
    for (const palabra of PALABRAS) {
      try {
        const extra = await catalogoVtex(t.dominio, `&ft=${encodeURIComponent(palabra)}`, MAX_BUSQUEDA);
        nElectro += extra.length;
        items.push(...extra);
      } catch (e) {
        log(`FALLÓ búsqueda "${palabra}" en ${t.nombre} -> ${e.message}`);
      }
    }
    log(`Electro ${t.nombre}: ${nElectro} productos en ${PALABRAS.length} búsquedas`);
    let nMarcas = 0;
    for (const marca of marcas) {
      try {
        const extra = await catalogoVtex(t.dominio, `&ft=${encodeURIComponent(marca)}`, 100);
        nMarcas += extra.length;
        items.push(...extra);
      } catch (e) {
        log(`FALLÓ marca "${marca}" en ${t.nombre} -> ${e.message}`);
      }
    }
    log(`Marcas ${t.nombre}: ${nMarcas} productos en ${marcas.length} marcas`);
    for (const it of items) {
      let c = catalogo.get(it.ean);
      if (!c) { c = { nombre: it.nombre, marca: it.marca, tiendas: {}, grupos: new Set() }; catalogo.set(it.ean, c); }
      c.tiendas[t.id] = { precio: it.precio, cartel: it.cartel };
      c.grupos.add(t.grupo || t.nombre);
    }
  } catch (e) {
    log(`FALLÓ catálogo ${t.nombre} -> ${e.message}`);
    fallos++;
  }
}
// 1b) Coto (por Constructor.io): categorías y palabras de búsqueda
{
  const { data: tc } = await sb.from("tiendas").select("id,grupo").eq("nombre", "Coto").limit(1);
  if (tc && tc[0]) {
    const coto = {
      key: "key_r6xzz4IAoTWcipni", ean: "data.product_main_ean", precio: "data.price[store=200].listPrice",
      nombre: "value", marca: "data.brand", porPagina: 100, paginas: 20,
      categorias: ["catv00001254", "catv00001255", "catv00001296", "catv00001260", "catv00001990"],
      ...(cfg.coto || {}),
    };
    const orig = [
      ...coto.categorias.map((id) => ({ etiqueta: `categoría ${id}`, base: `https://ac.cnstrc.com/browse/group_id/${encodeURIComponent(id)}`, max: coto.paginas })),
      ...PALABRAS.map((p) => ({ etiqueta: `búsqueda "${p}"`, base: `https://ac.cnstrc.com/search/${encodeURIComponent(p)}`, max: 2 })),
      ...marcas.map((m) => ({ etiqueta: `marca "${m}"`, base: `https://ac.cnstrc.com/search/${encodeURIComponent(m)}`, max: 1 })),
    ];
    let muestra = false, nCoto = 0, sinDatos = 0;
    for (const f of orig) {
      for (let pag = 1; pag <= f.max; pag++) {
        try {
          const url = `${f.base}?key=${encodeURIComponent(coto.key)}&page=${pag}&num_results_per_page=${coto.porPagina}`;
          const res = await cotoPagina(url);
          if (!res.length) break;
          if (!muestra) { muestra = true; log("Coto muestra: " + JSON.stringify(res[0]).slice(0, 450)); }
          for (const it of res) {
            const p = cotoParse(it, coto);
            if (!p) { sinDatos++; continue; }
            let c = catalogo.get(p.ean);
            if (!c) { c = { nombre: p.nombre, marca: p.marca, tiendas: {}, grupos: new Set() }; catalogo.set(p.ean, c); }
            c.tiendas[tc[0].id] = { precio: p.precio, cartel: p.cartel };
            c.grupos.add(tc[0].grupo || "coto");
            nCoto++;
          }
        } catch (e) {
          log(`FALLÓ Coto ${f.etiqueta} -> ${e.message}`);
          fallos++;
          break;
        }
        await pausa(1200);
      }
    }
    log(`Catálogo Coto: ${nCoto} productos con código de barras y precio (${sinDatos} sin esos datos)`);
  }
}
const comparables = [...catalogo.entries()].filter(([, c]) => c.grupos.size >= 2);
log(`Productos en 2 o más grupos de tiendas (comparables): ${comparables.length}`);

if (comparables.length > 0) {
  let ids = await mapaEan();
  const nuevos = comparables.filter(([ean]) => !ids.has(ean));
  for (let i = 0; i < nuevos.length; i += 300) {
    const lote = nuevos.slice(i, i + 300).map(([ean, c]) => ({ ean, nombre: c.nombre, marca: c.marca }));
    const { error } = await sb.from("productos").upsert(lote, { onConflict: "ean", ignoreDuplicates: true });
    if (error) { log("FALLÓ crear productos -> " + error.message); fallos++; break; }
  }
  ids = await mapaEan();
  log(`Productos nuevos creados: ${nuevos.length}`);

  const filas = [];
  for (const [ean, c] of comparables) {
    const pid = ids.get(ean);
    if (!pid) continue;
    for (const [tid, v] of Object.entries(c.tiendas)) {
      filas.push({ producto_id: pid, tienda_id: tid, precio: v.precio, precio_cartel: v.cartel, fuente: "automatica" });
    }
  }
  for (let i = 0; i < filas.length; i += 500) {
    const { error } = await sb.from("precios").insert(filas.slice(i, i + 500));
    if (error) { log("FALLÓ guardar precios -> " + error.message); fallos++; }
    else ok += Math.min(500, filas.length - i);
  }
  log(`Precios enviados: ${filas.length} (los repetidos de los últimos 7 días se descartan solos)`);
}

// 2) Productos cargados a mano, sin código de barras: búsqueda por nombre
const { data: sinEan, error: eP } = await sb.from("productos").select("id,nombre").is("ean", null);
if (eP) throw new Error("Leer productos sin EAN: " + eP.message);
for (const prod of sinEan) {
  for (const t of tvtex) {
    const etiqueta = `${prod.nombre} @ ${t.nombre}`;
    try {
      await guardar(prod.id, t.id, await vtexPrecio(t.dominio, prod), etiqueta);
    } catch (e) {
      log(`FALLÓ ${etiqueta} -> ${e.message}`);
      fallos++;
    }
    await pausa(1500);
  }
}

// 3) Páginas sueltas (tabla "fuentes")
const { data: fuentes, error: eF } = await sb.from("fuentes").select("*");
if (eF) throw new Error("Leer fuentes: " + eF.message);
for (const f of fuentes) {
  try {
    const d = f.tipo === "ml_item" ? await mlPrecio(f.referencia) : await paginaPrecio(f.referencia);
    if (!(d.precio > 0)) throw new Error("Precio inválido");
    await guardar(f.producto_id, f.tienda_id, d, f.referencia);
  } catch (e) {
    log(`FALLÓ ${f.referencia} -> ${e.message}`);
    fallos++;
  }
  await pausa(2000);
}

if (marcas.length) {
  const { error } = await sb.from("marcas_buscadas").upsert(
    marcas.map((marca) => ({ marca, ultima: new Date().toISOString() })),
    { onConflict: "marca" }
  );
  if (error) log("FALLÓ guardar marcas -> " + error.message);
}
log(`Listo: ${ok} guardados, ${fallos} con error.`);
try {
  const filasLog = registro.slice(-400).map((linea) => ({ linea: linea.slice(0, 500) }));
  if (filasLog.length) await sb.from("log_colector").insert(filasLog);
} catch { /* el registro es opcional */ }
if (ok === 0 && fallos > 0) process.exit(1);
