import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

interface Device {
  id: string;
  name: string;
  at: number;
}

/** Teto de celulares cadastrados: todos dividem a franquia da mesma conta do Cloudflare. */
const MAX_DEVICES = 50;

/** Lista dos celulares que instalaram o app. */
export class Registry extends DurableObject<Env> {
  /** Cadastra ou renomeia; falso quando não há mais vagas. */
  async add(id: string, name: string): Promise<boolean> {
    const old = await this.ctx.storage.get<Device>(`d:${id}`);
    if (!old && (await this.ctx.storage.list({ prefix: "d:" })).size >= (Number(this.env.MAX_DEVICES) || MAX_DEVICES)) return false;
    await this.ctx.storage.put(`d:${id}`, { id, name, at: old?.at ?? Date.now() } satisfies Device);
    return true;
  }
}
