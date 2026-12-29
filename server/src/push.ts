/**
 * Notificações pelo navegador (Web Push). O aviso vai sem conteúdo: o texto fica no
 * sw.js, então nada da transmissão passa pelos serviços do Google, Apple ou Mozilla.
 */
export interface VapidKeys {
  publicKey: string;
  privateJwk: JsonWebKey;
}

const b64url = (data: ArrayBuffer | Uint8Array | string): string => {
  const raw = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer);
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
};

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;

export async function newVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey(EC, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: b64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey,
  };
}

/** Só serviços de notificação conhecidos: o endereço vem do navegador e não é confiável. */
const SERVICES = /^(fcm\.googleapis\.com|([\w-]+\.)*push\.services\.mozilla\.com|([\w-]+\.)*push\.apple\.com|([\w-]+\.)*notify\.windows\.com)$/;

export function validEndpoint(raw: unknown, testOrigin?: string): raw is string {
  if (typeof raw !== "string" || raw.length > 1000) return false;
  try {
    const url = new URL(raw);
    if (testOrigin && url.origin === testOrigin) return true;
    return url.protocol === "https:" && !url.port && !url.username && SERVICES.test(url.hostname);
  } catch {
    return false;
  }
}

/** Devolve os endereços que deixaram de existir. */
export async function pushAll(endpoints: string[], keys: VapidKeys, contact: string): Promise<string[]> {
  const key = await crypto.subtle.importKey("jwk", keys.privateJwk, EC, false, ["sign"]);
  const tokens = new Map<string, Promise<string>>();
  const auth = (aud: string) => {
    let t = tokens.get(aud);
    if (!t) {
      t = (async () => {
        const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
        const head = `${b64url('{"typ":"JWT","alg":"ES256"}')}.${b64url(JSON.stringify({ aud, exp, sub: contact }))}`;
        const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head));
        return `vapid t=${head}.${b64url(sig as ArrayBuffer)}, k=${keys.publicKey}`;
      })();
      tokens.set(aud, t);
    }
    return t;
  };
  const gone: string[] = [];
  await Promise.all(
    endpoints.map(async (endpoint) => {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { Authorization: await auth(new URL(endpoint).origin), TTL: "1800", Urgency: "high", Topic: "ao-vivo" },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404 || res.status === 410) gone.push(endpoint);
        else if (!res.ok) console.error("push:", new URL(endpoint).hostname, res.status, (await res.text()).slice(0, 200));
        else await res.body?.cancel();
      } catch (e) {
        console.error("push:", e instanceof Error ? e.message : e);
      }
    }),
  );
  return gone;
}
