// Envío de leads a Make o n8n. Se manda como formulario (x-www-form-urlencoded)
// para que el navegador no haga preflight de CORS; los dos lo leen sin configurar nada.

import { vslConfig } from "../config";
import { labelOf, type OptionKey } from "./qualify";
import { getUtms, normalizePhone, type Lead, type Utms } from "./session";
import { readMatch, type MatchData } from "./tracking";

export type LeadEvent = "aplicacion" | "agendo";

const KOMMO_STAGE = {
  no_califica: "No califica",
  califica: "Califica",
  prioridad_alta: "Califica",
} as const;

/** IDs de los campos de seguimiento del lead en Kommo (cuenta inmoleadssales). */
const KOMMO_UTM_FIELDS = {
  utm_source: 548760,
  utm_medium: 548756,
  utm_campaign: 548758,
  utm_content: 548754,
  utm_term: 548762,
  fbclid: 548772,
} as const;

/**
 * Campos de texto del lead en Kommo para mandar después a Meta (API de Conversiones) los
 * cambios de etapa desde Make, ligados a la misma persona que vio el anuncio.
 */
const KOMMO_META_FIELDS = {
  /** ID completo del lead: el mismo que el pixel manda como external_id. */
  vsl_lead_id: 1434461,
  /** Cookie _fbp del pixel (identifica el navegador). */
  fbp: 1434463,
  /** Cookie _fbc del pixel (identifica el clic en el anuncio). */
  fbc: 1434465,
  /** `user_data` de Meta ya cifrado y listo para pegar (ver metaUserData). Área de texto. */
  meta_user_data: 1434467,
} as const;

export type MetaIds = Partial<Record<keyof typeof KOMMO_META_FIELDS, string>>;

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * `user_data` de Meta listo para pegar tal cual en el evento de la API de Conversiones: correo,
 * teléfono, nombre, apellido e ID externo cifrados (los mismos que recibe el pixel) más fbp y fbc.
 * Make lo copia sin transformar nada. Solo se incluyen valores ya cifrados con SHA-256.
 */
export function metaUserData(ids: MetaIds, match: MatchData = {}): string {
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(match)) if (v && SHA256.test(v)) data[k] = v;
  if (ids.fbp) data.fbp = ids.fbp;
  if (ids.fbc) data.fbc = ids.fbc;
  return Object.keys(data).length ? JSON.stringify(data) : "";
}

/** Valor de utm_source cuando la visita no trae ninguna UTM (entró directo, sin anuncio). */
export const UTM_SOURCE_DIRECTO = "directo";

type KommoField = { field_id: number; values: { value: string }[] };

/**
 * `custom_fields_values` de Kommo: las UTMs que trae la visita y los identificadores para Meta;
 * los vacíos no se mandan. Nunca sale vacío: Kommo rechaza `"custom_fields_values": []`
 * (400 «Request validation failed») y el lead no se crea. Sin UTMs, utm_source = «directo».
 */
export function kommoCustomFields(utms: Utms, meta: MetaIds = {}): KommoField[] {
  const pick = <K extends string>(ids: Record<K, number>, src: Partial<Record<K, string>>): KommoField[] =>
    (Object.keys(ids) as K[])
      .filter((k) => src[k]?.trim())
      .map((k) => ({ field_id: ids[k], values: [{ value: src[k]!.trim() }] }));
  const utmFields = pick(KOMMO_UTM_FIELDS, utms);
  const source = utmFields.length
    ? utmFields
    : [{ field_id: KOMMO_UTM_FIELDS.utm_source, values: [{ value: UTM_SOURCE_DIRECTO }] }];
  return [...source, ...pick(KOMMO_META_FIELDS, meta)];
}

function readCookie(name: string): string {
  if (typeof document === "undefined") return "";
  const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : "";
}

/**
 * Identificadores de Meta del prospecto. _fbc lo crea el pixel al llegar con fbclid; si no
 * existe (cookies bloqueadas) pero tenemos el fbclid, se arma con el formato de Meta.
 */
export function metaIds(lead: Lead, utms: Utms): MetaIds {
  const fbclid = utms.fbclid?.trim();
  const createdMs = Date.parse(lead.createdAt) || Date.now();
  const ids: MetaIds = {
    vsl_lead_id: lead.id,
    fbp: readCookie("_fbp"),
    fbc: readCookie("_fbc") || (fbclid ? `fb.1.${createdMs}.${fbclid}` : ""),
  };
  return { ...ids, meta_user_data: metaUserData(ids, readMatch()) };
}

/** Referencia corta, solo letras y números, para encontrar el lead en Kommo. */
export function leadRef(leadId: string): string {
  return `VSL${leadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 10)}`;
}

export function buildPayload(event: LeadEvent, lead: Lead, extra: Record<string, string> = {}): Record<string, string> {
  const { answers: a, result: r } = lead;
  const label = (k: OptionKey) => labelOf(k, a[k]);

  const tags = [
    r.status === "no_califica" ? "No califica" : "Califica",
    r.status === "prioridad_alta" ? "Prioridad alta" : "",
    r.confirmOwner ? "Confirmar dueño" : "",
    "VSL",
  ].filter(Boolean);

  const name = a.name.trim();
  const whatsapp = normalizePhone(a.whatsapp);
  const utms = getUtms();
  const stage = event === "agendo" ? "Agendó" : KOMMO_STAGE[r.status];
  const ref = leadRef(lead.id);

  const note = [
    `Formulario VSL · ${stage}`,
    `Rol: ${label("role")}`,
    `Casas compradas en 12 meses: ${label("bought")}`,
    `Meta de casas al mes: ${label("goal")}`,
    `Capital: ${label("capital")}`,
    `Cuándo quiere empezar: ${label("timing")}`,
    `Ciudad: ${a.city.trim()}`,
    r.reasons.length ? `No califica por: ${r.reasons.join("; ")}` : "",
    r.confirmOwner ? "Confirmar que sea dueño o socio." : "",
    extra.calendly_event_uri ? `ID de la cita en Calendly (API): ${extra.calendly_event_uri}` : "",
    extra.booking_error ? `Error al pedir agenda: ${extra.booking_error}` : "",
    utms.utm_source || utms.utm_campaign
      ? `Origen: ${[utms.utm_source, utms.utm_medium, utms.utm_campaign, utms.utm_content].filter(Boolean).join(" / ")}`
      : "",
    `Ref: ${ref}`,
  ].filter(Boolean);

  return {
    event,
    lead_id: lead.id,
    lead_ref: ref,
    created_at: lead.createdAt,
    sent_at: new Date().toISOString(),
    name,
    whatsapp,
    // Últimos 10 dígitos: así se busca el contacto en Kommo aunque esté guardado con +52, 521 o espacios.
    whatsapp_10: whatsapp.slice(-10),
    email: a.email.trim().toLowerCase(),
    city: a.city.trim(),
    role: label("role"),
    bought_12m: label("bought"),
    goal_per_month: label("goal"),
    capital: label("capital"),
    timing: label("timing"),
    // Códigos internos, para que Make vuelva a calificar con filtros simples.
    role_code: a.role,
    bought_code: a.bought,
    goal_code: a.goal,
    capital_code: a.capital,
    timing_code: a.timing,
    status: r.status,
    stage,
    tags: tags.join(","),
    disqualify_reasons: r.reasons.join("; "),
    page_url: typeof window !== "undefined" ? window.location.href : "",
    // Listos para pegar en el body JSON de Kommo (ya traen comillas y escapes).
    kommo_lead_name: JSON.stringify(`${name} · ${ref}`),
    kommo_contact_name: JSON.stringify(name),
    kommo_tags: JSON.stringify(tags.map((t) => ({ name: t }))),
    kommo_note: JSON.stringify(note.join("\n")),
    // Arreglo para "custom_fields_values" del lead; nunca vacío (ver kommoCustomFields).
    kommo_custom_fields: JSON.stringify(kommoCustomFields(utms, metaIds(lead, utms))),    ...utms,
    ...extra,
    // Solo el ID de la cita (lo último de la URI), para consultarla en Make sin fórmulas.
    ...(extra.calendly_event_uri ? { calendly_event_uuid: extra.calendly_event_uri.split("/").pop() ?? "" } : {}),
  };
}

export type BookingAnswer =
  | { kind: "link"; url: string }
  | { kind: "rejected" }
  | { kind: "error"; reason: string };

/** Lee la respuesta de Make. Solo acepta enlaces de calendly.com. */
export function parseBookingResponse(body: unknown): BookingAnswer {
  if (!body || typeof body !== "object") return { kind: "error", reason: "respuesta vacía" };
  const b = body as { qualified?: unknown; booking_url?: unknown };
  const qualified = b.qualified === true || b.qualified === "true";
  if (!qualified) return { kind: "rejected" };
  if (typeof b.booking_url !== "string") return { kind: "error", reason: "sin booking_url" };
  try {
    const u = new URL(b.booking_url);
    if (u.protocol !== "https:" || !/(^|\.)calendly\.com$/.test(u.hostname)) {
      return { kind: "error", reason: "booking_url no es de Calendly" };
    }
    return { kind: "link", url: u.toString() };
  } catch {
    return { kind: "error", reason: "booking_url inválida" };
  }
}

/**
 * Modo seguro: manda la aplicación a Make y espera su respuesta, que trae el
 * enlace de un solo uso si califica. Cuenta como el aviso «aplicacion».
 */
export async function requestBooking(lead: Lead): Promise<BookingAnswer> {
  if (!vslConfig.webhookUrl) return { kind: "error", reason: "sin VITE_VSL_WEBHOOK_URL" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), vslConfig.bookingTimeoutMs);
  try {
    const res = await fetch(vslConfig.webhookUrl, {
      method: "POST",
      body: new URLSearchParams(buildPayload("aplicacion", lead, { wants_booking: "1" })),
      signal: ctrl.signal,
    });
    if (!res.ok) return { kind: "error", reason: `HTTP ${res.status}` };
    const text = await res.text();
    try {
      return parseBookingResponse(JSON.parse(text));
    } catch {
      return { kind: "error", reason: `respuesta no es JSON: ${text.slice(0, 60)}` };
    }
  } catch (err) {
    return { kind: "error", reason: ctrl.signal.aborted ? "tiempo agotado" : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendLead(event: LeadEvent, lead: Lead, extra?: Record<string, string>): Promise<void> {
  const payload = buildPayload(event, lead, extra);
  if (!vslConfig.webhookUrl) {
    console.info("[vsl:webhook] sin VITE_VSL_WEBHOOK_URL, no se envía:", payload);
    return;
  }
  try {
    await fetch(vslConfig.webhookUrl, {
      method: "POST",
      mode: "no-cors",
      keepalive: true,
      body: new URLSearchParams(payload),
    });
  } catch (err) {
    // No bloqueamos al prospecto si el webhook falla; queda en consola para depurar.
    console.error("[vsl:webhook] error al enviar", err);
  }
}
