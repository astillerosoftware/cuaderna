// Servidor de Cuaderna (Azure Functions, Node 20+).
// - Registra a cada persona que entra y deja que el administrador la autorice o la bloquee.
// - Hace de puente con Azure OpenAI y Azure Speech: las claves viven aquí, nunca en el móvil.
// - Recoge las sugerencias que se envían desde la app.
// - Guarda el estado de las notas pasadas (solo un código y horas, sin texto ni nombres) y lo borra a los 90 días.
// - Cuenta, de forma anónima (solo totales por día), cómo se difunde Cuaderna: notas pasadas, abiertas, instalaciones…
// Ajustes de la Function App: ADMIN_EMAIL, AOAI_ENDPOINT, AOAI_CLAVE, AOAI_DESPLIEGUE,
// SPEECH_CLAVE, SPEECH_REGION, ORIGENES (opcional), MAX_IA_DIA (opcional), MAX_VOZ_MIN_DIA (opcional),
// PLUS_EXIGIDO (1 = cobrar Plus), LIMITES_DIARIOS (0 = sin límites diarios mientras no se cobre Plus), AUTORIZAR_A_MANO (1 = las personas nuevas esperan a que el administrador las autorice), LIMITE_IA_FUNDADOR / LIMITE_VOZ_FUNDADOR / LIMITE_IA_BASICO / LIMITE_VOZ_BASICO (opcionales, por día),
// GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET (para entrar con Google: el secreto solo vive aquí),
// GOOGLE_PLAY_CUENTA (JSON de la cuenta de servicio con acceso a Play Console, tal cual o en base64: comprueba los pagos de Plus).
const { app } = require("@azure/functions");
const { TableClient } = require("@azure/data-tables");
const crypto = require("crypto");
// «CU-7K4M»: sin 0/O, 1/I/L para que no se confundan al escribirlo en el concepto del Bizum
const LETRAS_CODIGO = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const codigoBizum = () => "CU-" + Array.from(crypto.randomBytes(4), b => LETRAS_CODIGO[b % LETRAS_CODIGO.length]).join("");
const dns = require("dns").promises, net = require("net");
// direcciones a las que el servidor nunca debe conectarse en nombre de un usuario (red interna, loopback, metadatos…)
const PRIVADAS = new net.BlockList();
for (const [r, b] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) PRIVADAS.addSubnet(r, b, "ipv4");
for (const [r, b] of [["::", 127], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) PRIVADAS.addSubnet(r, b, "ipv6");
function ipPrivada(ip){
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); if (m) ip = m[1];
  return PRIVADAS.check(ip, net.isIP(ip) === 6 ? "ipv6" : "ipv4");
}
async function urlPublica(u){
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, {all: true}).catch(() => [])).map(x => x.address);
  return ips.length > 0 && !ips.some(ipPrivada);
}
// Descarga una página conectándose SOLO a direcciones públicas: la comprobación se hace en el mismo momento de conectar
// (no antes), así un dominio que cambie de IP entre la comprobación y la descarga no puede colar la red interna.
const https = require("https"), http = require("http");
function buscarPublica(host, opts, cb){
  dns.lookup(host, {all: true}).then(l => {
    const ok = l.filter(x => !ipPrivada(x.address));
    if (!l.length || ok.length !== l.length) return cb(Object.assign(new Error("Dirección no permitida"), {code: "PRIVADA"}));
    if (opts && opts.all) cb(null, ok); else cb(null, ok[0].address, ok[0].family);
  }, cb);
}
function traerPagina(u, {signal, max = 400000} = {}){
  return new Promise((res, rej) => {
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(u, {lookup: buscarPublica, signal, headers: {"User-Agent": "Mozilla/5.0 (compatible; CuadernaBot/1.0)", "Accept-Language": "es-ES,es;q=0.9", "Accept": "text/html,*/*;q=0.5"}}, r => {
      const status = r.statusCode, cabeceras = {get: k => { const v = r.headers[k.toLowerCase()]; return Array.isArray(v) ? v[0] : v || null; }};
      if ([301, 302, 303, 307, 308].includes(status) || !/html|text/.test(r.headers["content-type"] || "")){ r.destroy(); return res({status, headers: cabeceras, texto: ""}); }
      const trozos = []; let n = 0;
      r.on("data", c => { trozos.push(c); n += c.length; if (n >= max) r.destroy(); });
      const fin = () => res({status, headers: cabeceras, texto: Buffer.concat(trozos).subarray(0, max).toString("utf8")});
      r.on("end", fin); r.on("close", fin); r.on("error", fin);
    });
    req.on("error", rej);
  });
}
// lee como mucho «max» bytes del cuerpo, sin cargar en memoria páginas enormes
async function leerTexto(r, max){
  const lector = r.body?.getReader?.(); if (!lector) return (await r.text()).slice(0, max);
  const trozos = []; let n = 0;
  while (n < max){ const {done, value} = await lector.read(); if (done) break; trozos.push(value); n += value.length; }
  try { await lector.cancel(); } catch(e){}
  return Buffer.concat(trozos.map(x => Buffer.from(x))).subarray(0, max).toString("utf8");
}

const CLIENT_ID = process.env.CLIENT_ID || "3dc57230-4cdb-4e60-bb83-2def7cd5441f";
const EMISOR = "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0";   // cuentas personales de Microsoft
// uno o varios correos de administrador, separados por comas (p. ej. tu cuenta de Microsoft y tu Gmail)
const ADMINS = (process.env.ADMIN_EMAIL || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const ADMIN = ADMINS[0] || "";
// Opcional y más seguro: ADMIN_IDS con los identificadores fijos de las cuentas (no cambian aunque cambie el correo).
// Si está puesto, para ser administrador hacen falta el correo Y el identificador.
const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
const esAdminEmail = email => !!email && ADMINS.includes(String(email).toLowerCase());
const esAdmin = (email, id) => esAdminEmail(email) && (!ADMIN_IDS.length || id === undefined || ADMIN_IDS.includes(id));
// la dirección nueva y la antigua (que redirige) siempre valen, aunque en Azure haya otra lista
const lista = (env, base) => [...new Set([...(env || "").split(","), ...base].map(s => s.trim()).filter(Boolean))];
const ORIGENES = lista(process.env.ORIGENES, ["https://cuaderna.astillerosoftware.es", "https://astillerosoftware.es", "https://www.astillerosoftware.es", "https://jamormar.github.io"]);
const MAX_IA = +process.env.MAX_IA_DIA || 300;
const G_CLIENT = (process.env.GOOGLE_CLIENT_ID || "520507807981-ulvru7sh3ippbc510m1eo1ji532ptb8c.apps.googleusercontent.com").trim();
// el secreto puede venir solo o dentro del JSON que descarga Google ({"web":{"client_secret":…}}): se acepta de las dos formas
const G_SECRETO = (() => { let v = (process.env.GOOGLE_CLIENT_SECRET || "").trim().replace(/^["']|["']$/g, "");
  if (v.includes("client_secret")){ const m = v.match(/"client_secret"\s*:\s*"([^"]+)"/); if (m) return m[1].trim(); }
  if (v.startsWith("{")){ try { const j = JSON.parse(v); v = (j.web || j.installed || j).client_secret || ""; } catch(e){ const m = v.match(/"client_secret"\s*:\s*"([^"]+)"/); v = m ? m[1] : ""; } }
  return v.trim(); })();
const G_REDIRECCIONES = lista(process.env.GOOGLE_REDIRECTS, ["https://cuaderna.astillerosoftware.es/", "https://cuaderna.astillerosoftware.es/google.html", "https://jamormar.github.io/chispa/", "https://jamormar.github.io/chispa/google.html"]);
const MAX_VOZ = +process.env.MAX_VOZ_MIN_DIA || 60;
const hayIA = () => !!(process.env.AOAI_ENDPOINT && process.env.AOAI_CLAVE);
const hayVoz = () => !!(process.env.SPEECH_CLAVE && process.env.SPEECH_REGION);
const HABLA = new Map();   // frases ya leídas (las preguntas del dictado guiado), para no pedirlas cada vez

// ---------- Cuaderna Plus con Google Play ----------
const PAQUETE = "es.astillerosoftware.cuaderna", PRODUCTO_PLUS = "cuaderna_plus";
const RX_TOKEN_PLAY = /^[A-Za-z0-9._-]{20,700}$/;
const ESTADOS_VALIDOS = ["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"];   // cancelada = pagada hasta su fecha
// La llave de la cuenta de servicio (JSON) se acepta pegada tal cual, en base64, entre comillas o con saltos de línea de más.
// Si no vale, estadoCuentaPlay() dice por qué (solo lo ve el administrador; nunca el contenido de la llave).
function leerCuentaPlay(){
  let v = (process.env.GOOGLE_PLAY_CUENTA || "").replace(/^\uFEFF/, "").trim();
  if (!v) return {motivo: "Falta la variable GOOGLE_PLAY_CUENTA en Azure (o la Function App no se ha reiniciado)"};
  if (/^["'].*["']$/s.test(v)) v = v.slice(1, -1).trim();
  if (!v.startsWith("{")){ try { const d = Buffer.from(v, "base64").toString("utf8").trim(); if (d.startsWith("{")) v = d; } catch(e){} }
  if (!v.startsWith("{")) return {motivo: "GOOGLE_PLAY_CUENTA no empieza por «{»: no parece el contenido del archivo JSON"};
  let j = null;
  for (const t of [v, v.replace(/\r?\n/g, "\\n"), v.replace(/\r?\n/g, "")]){ try { j = JSON.parse(t); break; } catch(e){} }
  if (!j) return {motivo: "GOOGLE_PLAY_CUENTA no es un JSON válido (¿se pegó cortado?)"};
  if (j.private_key) j.private_key = String(j.private_key).replace(/\\n/g, "\n");
  if (!j.client_email || !j.private_key) return {motivo: "Al JSON de GOOGLE_PLAY_CUENTA le falta client_email o private_key"};
  if (!/BEGIN PRIVATE KEY/.test(j.private_key)) return {motivo: "La private_key de GOOGLE_PLAY_CUENTA está incompleta"};
  return {cuenta: j, motivo: "ok"};
}
const cuentaPlay = () => leerCuentaPlay().cuenta || null;
// identificador anónimo de cada cuenta para Google Play (sin nombre ni correo): así se sabe de quién es cada pago
const cuentaAnonima = id => crypto.createHash("sha256").update("cuaderna-plus:" + id).digest("hex").slice(0, 40);
let accesoPlayCache = null;
async function accesoPlay(){
  if (accesoPlayCache && accesoPlayCache.hasta > Date.now() + 60e3) return accesoPlayCache.t;
  const c = cuentaPlay(); if (!c) throw new Error("Falta GOOGLE_PLAY_CUENTA");
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url"), ahora = Math.floor(Date.now() / 1000);
  const firmado = b64({alg: "RS256", typ: "JWT"}) + "." + b64({iss: c.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: ahora, exp: ahora + 3600});
  const jwt = firmado + "." + crypto.createSign("RSA-SHA256").update(firmado).sign(c.private_key, "base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {method: "POST", headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt}), signal: AbortSignal.timeout(15000)});
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("Google no acepta la cuenta de servicio de Play");
  accesoPlayCache = {t: j.access_token, hasta: Date.now() + (j.expires_in || 3600) * 1000};
  return j.access_token;
}
const API_PLAY = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PAQUETE}/purchases`;
// Pregunta a Google Play por la suscripción («token», o la última guardada) y actualiza la cuenta. Devuelve {ok} o {error, codigo}.
async function revisarPlus(u, token){
  token = token || u.plusToken; if (!token) return {error: "Sin suscripción"};
  const acceso = await accesoPlay();
  const r = await fetch(`${API_PLAY}/subscriptionsv2/tokens/${encodeURIComponent(token)}`, {headers: {Authorization: "Bearer " + acceso}, signal: AbortSignal.timeout(15000)});
  const t = await tabla("usuarios"), ahora = new Date().toISOString();
  if (r.status === 404 || r.status === 410 || r.status === 400){
    if (token === u.plusToken){ u.plusHasta = ""; u.plusRevisado = ahora; await t.updateEntity({partitionKey: "u", rowKey: u.rowKey, plusHasta: "", plusRevisado: ahora}, "Merge"); }
    return {error: "Google Play no reconoce esta suscripción", codigo: 400};
  }
  if (!r.ok) return {error: `Google Play no contesta (${r.status}). Inténtalo en un rato`, codigo: 502};
  const s = await r.json();
  const item = (s.lineItems || []).find(x => x.productId === PRODUCTO_PLUS);
  if (!item) return {error: "Esa suscripción no es de Cuaderna Plus", codigo: 400};
  const dueno = s.externalAccountIdentifiers?.obfuscatedExternalAccountId;
  if (dueno && dueno !== cuentaAnonima(u.rowKey)) return {error: "Esta suscripción se contrató con otra cuenta de Cuaderna", codigo: 409};
  const vale = ESTADOS_VALIDOS.includes(s.subscriptionState) && Date.parse(item.expiryTime) > Date.now();
  // Google devuelve el dinero si no se confirma la compra en 3 días: se confirma aquí, una vez comprobada
  if (s.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING" && s.subscriptionState === "SUBSCRIPTION_STATE_ACTIVE"){
    await fetch(`${API_PLAY}/subscriptions/${PRODUCTO_PLUS}/tokens/${encodeURIComponent(token)}:acknowledge`, {method: "POST", headers: {Authorization: "Bearer " + acceso, "Content-Type": "application/json"}, body: "{}", signal: AbortSignal.timeout(15000)}).catch(() => null);
  }
  Object.assign(u, {plusManual: false, plusToken: token, plusHasta: vale ? item.expiryTime : "", plusBase: item.offerDetails?.basePlanId || "", plusRenueva: !!item.autoRenewingPlan?.autoRenewEnabled, plusRevisado: ahora, plusPrueba: !!s.testPurchase});
  await t.updateEntity({partitionKey: "u", rowKey: u.rowKey, plusManual: false, plusToken: u.plusToken, plusHasta: u.plusHasta, plusBase: u.plusBase, plusRenueva: u.plusRenueva, plusRevisado: ahora, plusPrueba: u.plusPrueba}, "Merge");
  return vale ? {ok: true} : {error: s.subscriptionState === "SUBSCRIPTION_STATE_PENDING" ? "El pago está pendiente en Google Play: en cuanto se complete tendrás Plus" : "La suscripción ya no está activa", codigo: 402};
}

// ---------- tablas ----------
const tablas = {};
async function tabla(nombre){
  if (!tablas[nombre]){
    const t = TableClient.fromConnectionString(process.env.AzureWebJobsStorage, nombre);
    try { await t.createTable(); } catch(e){}
    tablas[nombre] = t;
  }
  return tablas[nombre];
}
async function leer(t, p, r){ try { return await t.getEntity(p, r); } catch(e){ if (e.statusCode === 404) return null; throw e; } }

// ---------- identidad: el id_token de Microsoft que ya tiene la app ----------
let jwks = null, jwksT = 0, ultimaRecarga = 0;
async function clavesMS(forzar){
  if (forzar || !jwks || Date.now() - jwksT > 6 * 3600e3){
    const r = await fetch("https://login.microsoftonline.com/consumers/discovery/v2.0/keys");
    jwks = (await r.json()).keys || []; jwksT = Date.now();
  }
  return jwks;
}
let jwksG = null, jwksGT = 0;
async function clavesGoogle(forzar){
  if (forzar || !jwksG || Date.now() - jwksGT > 6 * 3600e3){
    const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    jwksG = (await r.json()).keys || []; jwksGT = Date.now();
  }
  return jwksG;
}
const b64 = s => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
class NoAutorizado extends Error {}
// Llave del portal interno de Astillero (portal.astillerosoftware.es): le deja usar SOLO las rutas admin/*.
// Se configura en Azure como PORTAL_TOKEN (32 caracteres o más); sin ella, el portal no tiene acceso.
const PORTAL_TOKEN = (process.env.PORTAL_TOKEN || "").trim();
function esPortal(h){
  if (PORTAL_TOKEN.length < 32 || !h.startsWith("Portal ")) return false;
  const a = crypto.createHash("sha256").update(h.slice(7).trim()).digest(), b = crypto.createHash("sha256").update(PORTAL_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}
async function quienEs(request){
  const h = request.headers.get("authorization") || "";
  if (h.startsWith("Portal ")){
    if (!esPortal(h)) throw new NoAutorizado("Llave del portal no válida");
    return { id: "portal", email: "", nombre: "Portal Astillero", portal: true };
  }
  const tok = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const partes = tok.split(".");
  if (partes.length !== 3) throw new NoAutorizado("Falta la identificación");
  const [h64, p64, f64] = partes;
  const cab = JSON.parse(b64(h64).toString()), dat = JSON.parse(b64(p64).toString());
  if (cab.alg !== "RS256") throw new NoAutorizado("Firma no válida");
  const google = dat.iss === "https://accounts.google.com" || dat.iss === "accounts.google.com";
  const claves = google ? clavesGoogle : clavesMS;
  let k = (await claves()).find(x => x.kid === cab.kid);
  if (!k && Date.now() - ultimaRecarga > 60000){ ultimaRecarga = Date.now(); k = (await claves(true)).find(x => x.kid === cab.kid); }   // una firma desconocida no obliga a descargar claves en cada petición
  if (!k) throw new NoAutorizado("Firma desconocida");
  const ok = crypto.verify("RSA-SHA256", Buffer.from(h64 + "." + p64), crypto.createPublicKey({key: k, format: "jwk"}), b64(f64));
  if (!ok) throw new NoAutorizado("Firma no válida");
  if (google){
    if (!G_CLIENT || dat.aud !== G_CLIENT) throw new NoAutorizado("Identificación de otra aplicación");
    if (dat.exp * 1000 < Date.now() - 60e3) throw new NoAutorizado("Identificación caducada");
    if (dat.email && dat.email_verified !== true && dat.email_verified !== "true") throw new NoAutorizado("Correo de Google sin verificar");
    return { id: "g-" + dat.sub, email: String(dat.email || "").toLowerCase(), nombre: dat.name || "", proveedor: "google" };
  }
  if (dat.aud !== CLIENT_ID || dat.iss !== EMISOR) throw new NoAutorizado("Identificación de otra aplicación");
  if (dat.exp * 1000 < Date.now() - 60e3) throw new NoAutorizado("Identificación caducada");
  return { id: dat.oid || dat.sub, email: String(dat.email || dat.preferred_username || "").toLowerCase(), nombre: dat.name || "" };
}

// ---------- utilidades HTTP ----------
function cors(request){
  const o = request.headers.get("origin") || "";
  const h = {"Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "86400", "Vary": "Origin"};
  if (ORIGENES.includes(o) || (process.env.PERMITIR_LOCALHOST === "1" && /^https?:\/\/localhost(:\d+)?$/.test(o))) h["Access-Control-Allow-Origin"] = o;
  return h;
}
// nada de lo que devuelve la API debe guardarse en cachés intermedias ni interpretarse como otra cosa que JSON
const SEGURIDAD = {"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"};
const json = (request, cuerpo, status = 200, extra = {}) => ({status, headers: {...cors(request), ...SEGURIDAD, "Content-Type": "application/json", ...extra}, body: JSON.stringify(cuerpo)});
const hoy = () => new Date().toISOString().slice(0, 10);

// mensajes del equipo que aún no han llegado a este usuario (solo los activos y que van para él)
const paraMi = (m, u) => !m.para || m.para === "todos" || m.para.split(",").includes(String(u.email || "").toLowerCase());
async function mensajesPara(u){
  try {
    const tm = await tabla("mensajes"), te = await tabla("entregas"), l = [];
    for await (const m of tm.listEntities()){
      if (m.activo === false || !paraMi(m, u) || await leer(te, m.rowKey, u.rowKey)) continue;
      l.push({id: m.rowKey, titulo: m.titulo, texto: m.texto, ambito: m.ambito || "personal", creado: m.creado});
    }
    return l.sort((a, b) => a.id.localeCompare(b.id)).slice(0, 5);
  } catch(e){ return []; }
}
async function usuarioDe(yo){
  const t = await tabla("usuarios");
  let u = await leer(t, "u", yo.id);
  const ahora = new Date().toISOString();
  if (!u){
    u = {partitionKey: "u", rowKey: yo.id, email: yo.email, nombre: yo.nombre, estado: esAdmin(yo.email, yo.id) || !AUTORIZAR_A_MANO ? "autorizado" : "pendiente", creado: ahora, ultimo: ahora, iaTotal: 0, vozSegTotal: 0};
    await t.createEntity(u);
  } else if (Date.now() - new Date(u.ultimo).getTime() > 10 * 60e3 || u.email !== yo.email || (yo.nombre && u.nombre !== yo.nombre)){
    u.ultimo = ahora; u.email = yo.email; if (yo.nombre) u.nombre = yo.nombre;
    if (esAdmin(yo.email, yo.id) || (!AUTORIZAR_A_MANO && u.estado === "pendiente")) u.estado = "autorizado";
    await t.updateEntity(u, "Merge");
  }
  return u;
}
// Planes: «basico» (gratis), «plus» (de pago) y «fundador» (quienes probaron Cuaderna: todo gratis de por vida, con IA y voz limitadas al día).
// Los límites diarios de IA y voz se aplican desde el lanzamiento, aunque Plus aún no se cobre (LIMITES_DIARIOS=0 los quita).
// Las personas nuevas quedan autorizadas solas, con esos límites; el administrador puede bloquear a quien abuse.
const LIMITES_ON = () => process.env.LIMITES_DIARIOS !== "0" || process.env.PLUS_EXIGIDO === "1";
const AUTORIZAR_A_MANO = process.env.AUTORIZAR_A_MANO === "1";
const PLANES = ["basico", "plus", "fundador"];
// Plus pagado en Google Play: plusHasta guarda hasta cuándo está pagado (el plan de base, p. ej. «fundador», no se toca)
const plusPagado = u => !!u.plusHasta && Date.parse(u.plusHasta) > Date.now();
const planDe = (u, yo) => esAdmin(yo.email, yo.id) || plusPagado(u) ? "plus" : PLANES.includes(u.plan) ? u.plan : "basico";
function limites(u, yo){
  const plan = planDe(u, yo);
  if (plan === "plus" || !LIMITES_ON()) return {ia: MAX_IA, voz: MAX_VOZ};
  if (plan === "fundador") return {ia: +process.env.LIMITE_IA_FUNDADOR || 30, voz: +process.env.LIMITE_VOZ_FUNDADOR || 15};
  return {ia: +process.env.LIMITE_IA_BASICO || 10, voz: +process.env.LIMITE_VOZ_BASICO || 5};
}
async function contar(u, campo, cantidad){
  const t = await tabla("usuarios");
  const dia = hoy(); const c = {partitionKey: "u", rowKey: u.rowKey};
  if (u.dia !== dia){ u.dia = dia; u.iaHoy = 0; u.vozSegHoy = 0; }
  if (campo === "ia"){ u.iaHoy = (u.iaHoy || 0) + cantidad; u.iaTotal = (u.iaTotal || 0) + cantidad; Object.assign(c, {dia, iaHoy: u.iaHoy, iaTotal: u.iaTotal, vozSegHoy: u.vozSegHoy || 0}); }
  else { u.vozSegHoy = (u.vozSegHoy || 0) + cantidad; u.vozSegTotal = (u.vozSegTotal || 0) + cantidad; Object.assign(c, {dia, vozSegHoy: u.vozSegHoy, vozSegTotal: u.vozSegTotal, iaHoy: u.iaHoy || 0}); }
  try { await t.updateEntity(c, "Merge"); } catch(e){}
}

// ---------- rutas ----------
const rutas = {
  async "POST registro"(request, yo){
    const u = await usuarioDe(yo);
    // si el Plus pagado ha llegado a su fecha, se pregunta a Google Play si se ha renovado (como mucho cada 6 horas)
    // Se vuelve a preguntar a Google cada 6 h aunque esté pagada: así se notan los reembolsos, las cancelaciones y las renovaciones
    // (Google no avisa por sí solo mientras no haya notificaciones en tiempo real)
    if (u.plusToken && !u.plusManual && Date.now() - Date.parse(u.plusRevisado || 0) > 6 * 3600e3) await revisarPlus(u).catch(() => null);
    // Cuaderna Plus: PLUS_EXIGIDO=1 en la Function App activa el cobro; mientras no, todo el mundo tiene las funciones Plus
    const lim = limites(u, yo), esHoy = u.dia === hoy();
    return {estado: u.estado, admin: esAdmin(yo.email, yo.id), ia: hayIA(), voz: hayVoz(), plan: planDe(u, yo), plusExigido: process.env.PLUS_EXIGIDO === "1", limitesActivos: planDe(u, yo) !== "plus" && LIMITES_ON(),
      fundador: u.plan === "fundador", plusPlay: !!cuentaPlay(), ...(esAdmin(yo.email, yo.id) ? {plusPlayMotivo: leerCuentaPlay().motivo} : {}), cuentaPlay: cuentaAnonima(u.rowKey), plusHasta: plusPagado(u) ? u.plusHasta : "", plusRenueva: !!u.plusRenueva, plusBase: u.plusBase || "", plusManual: !!u.plusManual && plusPagado(u),
      plusPedido: u.plusPedido && !plusPagado(u) ? {plan: u.plusPedido, fecha: u.plusPedidoFecha || "", codigo: u.plusPedidoCodigo || ""} : null,
      codigoBizum: u.plusManual ? u.plusPedidoCodigo || "" : "",
      uso: {ia: esHoy ? u.iaHoy || 0 : 0, iaMax: lim.ia, vozMin: Math.round((esHoy ? u.vozSegHoy || 0 : 0) / 60), vozMax: lim.voz},
      mensajes: u.estado === "autorizado" ? await mensajesPara(u) : []};
  },
  // la app avisa de que el mensaje ya es una nota en su Cuaderna («recibida»), de cuándo la abre («leida») y de cuándo la marca como hecha («hecha»)
  // Cuaderna Plus: la app manda el justificante de Google Play y aquí se comprueba con Google antes de dar Plus
  // Pedir Plus por Bizum (iPhone y ordenador, solo España): queda apuntado y Astillero lo activa desde el portal al cobrar
  async "POST plus/pedir"(request, yo){
    let e = {}; try { e = JSON.parse((await request.text()).slice(0, 500)); } catch(err){}
    if (!["mensual", "anual"].includes(e.plan)) return [{error: "Plan no válido"}, 400];
    const u = await usuarioDe(yo);
    if (u.estado !== "autorizado") return [{error: "Tu cuenta no está activa"}, 403];
    if (plusPagado(u)) return [{error: `Ya tienes Plus hasta el ${String(u.plusHasta).slice(0, 10)}`}, 409];
    // Código corto para el concepto del Bizum: así se sabe de quién es el pago sin pedir teléfono ni nombre.
    // Es el mismo para siempre (también al renovar): se conserva aunque se active o se quite Plus.
    const codigo = /^CU-[A-Z2-9]{4}$/.test(u.plusPedidoCodigo || "") ? u.plusPedidoCodigo : codigoBizum();
    const t = await tabla("usuarios"), ahora = new Date().toISOString();
    await t.updateEntity({partitionKey: "u", rowKey: u.rowKey, plusPedido: e.plan, plusPedidoFecha: ahora, plusPedidoCodigo: codigo}, "Merge");
    return {ok: true, plusPedido: {plan: e.plan, fecha: ahora, codigo}};
  },
  async "POST plus/verificar"(request, yo){
    let e = {}; try { e = JSON.parse((await request.text()).slice(0, 2000)); } catch(err){}
    const token = String(e.token || "");
    if (!RX_TOKEN_PLAY.test(token)) return [{error: "Justificante no válido"}, 400];
    if (!cuentaPlay()) return [{error: "Plus todavía no se puede comprobar. Inténtalo más tarde"}, 503];
    const u = await usuarioDe(yo);
    // un justificante solo vale para una cuenta de Cuaderna
    const tc = await tabla("compras"), clave = crypto.createHash("sha256").update(token).digest("hex").slice(0, 60), previo = await leer(tc, "t", clave);
    if (previo && previo.usuario !== u.rowKey) return [{error: "Esta suscripción ya está unida a otra cuenta de Cuaderna"}, 409];
    const r = await revisarPlus(u, token);
    if (r.error) return [{error: r.error}, r.codigo || 400];
    if (!previo) await tc.upsertEntity({partitionKey: "t", rowKey: clave, usuario: u.rowKey, creado: new Date().toISOString()});
    return {plan: planDe(u, yo), plusHasta: plusPagado(u) ? u.plusHasta : "", plusRenueva: !!u.plusRenueva, plusBase: u.plusBase || ""};
  },
  async "POST mensaje/estado"(request, yo){
    let e = {}; try { e = JSON.parse((await request.text()).slice(0, 600)); } catch(err){}
    const id = String(e.id || "");
    if (!/^[0-9a-z]{10,40}$/.test(id) || !["recibida", "leida", "hecha"].includes(e.e)) return [{error: "No válido"}, 400];
    const u = await usuarioDe(yo), m = await leer(await tabla("mensajes"), "m", id);
    if (!m || !paraMi(m, u)) return [{error: "No existe"}, 404];
    const t = await tabla("entregas"), prev = await leer(t, id, u.rowKey) || {}, ahora = new Date().toISOString();
    const ent = {partitionKey: id, rowKey: u.rowKey, email: u.email || "", nombre: u.nombre || "", recibida: prev.recibida || ahora};
    if (e.e !== "recibida") ent.leida = prev.leida || ahora;
    if (e.e === "hecha") ent.hecha = prev.hecha || ahora;
    await t.upsertEntity(ent, "Merge");
    return {ok: true};
  },

  // ---------- mensajes del equipo: llegan como una nota a la Cuaderna de cada usuario ----------
  async "GET admin/mensajes"(request, yo){
    soloAdmin(yo);
    const tm = await tabla("mensajes"), te = await tabla("entregas"), tu = await tabla("usuarios"), usuarios = [];
    for await (const x of tu.listEntities()) if (x.estado === "autorizado") usuarios.push(x);
    const lista = [];
    for await (const m of tm.listEntities()){
      const entregas = [];
      for await (const x of te.listEntities({queryOptions: {filter: `PartitionKey eq '${m.rowKey}'`}})) entregas.push({id: x.rowKey, email: x.email, nombre: x.nombre, recibida: x.recibida || null, leida: x.leida || null, hecha: x.hecha || null});
      const destino = usuarios.filter(u => paraMi(m, u));
      const pendientes = destino.filter(u => !entregas.some(x => x.id === u.rowKey)).map(u => ({id: u.rowKey, email: u.email, nombre: u.nombre, ultimo: u.ultimo || null}));
      lista.push({id: m.rowKey, titulo: m.titulo, texto: m.texto, ambito: m.ambito || "personal", para: m.para || "todos", activo: m.activo !== false, creado: m.creado,
        destinatarios: destino.length, recibidas: entregas.length, leidas: entregas.filter(x => x.leida).length, hechas: entregas.filter(x => x.hecha).length, entregas, pendientes});
    }
    lista.sort((a, b) => b.id.localeCompare(a.id));
    return {mensajes: lista};
  },
  // crear: {titulo, texto, ambito?, para?}  ·  pausar o reanudar: {id, activo}  ·  borrar: {id, borrar: true}
  // «para» es "todos" o una lista de correos separados por comas
  async "POST admin/mensaje"(request, yo){
    soloAdmin(yo);
    const e = await request.json(), t = await tabla("mensajes");
    if (e.id){
      const id = String(e.id); if (!await leer(t, "m", id)) return [{error: "No existe"}, 404];
      if (e.borrar){ await t.deleteEntity("m", id); return {ok: true}; }
      await t.updateEntity({partitionKey: "m", rowKey: id, activo: !!e.activo}, "Merge");
      return {ok: true};
    }
    const titulo = String(e.titulo || "").trim().slice(0, 140), texto = String(e.texto || "").trim().slice(0, 6000);
    if (!titulo || !texto) return [{error: "Faltan el título o el texto"}, 400];
    let para = String(e.para || "todos").trim().toLowerCase();
    if (para !== "todos"){
      const l = para.split(/[\s,;]+/).filter(x => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(x));
      if (!l.length) return [{error: "Destinatarios no válidos"}, 400];
      para = l.join(",");
    }
    const id = new Date().toISOString().replace(/[-:.TZ]/g, "") + crypto.randomBytes(3).toString("hex");
    await t.createEntity({partitionKey: "m", rowKey: id, titulo, texto, ambito: e.ambito === "trabajo" ? "trabajo" : "personal", para, activo: true, creado: new Date().toISOString()});
    return {ok: true, id};
  },

  async "POST ia"(request, yo){
    const u = await usuarioDe(yo);
    if (u.estado !== "autorizado") return [{error: "Tu acceso aún no está autorizado"}, 403];
    if (!hayIA()) return [{error: "La IA no está configurada en el servidor"}, 503];
    if (u.dia === hoy() && (u.iaHoy || 0) >= limites(u, yo).ia) return [{error: "Has llegado al límite de IA de hoy", limite: "ia", plan: planDe(u, yo)}, 429];
    const bruto = await request.text();
    // Las fotos (tarjetas, documentos escaneados) van dentro como imágenes: se limita el total y, aparte, el texto y el número de imágenes
    if (bruto.length > 12 * 1024 * 1024) return [{error: "Demasiado contenido para la IA de una vez"}, 413];
    let e; try { e = JSON.parse(bruto); } catch(err){ return [{error: "Petición no válida"}, 400]; }
    if (!Array.isArray(e.messages)) return [{error: "Petición no válida"}, 400];
    let letras = 0, imagenes = 0;
    for (const m of e.messages){
      const partes = typeof m?.content === "string" ? [{type: "text", text: m.content}] : Array.isArray(m?.content) ? m.content : [];
      for (const pt of partes){ if (pt?.type === "image_url") imagenes++; else letras += String(pt?.text || "").length; }
    }
    if (letras > 400000) return [{error: "Demasiado texto para la IA de una vez"}, 413];
    if (imagenes > 12) return [{error: "Demasiadas imágenes para la IA de una vez"}, 413];
    await contar(u, "ia", 1);   // se descuenta antes de llamar, para que muchas peticiones a la vez no se salten el límite
    let base = process.env.AOAI_ENDPOINT.trim(); try { base = new URL(base).origin; } catch(err){}
    const url = `${base}/openai/deployments/${encodeURIComponent(process.env.AOAI_DESPLIEGUE || "gpt-4.1-mini")}/chat/completions?api-version=2024-10-21`;
    const cuerpo = {messages: e.messages, temperature: e.temperature ?? 0.2, max_tokens: Math.min(+e.max_tokens || 900, 4000), ...(e.response_format ? {response_format: e.response_format} : {})};
    const r = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json", "api-key": process.env.AOAI_CLAVE.trim()}, body: JSON.stringify(cuerpo)});
    const texto = await r.text();
    const extra = {}; for (const h of ["retry-after", "retry-after-ms"]) if (r.headers.get(h)) extra[h] = r.headers.get(h);
    return {crudo: texto, status: r.status, extra};
  },

  async "POST voz"(request, yo){
    const u = await usuarioDe(yo);
    if (u.estado !== "autorizado") return [{error: "Tu acceso aún no está autorizado"}, 403];
    if (!hayVoz()) return [{error: "La voz no está configurada en el servidor"}, 503];
    if (u.dia === hoy() && (u.vozSegHoy || 0) >= limites(u, yo).voz * 60) return [{error: "Has llegado al límite de voz de hoy", limite: "voz", plan: planDe(u, yo)}, 429];
    const audio = Buffer.from(await request.arrayBuffer());
    if (audio.length > 8 * 1024 * 1024) return [{error: "Audio demasiado largo"}, 413];
    // El español de cada país (lo manda la app según el país de la persona); cualquier otra cosa, español de España
    const pedido = String(request.query?.get?.("idioma") || "");
    const idioma = /^es-(ES|MX|AR|CO|CL|PE|VE|EC|GT|CU|BO|DO|HN|PY|SV|NI|CR|PA|UY|PR|US|GQ)$/.test(pedido) ? pedido : "es-ES";
    const url = `https://${process.env.SPEECH_REGION}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${idioma}&format=simple`;
    const r = await fetch(url, {method: "POST", headers: {"Ocp-Apim-Subscription-Key": process.env.SPEECH_CLAVE, "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000", "Accept": "application/json"}, body: audio});
    const texto = await r.text();
    if (r.ok) await contar(u, "voz", Math.round(Math.max(0, audio.length - 44) / 32000));
    return {crudo: texto, status: r.status};
  },

  // Dictado guiado: lee en voz alta una pregunta corta (Azure Speech, voz neuronal en español). Devuelve el MP3 en base64.
  async "POST habla"(request, yo){
    const u = await usuarioDe(yo);
    if (u.estado !== "autorizado") return [{error: "Tu acceso aún no está autorizado"}, 403];
    if (!hayVoz()) return [{error: "La voz no está configurada en el servidor"}, 503];
    const {texto} = await request.json().catch(() => ({}));
    const t = String(texto || "").replace(/[<>&"]/g, "").trim();
    if (!t || t.length > 160) return [{error: "Texto no válido"}, 400];
    if (HABLA.has(t)) return {mp3: HABLA.get(t)};
    const ssml = `<speak version="1.0" xml:lang="es-ES"><voice name="es-ES-ElviraNeural"><prosody rate="+4%">${t}</prosody></voice></speak>`;
    const r = await fetch(`https://${process.env.SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {method: "POST",
      headers: {"Ocp-Apim-Subscription-Key": process.env.SPEECH_CLAVE, "Content-Type": "application/ssml+xml", "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3", "User-Agent": "Cuaderna"}, body: ssml});
    if (!r.ok) return [{error: `Voz (${r.status})`}, 502];
    const mp3 = Buffer.from(await r.arrayBuffer()).toString("base64");
    if (HABLA.size < 200) HABLA.set(t, mp3);
    return {mp3};
  },

  // Guarda una página web: título, descripción, imagen, texto y (si hay IA) un resumen
  async "POST web"(request, yo){
    const u = await usuarioDe(yo);
    if (u.estado !== "autorizado") return [{error: "Tu acceso aún no está autorizado"}, 403];
    const {url} = await request.json();
    let dir; try { dir = new URL(String(url)); } catch(e){ return [{error: "Dirección no válida"}, 400]; }
    if (!(await urlPublica(dir))) return [{error: "Dirección no permitida"}, 400];
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 9000);
    let html = "";
    try {
      let r, actual = dir;
      for (let salto = 0; ; salto++){   // las redirecciones se siguen a mano para comprobar cada destino
        r = await traerPagina(actual, {signal: ctl.signal});
        if (![301, 302, 303, 307, 308].includes(r.status)) break;
        if (salto >= 3) return [{error: "Demasiadas redirecciones"}, 502];
        actual = new URL(r.headers.get("location") || "", actual);
        if (!(await urlPublica(actual))) return [{error: "Dirección no permitida"}, 400];
      }
      if (!r.texto) return {titulo: "", descripcion: "", imagen: "", texto: "", resumen: ""};
      html = r.texto;
    } catch(e){ return [{error: e.code === "PRIVADA" ? "Dirección no permitida" : "No se pudo abrir la página"}, e.code === "PRIVADA" ? 400 : 502]; } finally { clearTimeout(t); }
    const ent = s => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n));
    const meta = k => ent((html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${k}["'][^>]*content=["']([^"']*)`, "i")) || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${k}["']`, "i")) || [])[1] || "").trim();
    const titulo = meta("og:title") || ent((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "").trim();
    const descripcion = meta("og:description") || meta("description");
    let imagen = meta("og:image"); try { if (imagen) imagen = new URL(imagen, dir.href).href; } catch(e){ imagen = ""; }
    const cuerpo = (html.match(/<article[\s\S]*?<\/article>/i) || html.match(/<main[\s\S]*?<\/main>/i) || html.match(/<body[\s\S]*<\/body>/i) || [html])[0];
    const texto = ent(cuerpo.replace(/<(script|style|noscript|svg|nav|footer|header|form)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ")).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, 40000);
    let resumen = "";
    if (hayIA() && texto.length > 200 && !(u.dia === hoy() && (u.iaHoy || 0) >= limites(u, yo).ia)){
      try {
        let base = process.env.AOAI_ENDPOINT.trim(); try { base = new URL(base).origin; } catch(e){}
        const r = await fetch(`${base}/openai/deployments/${encodeURIComponent(process.env.AOAI_DESPLIEGUE || "gpt-4.1-mini")}/chat/completions?api-version=2024-10-21`, {method: "POST", headers: {"Content-Type": "application/json", "api-key": process.env.AOAI_CLAVE.trim()},
          body: JSON.stringify({temperature: 0.2, max_tokens: 500, messages: [{role: "system", content: "Resume en español, en 3 a 5 viñetas breves que empiecen por «- », lo esencial de esta página web. Solo las viñetas."}, {role: "user", content: `${titulo}\n\n${texto.slice(0, 12000)}`}]})});
        if (r.ok){ resumen = ((await r.json()).choices?.[0]?.message?.content || "").trim(); await contar(u, "ia", 1); }
      } catch(e){}
    }
    return {titulo: titulo.slice(0, 200), descripcion: descripcion.slice(0, 600), imagen, texto, resumen};
  },

  async "POST sugerencia"(request, yo){
    if (frenar(request)) return [{error: "Demasiadas sugerencias seguidas"}, 429];
    if ((await usuarioDe(yo)).estado === "bloqueado") return [{error: "Acceso bloqueado"}, 403];
    const e = await request.json();
    const texto = String(e.texto || "").trim().slice(0, 4000);
    if (!texto) return [{error: "Escribe tu sugerencia"}, 400];
    const t = await tabla("sugerencias");
    const id = new Date().toISOString().replace(/[-:.TZ]/g, "") + crypto.randomBytes(3).toString("hex");
    await t.createEntity({partitionKey: "s", rowKey: id, email: yo.email, nombre: yo.nombre, tipo: String(e.tipo || "idea").slice(0, 20), texto, version: String(e.version || "").slice(0, 40), dispositivo: String(e.dispositivo || "").slice(0, 80), fecha: new Date().toISOString(), leida: false});
    return {ok: true};
  },

  async "GET admin/usuarios"(request, yo){
    soloAdmin(yo);
    const t = await tabla("usuarios"), lista = [];
    for await (const u of t.listEntities()) lista.push({id: u.rowKey, email: u.email, nombre: u.nombre, estado: u.estado, plan: PLANES.includes(u.plan) ? u.plan : "basico", creado: u.creado, ultimo: u.ultimo, iaHoy: u.dia === hoy() ? u.iaHoy || 0 : 0, iaTotal: u.iaTotal || 0, vozMinTotal: Math.round((u.vozSegTotal || 0) / 60), plusHasta: plusPagado(u) ? u.plusHasta : "", plusRenueva: !!u.plusRenueva,
      datos: {plusHasta: plusPagado(u) ? u.plusHasta : "", plusVia: plusPagado(u) ? (u.plusManual ? "bizum" : "play") : "", plusBase: plusPagado(u) ? u.plusBase || "" : "", pedido: u.plusPedido && !plusPagado(u) ? {plan: u.plusPedido, fecha: u.plusPedidoFecha || "", codigo: u.plusPedidoCodigo || ""} : null, codigoBizum: u.plusPedidoCodigo || ""}});
    lista.sort((a, b) => (a.estado === "pendiente" ? 0 : 1) - (b.estado === "pendiente" ? 0 : 1) || String(b.creado).localeCompare(a.creado));
    return {usuarios: lista};
  },
  async "POST admin/usuario"(request, yo){
    soloAdmin(yo);
    const e = await request.json();
    if (!["autorizado", "bloqueado", "pendiente"].includes(e.estado)) return [{error: "Estado no válido"}, 400];
    const t = await tabla("usuarios"); const u = await leer(t, "u", String(e.id));
    if (!u) return [{error: "No existe"}, 404];
    if (esAdmin(u.email, u.rowKey)) return [{error: "No puedes cambiar el acceso de un administrador"}, 400];
    await t.updateEntity({partitionKey: "u", rowKey: u.rowKey, estado: e.estado, cambiado: new Date().toISOString()}, "Merge");
    return {ok: true};
  },
  // Dar de baja a una persona cuando lo pide: borra su ficha, sus entregas de mensajes y sus sugerencias.
  // Sus notas no se tocan (están en su propia nube). Si vuelve a entrar, empieza como una cuenta nueva.
  async "POST admin/baja"(request, yo){
    soloAdmin(yo);
    const e = await request.json(), id = String(e.id || "");
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return [{error: "No válido"}, 400];
    const t = await tabla("usuarios"); const u = await leer(t, "u", id);
    if (!u) return [{error: "No existe"}, 404];
    if (esAdmin(u.email, u.rowKey)) return [{error: "No se puede dar de baja a un administrador"}, 400];
    if (plusPagado(u)) return [{error: `Tiene Plus pagado hasta el ${String(u.plusHasta).slice(0, 10)}: ${u.plusManual ? "quítale antes el Plus por Bizum" : "tiene que cancelarlo antes en Google Play"}`}, 400];
    const te = await tabla("entregas"), ts = await tabla("sugerencias"), email = String(u.email || "").toLowerCase();
    let entregas = 0, sugerencias = 0;
    for await (const x of te.listEntities({queryOptions: {filter: `RowKey eq '${id}'`}})){ await te.deleteEntity(x.partitionKey, x.rowKey); entregas++; }
    if (email) for await (const x of ts.listEntities()) if (String(x.email || "").toLowerCase() === email){ await ts.deleteEntity(x.partitionKey, x.rowKey); sugerencias++; }
    await t.deleteEntity("u", id);
    return {ok: true, entregas, sugerencias};
  },
  async "POST admin/plan"(request, yo){
    soloAdmin(yo);
    const e = await request.json();
    if (!PLANES.includes(e.plan)) return [{error: "Plan no válido"}, 400];
    const t = await tabla("usuarios"); const u = await leer(t, "u", String(e.id));
    if (!u) return [{error: "No existe"}, 404];
    await t.updateEntity({partitionKey: "u", rowKey: u.rowKey, plan: e.plan, planCambiado: new Date().toISOString()}, "Merge");
    return {ok: true};
  },
  // Plus pagado por Bizum: el portal lo activa hasta una fecha (AAAA-MM-DD) o lo quita (hasta vacío)
  async "POST admin/plus-manual"(request, yo){
    soloAdmin(yo);
    const e = await request.json(), id = String(e.id || ""), hasta = String(e.hasta || "");
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return [{error: "No válido"}, 400];
    if (hasta && !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) return [{error: "Fecha no válida"}, 400];
    if (hasta && Date.parse(hasta + "T23:59:59Z") < Date.now()) return [{error: "La fecha ya ha pasado"}, 400];
    const t = await tabla("usuarios"); const u = await leer(t, "u", id);
    if (!u) return [{error: "No existe"}, 404];
    if (!u.plusManual && plusPagado(u)) return [{error: "Ya tiene Plus pagado con Google Play"}, 409];
    const plan = ["mensual", "anual"].includes(e.plan) ? e.plan : u.plusPedido || "mensual";
    const cambio = hasta
      ? {plusManual: true, plusHasta: hasta + "T21:59:59Z", plusBase: "bizum-" + plan, plusRenueva: false, plusPedido: "", plusPedidoFecha: "", plusRevisado: new Date().toISOString()}
      : {plusManual: false, plusHasta: "", plusBase: "", plusRenueva: false, plusPedido: "", plusPedidoFecha: ""};
    await t.updateEntity({partitionKey: "u", rowKey: u.rowKey, ...cambio}, "Merge");
    return {ok: true};
  },
  async "GET admin/sugerencias"(request, yo){
    soloAdmin(yo);
    const t = await tabla("sugerencias"), lista = [];
    for await (const s of t.listEntities()) lista.push({id: s.rowKey, email: s.email, nombre: s.nombre, tipo: s.tipo, texto: s.texto, version: s.version, dispositivo: s.dispositivo, fecha: s.fecha, leida: !!s.leida});
    lista.sort((a, b) => b.id.localeCompare(a.id));
    return {sugerencias: lista.slice(0, 300)};
  },
  async "POST admin/sugerencia"(request, yo){
    soloAdmin(yo);
    const e = await request.json(); const t = await tabla("sugerencias");
    if (e.borrar) await t.deleteEntity("s", String(e.id)); else await t.updateEntity({partitionKey: "s", rowKey: String(e.id), leida: !!e.leida}, "Merge");
    return {ok: true};
  }
};
// ---------- estadísticas anónimas: solo contadores por día y evento, sin datos de nadie ----------
const EVENTOS = new Set(["app_nueva", "app_dia", "sin_cuenta", "cuenta_conectada", "pasada_wa", "pasada_correo", "nota_abierta", "nota_hecha", "nota_guardar",
  "invita_probar", "invita_video", "bienvenida", "bienvenida_instalar", "visita_astillero", "plus_ver", "plus_interes", "plus_bizum"]);
async function sumarEvento(ev){
  const t = await tabla("estadisticas"), dia = hoy();
  for (let i = 0; i < 5; i++){
    const e = await leer(t, dia, ev);
    try {
      if (!e) await t.createEntity({partitionKey: dia, rowKey: ev, n: 1});
      else await t.updateEntity({partitionKey: dia, rowKey: ev, n: (e.n || 0) + 1}, "Merge", {etag: e.etag});
      return;
    } catch(err){ if (![409, 412].includes(err.statusCode)) throw err; }   // otro lo sumó a la vez: se reintenta
  }
}
const recientesIP = new Map();   // freno sencillo: como mucho 60 eventos por minuto desde la misma dirección
function frenar(request){
  // la IP la toma de lo que añade Azure (el último salto), no de lo que pueda inventarse el cliente
  const xff = (request.headers.get("x-forwarded-for") || "").split(",").map(x => x.trim()).filter(Boolean);
  const ip = request.headers.get("x-azure-clientip") || request.headers.get("client-ip") || xff[xff.length - 1] || "?", ahora = Date.now();
  const l = (recientesIP.get(ip) || []).filter(x => ahora - x < 60000); l.push(ahora); recientesIP.set(ip, l);
  if (recientesIP.size > 5000) for (const [k, v] of recientesIP) if (!v.some(x => ahora - x < 60000)) recientesIP.delete(k);
  return l.length > 60;
}
rutas["GET admin/estadisticas"] = async (request, yo) => {
  soloAdmin(yo);
  const t = await tabla("estadisticas"), desde = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10), dias = {}, total = {};
  for await (const e of t.listEntities()){
    total[e.rowKey] = (total[e.rowKey] || 0) + (e.n || 0);
    if (e.partitionKey >= desde) (dias[e.partitionKey] ||= {})[e.rowKey] = e.n || 0;
  }
  const u = await tabla("usuarios"), usuarios = {total: 0, autorizado: 0, pendiente: 0, bloqueado: 0};
  for await (const x of u.listEntities()){ usuarios.total++; usuarios[x.estado] = (usuarios[x.estado] || 0) + 1; }
  return {dias, total, usuarios};
};
function soloAdmin(yo){ if (!yo.portal && !esAdmin(yo.email, yo.id)) throw new NoAutorizado("Solo el administrador"); }

app.http("api", {
  methods: ["GET", "POST", "OPTIONS"], authLevel: "anonymous", route: "{*ruta}",
  handler: async (request, context) => {
    if (request.method === "OPTIONS") return {status: 204, headers: cors(request)};
    const ruta = String(request.params.ruta || "").replace(/^\/+|\/+$/g, "");
    if (request.method === "GET" && ruta === "salud"){
      // comprobación de Google sin revelar el secreto: solo longitud, formato y los 4 últimos (como los muestra Google)
      const sec = G_SECRETO, bruto = process.env.GOOGLE_CLIENT_SECRET || "";
      const google = !sec || !G_CLIENT ? "sin configurar" : (sec !== sec.trim() || /^["']|["']$/.test(sec.trim()) || bruto.includes("client_secret") ? "revisar el secreto (espacios, comillas o JSON)" : "configurado");
      return json(request, {ok: true, ia: hayIA(), voz: hayVoz(), admin: ADMINS.length > 0, google});
    }
    // Entrar con Google: el canje del código y la renovación necesitan el secreto, que solo está aquí
    if (request.method === "POST" && ruta === "google/token"){
      if (!G_CLIENT || !G_SECRETO) return json(request, {error: "Google no está configurado en el servidor"}, 503);
      if (frenar(request)) return json(request, {error: "Demasiados intentos"}, 429);
      let e = {}; try { e = JSON.parse((await request.text()).slice(0, 4000)); } catch(err){}
      const p = new URLSearchParams({client_id: G_CLIENT, client_secret: G_SECRETO});
      if (e.grant_type === "authorization_code"){
        if (!e.code || !e.code_verifier || !G_REDIRECCIONES.includes(e.redirect_uri)) return json(request, {error: "Datos no válidos"}, 400);
        p.set("grant_type", "authorization_code"); p.set("code", e.code); p.set("code_verifier", e.code_verifier); p.set("redirect_uri", e.redirect_uri);
      } else if (e.grant_type === "refresh_token" && e.refresh_token){
        p.set("grant_type", "refresh_token"); p.set("refresh_token", e.refresh_token);
      } else return json(request, {error: "Datos no válidos"}, 400);
      const r = await fetch("https://oauth2.googleapis.com/token", {method: "POST", headers: {"Content-Type": "application/x-www-form-urlencoded"}, body: p});
      const t = await r.text();
      return {status: r.status, headers: {...cors(request), ...SEGURIDAD, "Content-Type": "application/json"}, body: t};
    }
    // enlaces cortos de notas pasadas: se guarda el paquete cifrado (la llave solo está en el enlace) y se da una clave de 8 letras; caducan a los 180 días
    if (request.method === "POST" && ruta === "corto"){
      const d = (await request.text()).trim();
      // solo paquetes cifrados en el móvil («e…»): el servidor no tiene la llave. Una app antigua que mande uno sin cifrar
      // recibe un error y pone la nota entera dentro del enlace, sin guardar nada aquí.
      if (!/^e[A-Za-z0-9_-]{4,8200}$/.test(d) || frenar(request)) return json(request, {error: "No válido"}, 400);
      const t = await tabla("cortos"), abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      for (let i = 0; i < 4; i++){
        const id = [...crypto.randomBytes(8)].map(x => abc[x % abc.length]).join("");
        try { await t.createEntity({partitionKey: "c", rowKey: id, d, creado: new Date().toISOString()}); return json(request, {id}); }
        catch(e){ if (e.statusCode !== 409) throw e; }
      }
      return json(request, {error: "Inténtalo otra vez"}, 503);
    }
    if (request.method === "GET" && /^corto\/[A-Za-z0-9]{8}$/.test(ruta)){
      const e = await leer(await tabla("cortos"), "c", ruta.slice(6));
      // los enlaces antiguos sin cifrar se dan por caducados (y la limpieza diaria los borra)
      if (!e || !String(e.d || "").startsWith("e") || Date.now() - new Date(e.creado) > 180 * 864e5) return json(request, {error: "Enlace caducado"}, 404);
      return json(request, {d: e.d}, 200, {"Cache-Control": "public, max-age=3600"});
    }
    // formulario de contacto del portal astillerosoftware.es: anónimo; llega al panel de Administración como una sugerencia más
    if (request.method === "POST" && ruta === "contacto"){
      let e = {}; try { e = JSON.parse((await request.text()).slice(0, 8000)); } catch(err){}
      const nombre = String(e.nombre || "").trim().slice(0, 120), email = String(e.email || "").trim().slice(0, 200), mensaje = String(e.mensaje || "").trim().slice(0, 3000);
      if (e.web) return json(request, {ok: true});   // campo trampa para robots
      // comprobaciones automáticas (despliegues, pruebas): direcciones de dominios reservados que no pueden existir. Se contesta «ok» pero no se guarda
      if (/@(.+\.)?(example\.(com|org|net)|test|invalid|localhost)$/i.test(String(e.email || "").trim())) return json(request, {ok: true, prueba: true});
      if (nombre.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || mensaje.length < 20) return json(request, {error: "Faltan datos"}, 400);
      if (frenar(request)) return json(request, {error: "Demasiados mensajes seguidos. Prueba en unos minutos."}, 429);
      const empresa = String(e.empresa || "").trim().slice(0, 120), tel = String(e.tel || "").trim().slice(0, 40);
      const texto = `${mensaje}\n\n— ${nombre}${empresa ? " · " + empresa : ""} · ${email}${tel ? " · " + tel : ""}`;
      const id = new Date().toISOString().replace(/[-:.TZ]/g, "") + crypto.randomBytes(3).toString("hex");
      await (await tabla("sugerencias")).createEntity({partitionKey: "s", rowKey: id, email, nombre: nombre + (empresa ? " (" + empresa + ")" : ""), tipo: "contacto web", texto, version: "astillerosoftware.es", dispositivo: "portal", fecha: new Date().toISOString(), leida: false});
      return json(request, {ok: true});
    }
    // estado de las notas pasadas: la página pública dice «vista» y «hecha»; la app de quien la mandó lo consulta.
    // Solo se guarda el identificador aleatorio de la nota, fechas y el progreso de la lista: ningún contenido ni dato personal.
    if (request.method === "POST" && ruta === "estado"){
      let e = {}; try { e = JSON.parse((await request.text()).slice(0, 600)); } catch(err){}
      const id = String(e.id || "");
      if (!/^[a-z0-9]{6,40}$/i.test(id) || !["vista", "hecha", "progreso"].includes(e.e) || frenar(request)) return json(request, {error: "No válido"}, 400);
      const t = await tabla("estados"), ahora = new Date().toISOString(), prev = await leer(t, "a", id) || {};
      const ent = {partitionKey: "a", rowKey: id, vista: prev.vista || ahora, cambio: ahora};
      if (e.e === "hecha") ent.hecha = prev.hecha || ahora;
      if (/^\d{1,3}\/\d{1,3}$/.test(String(e.p || ""))) ent.progreso = String(e.p);
      await t.upsertEntity(ent, "Merge");
      return json(request, {ok: true});
    }
    if (request.method === "POST" && ruta === "estados"){
      let e = {}; try { e = JSON.parse((await request.text()).slice(0, 6000)); } catch(err){}
      const ids = (Array.isArray(e.ids) ? e.ids : []).map(String).filter(x => /^[a-z0-9]{6,40}$/i.test(x)).slice(0, 100);
      if (frenar(request)) return json(request, {error: "Demasiadas consultas"}, 429);
      const t = await tabla("estados"), out = {};
      await Promise.all(ids.map(async id => { const x = await leer(t, "a", id); if (x) out[id] = {vista: x.vista || null, hecha: x.hecha || null, progreso: x.progreso || null, cambio: x.cambio || null}; }));
      return json(request, {estados: out}, 200, {"Cache-Control": "no-store"});
    }
    if (request.method === "POST" && ruta === "evento"){   // anónimo: sin cuenta y sin guardar quién
      try { const e = JSON.parse((await request.text()).slice(0, 200) || "{}");
        if (EVENTOS.has(e.e) && !frenar(request)) await sumarEvento(e.e); } catch(err){ context.warn(err); }
      return {status: 204, headers: cors(request)};
    }
    const f = rutas[`${request.method} ${ruta}`];
    if (!f) return json(request, {error: "No existe"}, 404);
    try {
      const yo = await quienEs(request);
      if (yo.portal && !ruta.startsWith("admin/")) throw new NoAutorizado("La llave del portal solo sirve para la administración");
      const r = await f(request, yo);
      if (Array.isArray(r)) return json(request, r[0], r[1]);
      if (r && r.crudo !== undefined) return {status: r.status, headers: {...cors(request), ...SEGURIDAD, "Content-Type": "application/json", ...(r.extra || {})}, body: r.crudo};
      return json(request, r);
    } catch(e){
      if (e instanceof NoAutorizado) return json(request, {error: e.message}, 401);
      context.error(e);
      return json(request, {error: "Error del servidor"}, 500);
    }
  }
});

// Limpieza diaria: los estados de notas pasadas se borran a los 90 días de su último cambio
// (la app deja de consultarlos a los 90 días, así que no se guarda nada que ya no sirva).
app.timer("limpiarEstados", {
  schedule: "0 30 3 * * *",   // cada día a las 3:30 (UTC)
  handler: async (_t, context) => {
    const t = await tabla("estados"), limite = new Date(Date.now() - 90 * 864e5).toISOString();
    let borrados = 0;
    for await (const e of t.listEntities({queryOptions: {filter: `PartitionKey eq 'a' and cambio lt '${limite}'`}})){
      try { await t.deleteEntity(e.partitionKey, e.rowKey); borrados++; } catch(err){}
    }
    const c = await tabla("cortos"), lim2 = new Date(Date.now() - 180 * 864e5).toISOString();
    for await (const e of c.listEntities({queryOptions: {filter: `PartitionKey eq 'c' and creado lt '${lim2}'`}})){ try { await c.deleteEntity(e.partitionKey, e.rowKey); borrados++; } catch(err){} }
    // enlaces cortos sin cifrar (anteriores al 11/11/2026): se borran todos, sin esperar a que caduquen
    for await (const e of c.listEntities({queryOptions: {filter: `PartitionKey eq 'c'`, select: ["RowKey", "d"]}})){ if (!String(e.d || "").startsWith("e")){ try { await c.deleteEntity("c", e.rowKey); borrados++; } catch(err){} } }
    context.log(`limpiarEstados: ${borrados} borrados (estados de 90 días y enlaces cortos de 180)`);
  }
});

// Mantener despierto: en el plan de consumo, Azure apaga el servidor tras unos 20 minutos sin uso
// y la primera petición tarda mucho en despertarlo. Un toque cada 10 minutos de 6:00 a 24:00 (hora de España)
// lo evita; de paso deja abiertas las tablas y descargadas las claves para comprobar las sesiones.
// Son unas 3.300 ejecuciones al mes, muy por debajo del millón gratuito de Azure Functions.
app.timer("despierto", {
  schedule: "0 */10 5-22 * * *",   // UTC: 5:00–22:59 ≈ 6:00–23:59 en invierno y 7:00–00:59 en verano
  handler: async () => {
    await Promise.all(["usuarios", "sugerencias", "estadisticas", "estados"].map(n => tabla(n).catch(() => null)));
    await Promise.all([clavesMS().catch(() => null), clavesGoogle().catch(() => null)]);
  }
});
