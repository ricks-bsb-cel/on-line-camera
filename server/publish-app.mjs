// Envia o APK para o download da página inicial: RELEASE_TOKEN=... node publish-app.mjs <servidor> <versão> <arquivo.apk>
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const [server, version, path] = process.argv.slice(2);
const headers = { Authorization: `Bearer ${process.env.RELEASE_TOKEN}` };
const file = readFileSync(path);
const PART = 1_800_000, parts = Math.ceil(file.length / PART), id = randomUUID();
const ok = async (r) => { if (!r.ok) throw new Error(`${r.status} ${await r.text()}`); return r; };

for (let n = 0; n < parts; n++) {
  await ok(await fetch(`${server}/api/app/part?id=${id}&n=${n}`, { method: "PUT", headers, body: file.subarray(n * PART, (n + 1) * PART) }));
}
await ok(await fetch(`${server}/api/app/publish`, { method: "POST", headers, body: JSON.stringify({ id, version, size: file.length, parts }) }));
const back = Buffer.from(await (await ok(await fetch(`${server}/api/app/on-line-camera.apk`, { headers }))).arrayBuffer());
const sum = (b) => createHash("sha256").update(b).digest("hex");
if (sum(back) !== sum(file)) throw new Error("O arquivo publicado saiu diferente do original");
console.log(`Versão ${version} publicada e conferida: ${file.length} bytes`);
