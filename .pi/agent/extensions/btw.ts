/**
 * /btw — Ephemeral side-thread forker (Codex-style)
 *
 * - `/btw [initial prompt]` forks the current chat into an ephemeral session
 *   (stored under /tmp/pi-btw, deleted on exit — never appears in /sessions).
 * - Up to 3 active /btw side-threads per parent session.
 * - `Ctrl+/` cycles through: parent -> btw 1 -> btw 2 -> btw 3 -> parent.
 * - Exiting a /btw session automatically swaps you back to the parent session
 *   and deletes its temporary session file.
 * - Works via hidden `pi-bg` tmux pane swapping (so parent & btws keep running
 *   concurrently without aborting).
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const BTW_ROOT = path.join(os.tmpdir(), "pi-btw");
const BTW_SESSIONS_DIR = path.join(BTW_ROOT, "sessions");
const BTW_GROUPS_DIR = path.join(BTW_ROOT, "groups");
const BG_TMUX_SESSION = "pi-bg";
const PI_BIN = process.env.PI_BIN || path.join(os.homedir(), ".pi", "agent", "bin", "pi");
const MAX_BTWS_PER_SESSION = 3;

interface BtwSlot {
	slot: number; // 1..3
	paneId: string;
	pid?: number;
	sessionFile: string;
	createdAt: number;
}

interface BtwGroup {
	parentPaneId: string;
	parentPid: number;
	parentSessionFile?: string;
	btws: BtwSlot[];
}

function ensureDirs(): void {
	fs.mkdirSync(BTW_SESSIONS_DIR, { recursive: true });
	fs.mkdirSync(BTW_GROUPS_DIR, { recursive: true });
}

function groupFilePath(parentPaneId: string): string {
	const safe = parentPaneId.replace(/[^a-zA-Z0-9_-]/g, "_");
	return path.join(BTW_GROUPS_DIR, `${safe}.json`);
}

function tmuxExec(args: string[]): string {
	return execFileSync("tmux", args, {
		encoding: "utf8",
		timeout: 3000,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function tmuxPaneExists(paneId: string): boolean {
	try {
		return tmuxExec(["display-message", "-p", "-t", paneId, "#{pane_id}"]) === paneId;
	} catch {
		return false;
	}
}

function getTmuxPaneSession(paneId: string): string | undefined {
	try {
		const s = tmuxExec(["display-message", "-p", "-t", paneId, "#{session_name}"]);
		return s || undefined;
	} catch {
		return undefined;
	}
}

function ensureBgTmuxSession(): void {
	try {
		tmuxExec(["has-session", "-t", BG_TMUX_SESSION]);
	} catch {
		tmuxExec([
			"new-session",
			"-d",
			"-s",
			BG_TMUX_SESSION,
			"-n",
			"pool",
			"sh -c 'while :; do sleep 3600; done'",
		]);
	}
}

function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function swapIntoPane(targetPaneId: string, currentPaneId: string): void {
	if (!targetPaneId || !currentPaneId || targetPaneId === currentPaneId) return;
	const targetSession = getTmuxPaneSession(targetPaneId);
	if (!targetSession) return;

	if (targetSession === BG_TMUX_SESSION) {
		tmuxExec(["swap-pane", "-d", "-s", targetPaneId, "-t", currentPaneId]);
	} else {
		tmuxExec(["switch-client", "-t", targetPaneId]);
		tmuxExec(["select-window", "-t", targetPaneId]);
		tmuxExec(["select-pane", "-t", targetPaneId]);
	}
}

function readGroup(parentPaneId: string): BtwGroup | undefined {
	try {
		const raw = fs.readFileSync(groupFilePath(parentPaneId), "utf8");
		const parsed = JSON.parse(raw) as BtwGroup;
		if (!parsed || !Array.isArray(parsed.btws)) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

function writeGroup(group: BtwGroup): void {
	ensureDirs();
	const target = groupFilePath(group.parentPaneId);
	const tmp = `${target}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(group), "utf8");
	fs.renameSync(tmp, target);
}

function pruneGroup(group: BtwGroup): BtwGroup {
	const alive: BtwSlot[] = [];
	for (const slot of group.btws) {
		if (tmuxPaneExists(slot.paneId)) {
			alive.push(slot);
		} else {
			try {
				fs.rmSync(slot.sessionFile, { force: true });
			} catch {
				// ignore
			}
		}
	}
	alive.sort((a, b) => a.slot - b.slot);
	group.btws = alive;
	writeGroup(group);
	return group;
}

function createEphemeralCopy(sourceSessionFile: string | undefined, cwd: string): string {
	ensureDirs();
	const id = `btw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const dest = path.join(BTW_SESSIONS_DIR, `${id}.jsonl`);

	if (sourceSessionFile && fs.existsSync(sourceSessionFile)) {
		fs.copyFileSync(sourceSessionFile, dest);
	} else {
		// Minimal valid session header if parent hasn't written a file yet
		const header = {
			type: "session",
			version: 3,
			id,
			timestamp: new Date().toISOString(),
			cwd,
		};
		fs.writeFileSync(dest, JSON.stringify(header) + "\n", "utf8");
	}
	return dest;
}

export default function (pi: ExtensionAPI) {
	const isBtw = Boolean(process.env.PI_BTW_PARENT_PANE);
	const parentPaneId = process.env.PI_BTW_PARENT_PANE || process.env.TMUX_PANE || "";
	const myBtwSlot = process.env.PI_BTW_SLOT ? Number(process.env.PI_BTW_SLOT) : undefined;
	const myBtwFile = process.env.PI_BTW_FILE;

	const updateStatusIndicator = (ctx: ExtensionContext) => {
		if (!process.env.TMUX || !parentPaneId) return;
		const group = readGroup(parentPaneId);
		if (!group) {
			ctx.ui.setStatus("btw", undefined);
			return;
		}
		const pruned = pruneGroup(group);
		if (isBtw && myBtwSlot) {
			ctx.ui.setStatus("btw", `btw ${myBtwSlot}/${pruned.btws.length} · ctrl+/ cycle · exit→parent`);
		} else if (pruned.btws.length > 0) {
			ctx.ui.setStatus("btw", `btw:${pruned.btws.length}/${MAX_BTWS_PER_SESSION} · ctrl+/`);
		} else {
			ctx.ui.setStatus("btw", undefined);
		}
	};

	const cycleBtw = (ctx: ExtensionContext) => {
		const myPaneId = process.env.TMUX_PANE;
		if (!process.env.TMUX || !myPaneId || !parentPaneId) {
			ctx.ui.notify("Ctrl+/ btw cycling requires tmux", "warning");
			return;
		}

		const group = readGroup(parentPaneId);
		if (!group) {
			ctx.ui.notify("No active /btw threads for this session", "info");
			return;
		}

		const pruned = pruneGroup(group);
		const ring: string[] = [];
		if (tmuxPaneExists(pruned.parentPaneId)) {
			ring.push(pruned.parentPaneId);
		}
		for (const b of pruned.btws) {
			ring.push(b.paneId);
		}

		if (ring.length < 2) {
			ctx.ui.notify("No active /btw threads to cycle to", "info");
			updateStatusIndicator(ctx);
			return;
		}

		const currentIdx = ring.indexOf(myPaneId);
		const nextPaneId = ring[(currentIdx + 1) % ring.length]!;
		swapIntoPane(nextPaneId, myPaneId);
	};

	const cleanupBtwOnExit = () => {
		if (!isBtw) return;
		const myPaneId = process.env.TMUX_PANE;

		// Remove ourselves from the parent's group
		if (parentPaneId) {
			const group = readGroup(parentPaneId);
			if (group) {
				group.btws = group.btws.filter((b) => b.paneId !== myPaneId);
				writeGroup(group);
			}
		}

		// Delete ephemeral session file
		if (myBtwFile) {
			try {
				fs.rmSync(myBtwFile, { force: true });
			} catch {
				// ignore
			}
		}

		// If we're currently visible (not parked in pi-bg), swap the parent back into our pane before exiting
		if (process.env.TMUX && myPaneId && parentPaneId && tmuxPaneExists(parentPaneId)) {
			try {
				const mySession = getTmuxPaneSession(myPaneId);
				if (mySession && mySession !== BG_TMUX_SESSION) {
					swapIntoPane(parentPaneId, myPaneId);
				}
			} catch {
				// ignore if tmux already tore down
			}
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (isBtw && myBtwSlot && parentPaneId) {
			const group = readGroup(parentPaneId);
			if (group) {
				const slot = group.btws.find((b) => b.paneId === process.env.TMUX_PANE);
				if (slot) {
					slot.pid = process.pid;
					writeGroup(group);
				}
			}
		}
		updateStatusIndicator(ctx);
	});

	pi.on("session_shutdown", () => {
		cleanupBtwOnExit();
	});

	// Register Ctrl+/ (and Ctrl+- because in legacy terminals/tmux without extended-keys, Ctrl+/ sends 0x1f which Pi maps to ctrl+-)
	pi.registerShortcut("ctrl+/", {
		description: "Cycle between parent session and /btw side-threads",
		handler: async (ctx) => {
			cycleBtw(ctx);
		},
	});
	pi.registerShortcut("ctrl+-", {
		description: "Cycle between parent session and /btw side-threads (legacy Ctrl+/)",
		handler: async (ctx) => {
			cycleBtw(ctx);
		},
	});

	pi.registerCommand("btw", {
		description: "Fork this chat into an ephemeral side-thread (up to 3 per session; Ctrl+/ to cycle)",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			if (!process.env.TMUX || !process.env.TMUX_PANE) {
				ctx.ui.notify("/btw requires tmux", "error");
				return;
			}

			const myPaneId = process.env.TMUX_PANE;
			const rootParentPaneId = isBtw ? parentPaneId : myPaneId;

			const group: BtwGroup = pruneGroup(
				readGroup(rootParentPaneId) ?? {
					parentPaneId: rootParentPaneId,
					parentPid: process.pid,
					parentSessionFile: ctx.sessionManager.getSessionFile(),
					btws: [],
				},
			);

			if (group.btws.length >= MAX_BTWS_PER_SESSION) {
				ctx.ui.notify(
					`Already at ${MAX_BTWS_PER_SESSION} /btw threads for this session (use Ctrl+/ to switch or exit one)`,
					"warning",
				);
				return;
			}

			// Pick lowest available slot 1..3
			const usedSlots = new Set(group.btws.map((b) => b.slot));
			let slotNum = 1;
			while (usedSlots.has(slotNum) && slotNum <= MAX_BTWS_PER_SESSION) slotNum++;

			const sourceFile = ctx.sessionManager.getSessionFile();
			const ephemeralFile = createEphemeralCopy(sourceFile, ctx.cwd);

			ensureBgTmuxSession();

			const initialPrompt = args.trim();
			const cmdParts = [
				`PI_BTW_PARENT_PANE=${shellQuote(rootParentPaneId)}`,
				`PI_BTW_SLOT=${slotNum}`,
				`PI_BTW_FILE=${shellQuote(ephemeralFile)}`,
				shellQuote(PI_BIN),
				"--session-dir",
				shellQuote(BTW_SESSIONS_DIR),
				"--session",
				shellQuote(ephemeralFile),
			];
			if (initialPrompt) {
				cmdParts.push("--", shellQuote(initialPrompt));
			}

			let newPaneId: string;
			try {
				newPaneId = tmuxExec([
					"new-window",
					"-d",
					"-P",
					"-F",
					"#{pane_id}",
					"-t",
					`${BG_TMUX_SESSION}:`,
					"-c",
					ctx.cwd,
					"-n",
					`btw-${slotNum}`,
					cmdParts.join(" "),
				]);
			} catch (err: any) {
				fs.rmSync(ephemeralFile, { force: true });
				ctx.ui.notify(`Failed to spawn /btw: ${err?.message ?? err}`, "error");
				return;
			}

			group.btws.push({
				slot: slotNum,
				paneId: newPaneId,
				sessionFile: ephemeralFile,
				createdAt: Date.now(),
			});
			group.btws.sort((a, b) => a.slot - b.slot);
			writeGroup(group);

			updateStatusIndicator(ctx);
			swapIntoPane(newPaneId, myPaneId);
		},
	});
}
