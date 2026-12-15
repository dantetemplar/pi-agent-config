// keepgoing.ts — pi extension: keep the agent working until a judge model says the task is done.
//
// /keepgoing <task>   start      /keepgoing   stop (Esc also stops)
//
// Each time the agent finishes, a judge model reads the task and the agent's last reply and
// answers STOP or CONTINUE. On CONTINUE the agent gets just "Keep going." — nothing else.
//
// KEEPGOING_MODEL="provider/model-id"  judge model (default: current pi model)
// KEEPGOING_MSG                         message sent to the agent (default "Keep going.")
// KEEPGOING_MAX                         max rounds (default 30)

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MSG = process.env.KEEPGOING_MSG ?? "Keep going.";
const MAX = Number(process.env.KEEPGOING_MAX ?? 30);

const JUDGE = `You watch a coding agent. Given the TASK and the agent's LAST REPLY, answer one word:
STOP if the task is done or the agent is blocked on something only the user can give, otherwise CONTINUE.
A question or a request for permission or confirmation is not a block: CONTINUE.`;

function judgeModel(ctx: ExtensionContext): Model<Api> {
  const spec = process.env.KEEPGOING_MODEL;
  if (!spec) {
    if (!ctx.model) throw new Error("no model selected in pi");
    return ctx.model;
  }
  const i = spec.indexOf("/");
  const m = ctx.modelRegistry.find(spec.slice(0, i), spec.slice(i + 1));
  if (!m) throw new Error(`model ${spec} not found in pi`);
  return m;
}

async function shouldStop(ctx: ExtensionContext, task: string, reply: string): Promise<boolean> {
  const res = await ctx.modelRegistry.complete(judgeModel(ctx), {
    systemPrompt: JUDGE,
    messages: [{
      role: "user",
      content: [{ type: "text", text: `TASK:\n${task}\n\nLAST REPLY:\n${reply.slice(-8000)}` }],
      timestamp: Date.now(),
    }],
  });
  if (res.stopReason === "error" || res.stopReason === "aborted") throw new Error(res.errorMessage ?? res.stopReason);
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  return !/CONTINUE/i.test(text);
}

export default function (pi: ExtensionAPI) {
  let task = "";
  let rounds = 0;
  let last = "";

  pi.on("turn_end", async (e) => {
    const m: any = e.message;
    if (m.role !== "assistant") return;
    const text = (m.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    if (text.trim()) last = text;
  });

  pi.on("agent_settled", async (e, ctx) => {
    if (!task) return;
    const stop = (why: string) => { task = ""; ctx.ui.notify(`keepgoing: ${why}`, "info"); };
    if (e.aborted) return stop("stopped (aborted)");
    if (rounds >= MAX) return stop(`stopped, ${MAX} rounds reached`);
    try {
      if (await shouldStop(ctx, task, last)) return stop("done");
    } catch (err: any) {
      return stop(`judge failed, stopping: ${err.message}`);
    }
    rounds++;
    ctx.ui.notify(`keepgoing #${rounds}`, "info");
    pi.sendUserMessage(MSG);
  });

  pi.registerCommand("keepgoing", {
    description: "Work until a judge model says done: /keepgoing <task>, /keepgoing to stop",
    handler: async (args, ctx) => {
      task = (args || "").trim();
      rounds = 0;
      last = "";
      if (!task) return ctx.ui.notify("keepgoing: stopped", "info");
      try {
        const m = judgeModel(ctx);
        if (!ctx.modelRegistry.hasConfiguredAuth(m)) throw new Error(`no auth for ${m.provider}/${m.id}`);
      } catch (err: any) {
        task = "";
        return ctx.ui.notify(`keepgoing: ${err.message}`, "error");
      }
      pi.sendUserMessage(task);
    },
  });
}
