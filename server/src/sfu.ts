/** Cliente mínimo da API HTTPS do Cloudflare Realtime SFU. */

export interface SfuConfig {
  base: string;
  appId: string;
  appToken: string;
}

export interface Sdp {
  type: "offer" | "answer";
  sdp: string;
}

export interface TrackRef {
  location: "local" | "remote";
  trackName: string;
  sessionId?: string;
  kind?: "audio" | "video";
  mid?: string;
}

interface TracksResponse {
  errorCode?: string;
  errorDescription?: string;
  sessionDescription?: Sdp;
  tracks?: (TrackRef & { errorCode?: string; errorDescription?: string })[];
}

export class SfuError extends Error {}

export class Sfu {
  constructor(private cfg: SfuConfig) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.cfg.base}/apps/${this.cfg.appId}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.appToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new SfuError(`Serviço de vídeo respondeu ${res.status}`);
    }
    if (!res.ok || json.errorCode) {
      const hint = res.status === 401 || res.status === 403 ? " (confira SFU_APP_ID e SFU_APP_TOKEN)" : "";
      throw new SfuError(`Serviço de vídeo respondeu ${res.status}: ${json.errorDescription ?? json.errorCode ?? "erro"}${hint}`);
    }
    return json as T;
  }

  async newSession(): Promise<string> {
    return (await this.call<{ sessionId: string }>("POST", "/sessions/new")).sessionId;
  }

  async addTracks(sessionId: string, tracks: TrackRef[], offer?: Sdp) {
    const res = await this.call<TracksResponse>("POST", `/sessions/${sessionId}/tracks/new`, {
      tracks,
      ...(offer ? { sessionDescription: offer } : {}),
    });
    const failed = res.tracks?.find((t) => t.errorCode);
    if (failed) throw new SfuError(`Faixa recusada: ${failed.errorDescription ?? failed.errorCode}`);
    if (!res.sessionDescription) throw new SfuError("Serviço de vídeo não devolveu a descrição da sessão");
    return { sdp: res.sessionDescription, tracks: res.tracks ?? [] };
  }

  async renegotiate(sessionId: string, answer: Sdp): Promise<void> {
    await this.call("PUT", `/sessions/${sessionId}/renegotiate`, { sessionDescription: answer });
  }

  /** Corta o fluxo no servidor, sem depender da colaboração do cliente. */
  async forceClose(sessionId: string, mids: string[]): Promise<void> {
    if (!mids.length) return;
    await this.call("PUT", `/sessions/${sessionId}/tracks/close`, {
      tracks: mids.map((mid) => ({ mid })),
      force: true,
    });
  }
}
