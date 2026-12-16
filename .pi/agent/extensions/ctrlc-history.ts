/**
 * Prompt-history fixes for the ↑ / ↓ editor history.
 *
 * 1. Ctrl+C rescue: when Ctrl+C clears a non-empty editor, the text is pushed into the
 *    editor's history first — press ↑ to get it back (like Claude Code). Every cleared
 *    draft is kept (editor history holds 100, de-duplicated), not just the last one.
 *
 * 2. History survives editor swaps: pi fills the history with the session's earlier
 *    prompts only at startup. When an extension (e.g. sessions-view) installs a fresh
 *    editor — which happens on every /reload — the new editor starts with an empty
 *    history. The first time ↑ is pressed in an editor instance we haven't seen, we
 *    rebuild its history from the current session branch + cleared drafts, in order.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

const CLEAR_KEY = process.env.PI_CLEAR_KEY || "ctrl+c"; // pi's default for app.clear
const MAX_DRAFTS = 50;

interface Draft {
	ts: number;
	text: string;
}

// Cleared drafts live on globalThis so they survive /reload (which re-imports extensions).
const G = globalThis as any;
const drafts: Draft[] = (G.__piClearedDrafts ??= []);

function isMainEditor(c: any): boolean {
	// CustomEditor has actionHandlers; dialogs/overlays don't.
	return !!c && typeof c.addToHistory === "function" && c.actionHandlers instanceof Map;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p: any) => p?.type === "text" && typeof p.text === "string")
		.map((p: any) => p.text)
		.join("\n");
}

/** Prompts from the current branch (incl. before compaction) plus cleared drafts, oldest first. */
function collectHistory(ctx: ExtensionContext): Draft[] {
	const items: Draft[] = [];
	try {
		for (const e of ctx.sessionManager.getBranch() as any[]) {
			if (e?.type !== "message" || e.message?.role !== "user") continue;
			const text = messageText(e.message.content).trim();
			if (text) items.push({ ts: Date.parse(e.timestamp) || e.message.timestamp || 0, text });
		}
	} catch {
		// no session yet
	}
	items.push(...drafts);
	return items.sort((a, b) => a.ts - b.ts);
}

export default function (pi: ExtensionAPI) {
	let tui: TUI | undefined;
	let unsubscribe: (() => void) | undefined;
	const seeded = new WeakSet<object>();

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		// Zero-line widget: renders nothing, just hands us the TUI so we can find the focused editor.
		ctx.ui.setWidget("ctrlc-history", (t) => {
			tui = t;
			return { render: () => [], invalidate() {} };
		});

		unsubscribe?.();
		unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (isKeyRelease(data)) return undefined;
			const isClear = matchesKey(data, CLEAR_KEY);
			const isUp = matchesKey(data, "up");
			if (!isClear && !isUp) return undefined;

			const ed: any = tui?.getFocusedComponent();
			if (!isMainEditor(ed)) return undefined;

			if (isUp && !seeded.has(ed)) {
				seeded.add(ed);
				// Re-adding oldest→newest leaves the newest on top; addToHistory de-duplicates,
				// so prompts this editor already knows just move into their proper place.
				for (const item of collectHistory(ctx)) ed.addToHistory(item.text);
			}

			if (isClear) {
				const text: string = ed.getExpandedText?.() ?? ed.getText?.() ?? "";
				if (text.trim()) {
					ed.addToHistory(text);
					drafts.push({ ts: Date.now(), text: text.trim() });
					if (drafts.length > MAX_DRAFTS) drafts.splice(0, drafts.length - MAX_DRAFTS);
				}
			}
			return undefined; // let pi handle the key as usual
		});
	});

	pi.on("session_shutdown", () => {
		unsubscribe?.();
		unsubscribe = undefined;
	});
}
