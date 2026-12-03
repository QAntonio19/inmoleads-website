// Eventos para Meta Pixel (fbq) y Google (gtag).
// El pixel de Meta lo carga este módulo (initPixel) con VITE_META_PIXEL_ID, solo en /sesion.
// Si el sitio ya tiene su propio pixel cargado, se usa ese y no se carga otro.
//
// Del lado del servidor no hay código propio: el Conversions API Gateway de Meta copia cada
// evento del pixel (con su eventID y los datos de coincidencia avanzada) y lo manda por CAPI.
// Por eso todo lo que Meta deba recibir por servidor tiene que salir primero en el pixel.

import { newId } from "./session";

type Fbq = ((cmd: string, ...args: unknown[]) => void) & {
  callMethod?: (...args: unknown[]) => void;
  queue?: unknown[];
  push?: Fbq;
  loaded?: boolean;
  version?: string;
};
type Gtag = (cmd: "event", name: string, params?: object) => void;

declare global {
  interface Window {
    fbq?: Fbq;
    _fbq?: Fbq;
    gtag?: Gtag;
  }
}

let pixelReady = false;
let pixelId = "";

/**
 * Carga el pixel de Meta (código base oficial) y lo inicia con el ID de VITE_META_PIXEL_ID.
 * Hay que llamarlo antes de mandar eventos: mientras el script baja, los eventos quedan en fila.
 * El PageView lo manda pageView() en cada cambio de ruta.
 */
export function initPixel(id: string): void {
  if (pixelReady || !id || typeof window === "undefined") return;
  pixelReady = true;
  pixelId = id;
  // Si el prospecto ya llenó el formulario (p. ej. recargó la agenda), sus datos van desde el inicio.
  const match = readMatch();
  if (window.fbq) {
    // El sitio ya cargó el script del pixel: solo se inicia nuestro ID.
    window.fbq("init", id, match);
    return;
  }
  const fbq: Fbq = function (...args: unknown[]) {
    if (fbq.callMethod) fbq.callMethod(...args);
    else fbq.queue!.push(args);
  } as Fbq;
  fbq.push = fbq;
  fbq.loaded = true;
  fbq.version = "2.0";
  fbq.queue = [];
  window.fbq = fbq;
  if (!window._fbq) window._fbq = fbq;

  const script = document.createElement("script");
  script.async = true;
  script.src = "https://connect.facebook.net/en_US/fbevents.js";
  document.head.appendChild(script);

  fbq("init", id, match);
}

/** PageView de Meta. En una app de una sola página hay que mandarlo en cada cambio de ruta. */
export function pageView(): void {
  try {
    window.fbq?.("track", "PageView");
  } catch {
    /* un error de medición nunca debe romper la página */
  }
  if (import.meta.env.DEV) console.info("[vsl:track]", "PageView", location.pathname);
}

/** Eventos estándar de Meta que usamos. Los demás van como personalizados. */
const STANDARD = new Set(["ViewContent", "Lead", "Schedule", "Contact"]);

/**
 * Manda un evento al pixel y a Google. Todos llevan eventID: el gateway lo copia tal cual al
 * evento de servidor y Meta desduplica los dos. Si no se pasa uno, se genera. Devuelve el usado.
 */
export function track(name: string, params: Record<string, unknown> = {}, eventId: string = newId()): string {
  try {
    window.fbq?.(STANDARD.has(name) ? "track" : "trackCustom", name, params, { eventID: eventId });
    window.gtag?.("event", name, params);
  } catch {
    /* un error de medición nunca debe romper la página */
  }
  if (import.meta.env.DEV) console.info("[vsl:track]", name, params, eventId);
  return eventId;
}

// ---------- Coincidencia avanzada ----------
// Correo, teléfono, nombre y el ID del lead, cifrados con SHA-256 en el navegador. Con ellos
// Meta reconoce a la persona aunque no tenga cookie; el gateway los reenvía por CAPI.

/** Claves de coincidencia avanzada de Meta que usamos. */
export type MatchData = Partial<Record<"em" | "ph" | "fn" | "ln" | "external_id", string>>;

const MATCH_KEY = "vsl_match";

/**
 * Minúsculas y sin signos; conserva letras con acento y la ñ. El apóstrofo se quita («O'Brien» →
 * obrien) y el resto de signos separa palabras («Núñez-Ruiz» → núñez ruiz).
 */
const cleanName = (s: string) =>
  s
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\s]/gu, " ")
    .trim();

/**
 * Nombre y apellido a partir del campo «nombre» único del formulario. Con tres palabras o más
 * se toma la penúltima como apellido (apellido paterno: «Juan Carlos Pérez López» → pérez).
 */
export function splitName(full: string): { fn: string; ln: string } {
  const words = cleanName(full).split(/\s+/).filter(Boolean);
  if (words.length === 0) return { fn: "", ln: "" };
  if (words.length === 1) return { fn: words[0], ln: "" };
  if (words.length === 2) return { fn: words[0], ln: words[1] };
  return { fn: words[0], ln: words[words.length - 2] };
}

/** Datos ya normalizados como los pide Meta, antes de cifrar. Los vacíos no se incluyen. */
export function normalizeMatch(input: { email: string; phone: string; name: string; externalId: string }): MatchData {
  const { fn, ln } = splitName(input.name);
  const data: MatchData = {
    em: input.email.trim().toLowerCase(),
    // Solo dígitos, con lada de país (el formulario ya la antepone: 52…, 1…).
    ph: input.phone.replace(/\D/g, ""),
    fn,
    ln,
    external_id: input.externalId.trim(),
  };
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v)) as MatchData;
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Datos de coincidencia ya cifrados que guardó setMatchData (o undefined si no hay). */
export function readMatch(): MatchData | undefined {
  try {
    const raw = sessionStorage.getItem(MATCH_KEY);
    return raw ? (JSON.parse(raw) as MatchData) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Se llama al enviar el formulario, antes de VSL_Application y Lead. Vuelve a iniciar el pixel con
 * los datos cifrados (así lo indica Meta para datos que se conocen después de cargar la página) y
 * los guarda en la sesión para que Schedule, en otra pantalla, también los lleve.
 */
export async function setMatchData(input: Parameters<typeof normalizeMatch>[0]): Promise<void> {
  try {
    const plain = normalizeMatch(input);
    let data: MatchData;
    try {
      const entries = await Promise.all(Object.entries(plain).map(async ([k, v]) => [k, await sha256(v)] as const));
      data = Object.fromEntries(entries) as MatchData;
    } catch {
      // Sin crypto.subtle (página sin https): el pixel cifra em, ph, fn y ln por su cuenta.
      data = plain;
    }
    try {
      sessionStorage.setItem(MATCH_KEY, JSON.stringify(data));
    } catch {
      /* almacenamiento no disponible */
    }
    if (pixelId) window.fbq?.("init", pixelId, data);
    if (import.meta.env.DEV) console.info("[vsl:track] coincidencia avanzada", Object.keys(data));
  } catch {
    /* un error de medición nunca debe romper la página */
  }
}

/** Al reiniciar el embudo (debug): olvida los datos del prospecto. */
export function clearMatchData(): void {
  try {
    sessionStorage.removeItem(MATCH_KEY);
  } catch {
    /* almacenamiento no disponible */
  }
}

/**
 * Hitos de avance del video (segundos realmente vistos). «Completo» se marca al
 * 95% porque el último segundo casi nunca se registra entero.
 */
export const VIDEO_MILESTONES = [
  { at: 0.25, name: "VSL_25" },
  { at: 0.5, name: "VSL_50" },
  { at: 0.75, name: "VSL_75" },
  { at: 0.95, name: "VSL_Complete" },
] as const;
