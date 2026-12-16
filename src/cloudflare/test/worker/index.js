// Worker for the stack test's cloudflare-workers-deployment: one container
// (nginx) behind the MonkTestBox Durable Object class, no npm dependencies.
import { DurableObject } from "cloudflare:workers";

export class MonkTestBox extends DurableObject {
  async fetch() {
    const c = this.ctx.container;
    if (!c.running) c.start();
    try {
      return await c.getTcpPort(80).fetch("http://box/");
    } catch (e) {
      return new Response(`container starting: ${e.message}`, { status: 503 });
    }
  }
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/health") return new Response(`ok ${env.MONK_TEST}`);
    return env.BOX.get(env.BOX.idFromName("one")).fetch(req);
  },
};
