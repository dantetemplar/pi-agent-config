/**
 * Shows the file path on image results of the read tool.
 *
 * pi-pretty hides the `read <path>` header for successful reads and, for images,
 * renders only the SDK's note "Read image file [image/png]". This appends the
 * path to that note, so the TUI shows which file the image came from and kitty
 * hints (e.g. a path-based Ctrl+Shift+I) can find it on screen.
 *
 * Only the text block of image results changes; image data and details are kept.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NOTE_PREFIX = "Read image file";

function displayPath(raw: string, cwd: string): string {
	const home = homedir();
	let p = raw.replace(/^@/, "");
	if (p === "~" || p.startsWith("~/")) p = home + p.slice(1);
	const abs = isAbsolute(p) ? p : resolve(cwd, p);
	return abs === home || abs.startsWith(home + "/") ? "~" + abs.slice(home.length) : abs;
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "read" || event.isError) return;
		const content = (event.content ?? []) as Array<{ type: string; text?: string }>;
		if (!content.some((c) => c.type === "image")) return;

		const input = (event.input ?? {}) as { path?: unknown; file_path?: unknown };
		const raw = String(input.path ?? input.file_path ?? "");
		if (!raw) return;
		const shown = displayPath(raw, ctx.cwd);

		let patched = false;
		const next = content.map((c) => {
			if (!patched && c.type === "text" && c.text?.startsWith(NOTE_PREFIX)) {
				patched = true;
				const [first, ...rest] = c.text.split("\n");
				return { ...c, text: [`${first} ${shown}`, ...rest].join("\n") };
			}
			return c;
		});
		if (!patched) next.unshift({ type: "text", text: `${NOTE_PREFIX} ${shown}` });
		return { content: next as typeof event.content };
	});
}
