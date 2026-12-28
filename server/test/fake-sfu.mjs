// Imita a parte usada da API do Cloudflare Realtime SFU, com WebRTC real (werift).
// Serve só para testes: um codec (VP8/Opus), sem controle de banda.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters } from "werift";

const codecs = {
  video: [new RTCRtpCodecParameters({ mimeType: "video/VP8", clockRate: 90000, rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }] })],
  audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48000, channels: 2 })],
};

export function startFakeSfu(port, appId, appToken) {
  const sessions = new Map(); // id -> { pc, published: Map(trackName -> {track, pli}), subs: Map(mid -> stop) }
  const stats = { sessions, forced: 0 };

  const gathered = async (pc, desc) => {
    await pc.setLocalDescription(desc);
    return { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
  };

  async function handle(method, path, body) {
    const m = path.match(/^\/v1\/apps\/([^/]+)\/sessions\/([^/]+)(\/.*)?$/);
    if (!m || m[1] !== appId) return [404, { errorCode: "not_found" }];
    if (m[2] === "new") {
      const id = randomUUID().replaceAll("-", "");
      sessions.set(id, { pc: new RTCPeerConnection({ codecs, iceServers: [] }), published: new Map(), subs: new Map() });
      return [201, { sessionId: id }];
    }
    const s = sessions.get(m[2]);
    if (!s) return [410, { errorCode: "session_error" }];

    if (m[3] === "/tracks/new" && method === "POST") {
      if (body.sessionDescription) {
        const byMid = new Map(body.tracks.map((t) => [t.mid, t.trackName]));
        s.pc.onTrack.subscribe((track) => {
          const tr = s.pc.getTransceivers().find((t) => t.receiver.tracks.includes(track));
          s.published.set(byMid.get(tr.mid), {
            track,
            pli: () => track.kind === "video" && track.ssrc && tr.receiver.sendRtcpPLI(track.ssrc).catch(() => {}),
          });
        });
        await s.pc.setRemoteDescription(body.sessionDescription);
        const sdp = await gathered(s.pc, await s.pc.createAnswer());
        return [200, { sessionDescription: sdp, tracks: body.tracks }];
      }
      const trs = [];
      for (const t of body.tracks) {
        const src = sessions.get(t.sessionId)?.published.get(t.trackName);
        if (!src || sessions.get(t.sessionId).pc.connectionState !== "connected") {
          return [200, { tracks: [{ ...t, errorCode: "not_found_track_error" }], sessionDescription: { type: "offer", sdp: "" } }];
        }
        const out = new MediaStreamTrack({ kind: t.kind });
        const tr = s.pc.addTransceiver(out, { direction: "sendonly" });
        const { unSubscribe } = src.track.onReceiveRtp.subscribe((rtp) => out.writeRtp(rtp.clone()));
        const timer = setInterval(src.pli, 700);
        trs.push([t, tr, () => { unSubscribe(); clearInterval(timer); }]);
      }
      const sdp = await gathered(s.pc, await s.pc.createOffer());
      return [200, {
        requiresImmediateRenegotiation: true,
        sessionDescription: sdp,
        tracks: trs.map(([t, tr, stop]) => (s.subs.set(tr.mid, stop), { ...t, mid: tr.mid })),
      }];
    }
    if (m[3] === "/renegotiate" && method === "PUT") {
      await s.pc.setRemoteDescription(body.sessionDescription);
      return [200, {}];
    }
    if (m[3] === "/tracks/close" && method === "PUT") {
      stats.forced++;
      for (const { mid } of body.tracks) s.subs.get(mid)?.(), s.subs.delete(mid);
      return [200, { tracks: body.tracks }];
    }
    return [404, { errorCode: "not_found" }];
  }

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    let out;
    if (req.headers.authorization !== `Bearer ${appToken}`) out = [401, { errorCode: "unauthorized" }];
    else {
      try {
        out = await handle(req.method, req.url, raw ? JSON.parse(raw) : null);
      } catch (e) {
        console.error("fake-sfu", e);
        out = [500, { errorCode: "internal", errorDescription: String(e) }];
      }
    }
    res.writeHead(out[0], { "Content-Type": "application/json" }).end(JSON.stringify(out[1]));
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok({ stats, close: () => server.close() })));
}
