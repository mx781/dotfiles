/**
 * Full-screen Session Switcher (/sessions) with background tmux pane parking.
 *
 * - Lists all saved Pi chat threads in a single-line full-screen view.
 * - Triggers: Left arrow (when editor is empty), Ctrl+Z (when editor has text), or /sessions.
 * - Inside tmux: switching sessions parks the current Pi pane in a hidden `pi-bg`
 *   tmux session and swaps the target thread's pane into your active pane via
 *   `tmux swap-pane` — so in-flight turns keep running in the background without aborting.
 * - Outside tmux: falls back to in-process `ctx.switchSession()`.
 */

import {
	CustomEditor,
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionInfo,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REGISTRY_DIR = path.join(os.homedir(), ".pi", "agent", "live-sessions");
const ORDER_FILE = path.join(os.homedir(), ".pi", "agent", "sessions-order.json");
const BG_TMUX_SESSION = "pi-bg";
const PI_BIN = process.env.PI_BIN || path.join(os.homedir(), ".pi", "agent", "bin", "pi");

function loadSessionOrder(): string[] {
	try {
		const parsed = JSON.parse(fs.readFileSync(ORDER_FILE, "utf8"));
		return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function saveSessionOrder(sessions: SessionInfo[]): void {
	try {
		const order = sessions.map((s) => s.path);
		const tmp = `${ORDER_FILE}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(order), "utf8");
		fs.renameSync(tmp, ORDER_FILE);
	} catch {
		// best-effort
	}
}

function applySessionOrder(sessions: SessionInfo[]): SessionInfo[] {
	const savedOrder = loadSessionOrder();
	if (savedOrder.length === 0) {
		return [...sessions].sort((a, b) => b.modified.getTime() - a.modified.getTime());
	}
	const rank = new Map<string, number>();
	savedOrder.forEach((p, idx) => rank.set(p, idx));

	// Newly created / unseen sessions appear at the top (newest first), followed by ordered sessions
	return [...sessions].sort((a, b) => {
		const ra = rank.get(a.path);
		const rb = rank.get(b.path);
		if (ra !== undefined && rb !== undefined) return ra - rb;
		if (ra === undefined && rb !== undefined) return -1;
		if (ra !== undefined && rb === undefined) return 1;
		return b.modified.getTime() - a.modified.getTime();
	});
}

type LiveStatus = "working" | "idle";

interface LiveSessionRecord {
	pid: number;
	sessionFile?: string;
	sessionId: string;
	cwd: string;
	paneId?: string;
	status: LiveStatus;
	updatedAt: number;
}

type ViewAction =
	| { type: "switch"; session: SessionInfo }
	| { type: "new" }
	| { type: "cancel" };

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

function getRecordPath(pid: number): string {
	return path.join(REGISTRY_DIR, `${pid}.json`);
}

function readLiveSessions(): Map<string, LiveSessionRecord> {
	const byFile = new Map<string, LiveSessionRecord>();
	try {
		fs.mkdirSync(REGISTRY_DIR, { recursive: true });
	} catch {
		return byFile;
	}

	let files: string[];
	try {
		files = fs.readdirSync(REGISTRY_DIR).filter((f) => f.endsWith(".json"));
	} catch {
		return byFile;
	}

	for (const file of files) {
		const fullPath = path.join(REGISTRY_DIR, file);
		try {
			const rec = JSON.parse(fs.readFileSync(fullPath, "utf8")) as LiveSessionRecord;
			if (!rec || typeof rec.pid !== "number" || !isPidAlive(rec.pid)) {
				try {
					fs.unlinkSync(fullPath);
				} catch {
					// ignore cleanup race
				}
				continue;
			}
			if (rec.sessionFile) {
				const existing = byFile.get(rec.sessionFile);
				if (!existing || rec.updatedAt > existing.updatedAt) {
					byFile.set(rec.sessionFile, rec);
				}
			}
		} catch {
			// ignore mid-write / malformed files
		}
	}
	return byFile;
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
		const out = tmuxExec(["display-message", "-p", "-t", paneId, "#{pane_id}"]);
		return out === paneId;
	} catch {
		return false;
	}
}

function getTmuxPaneWindowInfo(paneId: string): { sessionName: string; windowId: string } | undefined {
	try {
		const out = tmuxExec(["display-message", "-p", "-t", paneId, "#{session_name}\t#{window_id}"]);
		const [sessionName, windowId] = out.split("\t");
		if (!sessionName || !windowId) return undefined;
		return { sessionName, windowId };
	} catch {
		return undefined;
	}
}

function ensureBgTmuxSession(): void {
	try {
		tmuxExec(["has-session", "-t", BG_TMUX_SESSION]);
	} catch {
		// Create detached background session with a harmless placeholder pane that won't exit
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

function spawnPiInBg(cwd: string, sessionPath?: string): string {
	ensureBgTmuxSession();
	const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
	const cmd = sessionPath
		? `${shellQuote(PI_BIN)} --session ${shellQuote(sessionPath)}`
		: shellQuote(PI_BIN);

	const paneId = tmuxExec([
		"new-window",
		"-d",
		"-P",
		"-F",
		"#{pane_id}",
		"-t",
		`${BG_TMUX_SESSION}:`,
		"-c",
		effectiveCwd,
		"-n",
		path.basename(effectiveCwd) || "pi",
		cmd,
	]);
	return paneId;
}

function swapIntoCurrentPane(targetPaneId: string): void {
	const currentPaneId = process.env.TMUX_PANE;
	if (!currentPaneId || targetPaneId === currentPaneId) return;

	const targetInfo = getTmuxPaneWindowInfo(targetPaneId);
	if (!targetInfo) return;

	// If target pane is in a normal (non-pi-bg) tmux session/window, just focus it
	// instead of stealing it out of another visible layout; if it's in pi-bg, swap it in.
	if (targetInfo.sessionName === BG_TMUX_SESSION) {
		tmuxExec(["swap-pane", "-d", "-s", targetPaneId, "-t", currentPaneId]);
	} else {
		tmuxExec(["switch-client", "-t", targetPaneId]);
		tmuxExec(["select-window", "-t", targetPaneId]);
		tmuxExec(["select-pane", "-t", targetPaneId]);
	}
}

function formatRelativeTime(date: Date): string {
	const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
	if (diffSec < 60) return "just now";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m ago`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h ago`;
	const days = Math.floor(hrs / 24);
	if (days < 30) return `${days}d ago`;
	return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function shortenPath(p: string): string {
	if (!p) return "";
	const home = os.homedir();
	if (p === home) return "~";
	if (p.startsWith(home + path.sep)) return "~" + p.slice(home.length);
	return p;
}

function cleanSnippet(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function padLine(line: string, width: number): string {
	const truncated = truncateToWidth(line, width);
	const vis = visibleWidth(truncated);
	if (vis >= width) return truncated;
	return truncated + " ".repeat(width - vis);
}

class SessionsViewComponent implements Component {
	private selectedIndex = 0;
	private scrollOffset = 0;
	private allProjects = true;
	private liveSessions: Map<string, LiveSessionRecord>;
	private timer: ReturnType<typeof setInterval> | undefined;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: { matches(data: string, id: string): boolean },
		private readonly allSessions: SessionInfo[],
		private readonly currentCwd: string,
		private readonly currentSessionFile: string | undefined,
		private readonly done: (action: ViewAction) => void,
	) {
		this.liveSessions = readLiveSessions();
		const currentIdx = this.filteredSessions.findIndex((s) => s.path === currentSessionFile);
		if (currentIdx >= 0) this.selectedIndex = currentIdx;

		this.timer = setInterval(() => {
			this.liveSessions = readLiveSessions();
			this.invalidate();
			this.tui.requestRender();
		}, 1000);
	}

	private dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	private finish(action: ViewAction): void {
		this.dispose();
		this.done(action);
	}

	private get filteredSessions(): SessionInfo[] {
		if (this.allProjects) return this.allSessions;
		return this.allSessions.filter((s) => s.cwd === this.currentCwd);
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	private moveSelected(delta: -1 | 1): void {
		const items = this.filteredSessions;
		if (items.length < 2) return;
		const nextIndex = this.selectedIndex + delta;
		if (nextIndex < 0 || nextIndex >= items.length) return;

		const current = items[this.selectedIndex]!;
		const neighbor = items[nextIndex]!;
		const idxA = this.allSessions.findIndex((s) => s.path === current.path);
		const idxB = this.allSessions.findIndex((s) => s.path === neighbor.path);
		if (idxA < 0 || idxB < 0) return;

		this.allSessions[idxA] = neighbor;
		this.allSessions[idxB] = current;
		this.selectedIndex = nextIndex;
		saveSessionOrder(this.allSessions);
		this.invalidate();
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		const items = this.filteredSessions;

		if (
			this.keybindings.matches(data, "tui.select.cancel") ||
			matchesKey(data, "escape") ||
			data === "q"
		) {
			this.finish({ type: "cancel" });
			return;
		}

		if (matchesKey(data, "shift+up") || data === "K") {
			this.moveSelected(-1);
			return;
		}

		if (matchesKey(data, "shift+down") || data === "J") {
			this.moveSelected(1);
			return;
		}

		if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
			if (items.length > 0) {
				this.selectedIndex = (this.selectedIndex - 1 + items.length) % items.length;
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
			if (items.length > 0) {
				this.selectedIndex = (this.selectedIndex + 1) % items.length;
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		if (this.keybindings.matches(data, "tui.select.pageUp")) {
			if (items.length > 0) {
				this.selectedIndex = Math.max(0, this.selectedIndex - 10);
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		if (this.keybindings.matches(data, "tui.select.pageDown")) {
			if (items.length > 0) {
				this.selectedIndex = Math.min(items.length - 1, this.selectedIndex + 10);
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		if (
			this.keybindings.matches(data, "tui.select.confirm") ||
			matchesKey(data, "enter") ||
			matchesKey(data, "right") ||
			data === "l"
		) {
			const target = items[this.selectedIndex];
			if (target) {
				this.finish({ type: "switch", session: target });
			} else {
				this.finish({ type: "cancel" });
			}
			return;
		}

		if (matchesKey(data, "tab")) {
			this.allProjects = !this.allProjects;
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			const nextItems = this.filteredSessions;
			const currentIdx = nextItems.findIndex((s) => s.path === this.currentSessionFile);
			if (currentIdx >= 0) this.selectedIndex = currentIdx;
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "ctrl+n") || data === "n") {
			this.finish({ type: "new" });
			return;
		}
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		const termRows = this.tui.terminal.rows || 24;
		const t = this.theme;
		const innerWidth = Math.max(20, width - 4);
		const items = this.filteredSessions;
		const lines: string[] = [];

		let workingCount = 0;
		for (const rec of this.liveSessions.values()) {
			if (rec.status === "working") workingCount++;
		}

		// Header
		lines.push("");
		const scopeLabel = this.allProjects ? "All projects" : shortenPath(this.currentCwd);
		const titleLeft = `  ${t.bold(t.fg("accent", "Sessions"))}  ${t.fg("dim", scopeLabel)}`;
		const countStr =
			workingCount > 0
				? `${items.length} sessions · ${workingCount} working`
				: `${items.length} ${items.length === 1 ? "session" : "sessions"}`;
		const titleRight = t.fg("dim", `${countStr}  `);
		const headerGap = Math.max(1, width - visibleWidth(titleLeft) - visibleWidth(titleRight));
		lines.push(padLine(titleLeft + " ".repeat(headerGap) + titleRight, width));
		lines.push(padLine("  " + t.fg("border", "─".repeat(innerWidth)), width));
		lines.push("");

		// Body (1 line per session)
		const bodyHeight = Math.max(4, termRows - 7);
		const maxVisibleItems = Math.max(1, bodyHeight);

		if (this.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.selectedIndex;
		} else if (this.selectedIndex >= this.scrollOffset + maxVisibleItems) {
			this.scrollOffset = this.selectedIndex - maxVisibleItems + 1;
		}

		if (items.length === 0) {
			lines.push(padLine("  " + t.fg("dim", "No sessions found."), width));
		} else {
			const visible = items.slice(this.scrollOffset, this.scrollOffset + maxVisibleItems);
			for (let i = 0; i < visible.length; i++) {
				const s = visible[i]!;
				const idx = this.scrollOffset + i;
				const isSelected = idx === this.selectedIndex;
				const isCurrent = s.path === this.currentSessionFile;
				const live = this.liveSessions.get(s.path);

				const pointer = isSelected ? t.fg("accent", "❯ ") : "  ";
				let statusDot = "  ";
				if (live?.status === "working") {
					statusDot = t.fg("warning", "● ");
				} else if (isCurrent) {
					statusDot = t.fg("accent", "◆ ");
				} else if (live) {
					statusDot = t.fg("success", "○ ");
				}

				const rawTitle =
					s.name?.trim() ||
					cleanSnippet(s.firstMessage || "") ||
					"(empty session)";

				const dirName = s.cwd ? path.basename(s.cwd) || s.cwd : "";
				const timeStr = formatRelativeTime(s.modified);
				const rightParts = [dirName, `${s.messageCount}m`, timeStr].filter(Boolean).join(" · ");
				const rightMeta = t.fg("dim", `  ${rightParts}  `);

				const rightWidth = visibleWidth(rightMeta);
				const prefixWidth = 6; // "  ❯ ● "
				const maxTitleWidth = Math.max(10, width - prefixWidth - rightWidth - 1);
				const truncatedTitle = truncateToWidth(rawTitle, maxTitleWidth);
				const titleStyled = isSelected
					? t.bold(t.fg("text", truncatedTitle))
					: t.fg("text", truncatedTitle);

				const left = `  ${pointer}${statusDot}${titleStyled}`;
				const gap = Math.max(1, width - visibleWidth(left) - rightWidth);
				const row = padLine(left + " ".repeat(gap) + rightMeta, width);

				lines.push(isSelected ? t.bg("selectedBg", row) : row);
			}
		}

		// Fill remaining rows so overlay cleanly covers the full screen
		while (lines.length < termRows - 3) {
			lines.push(padLine("", width));
		}

		// Footer
		lines.push(padLine("  " + t.fg("border", "─".repeat(innerWidth)), width));
		const footer = "↑/↓ navigate · shift+↑/↓ reorder · →/enter open · tab all/cwd · n new · esc close";
		lines.push(padLine("  " + t.fg("dim", footer), width));
		lines.push(padLine("", width));

		this.cachedWidth = width;
		this.cachedLines = lines.slice(0, termRows);
		return this.cachedLines;
	}
}

class SessionsTriggerEditor extends CustomEditor {
	constructor(
		tui: TUI,
		theme: any,
		keybindings: any,
		private readonly onTriggerSessions: () => void,
	) {
		super(tui, theme, keybindings, { embedWorkingStatus: true });
	}

	override handleInput(data: string): void {
		const isEmpty = this.getText().length === 0;
		if (isEmpty && matchesKey(data, "left")) {
			this.onTriggerSessions();
			return;
		}
		if (!isEmpty && matchesKey(data, "ctrl+z")) {
			this.onTriggerSessions();
			return;
		}
		super.handleInput(data);
	}
}

export default function (pi: ExtensionAPI) {
	let status: LiveStatus = "idle";
	let lastCtx: ExtensionContext | undefined;

	const writeLiveState = (ctx?: ExtensionContext) => {
		if (process.env.PI_BTW_PARENT_PANE) return; // Don't register ephemeral /btw threads
		const activeCtx = ctx ?? lastCtx;
		if (!activeCtx) return;
		lastCtx = activeCtx;

		try {
			fs.mkdirSync(REGISTRY_DIR, { recursive: true });
			const record: LiveSessionRecord = {
				pid: process.pid,
				sessionFile: activeCtx.sessionManager.getSessionFile(),
				sessionId: activeCtx.sessionManager.getSessionId(),
				cwd: activeCtx.cwd,
				paneId: process.env.TMUX_PANE,
				status,
				updatedAt: Date.now(),
			};
			const target = getRecordPath(process.pid);
			const tmp = `${target}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(record), "utf8");
			fs.renameSync(tmp, target);
		} catch {
			// best-effort
		}
	};

	const removeLiveState = () => {
		try {
			fs.unlinkSync(getRecordPath(process.pid));
		} catch {
			// already gone
		}
	};

	pi.on("session_start", (_event, ctx) => {
		status = "idle";
		writeLiveState(ctx);

		if (ctx.mode !== "tui") return;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = new SessionsTriggerEditor(tui, theme, keybindings, () => {
				const savedText = editor.getText();
				editor.onSubmit?.("/sessions");
				if (savedText.length > 0) {
					editor.setText(savedText);
				}
			});
			return editor;
		});
	});

	pi.on("agent_start", (_event, ctx) => {
		status = "working";
		writeLiveState(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		status = "idle";
		writeLiveState(ctx);
	});

	pi.on("session_shutdown", () => {
		removeLiveState();
	});

	pi.registerCommand("sessions", {
		description: "Full-screen view to switch between chat sessions",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/sessions requires interactive TUI mode", "error");
				return;
			}

			// Refresh our own live record (e.g. if sessionFile was just created after first message)
			writeLiveState(ctx);

			const sessions = applySessionOrder(await SessionManager.listAll());

			const currentSessionFile = ctx.sessionManager.getSessionFile();

			const action = await ctx.ui.custom<ViewAction>(
				(tui, theme, keybindings, done) =>
					new SessionsViewComponent(
						tui,
						theme,
						keybindings,
						sessions,
						ctx.cwd,
						currentSessionFile,
						done,
					),
				{
					overlay: true,
					overlayOptions: {
						anchor: "top-left",
						width: "100%",
						maxHeight: "100%",
						margin: 0,
					},
				},
			);

			if (action.type === "cancel") return;

			const inTmux = Boolean(process.env.TMUX && process.env.TMUX_PANE);

			if (action.type === "new") {
				if (inTmux) {
					try {
						const newPane = spawnPiInBg(ctx.cwd);
						swapIntoCurrentPane(newPane);
					} catch (err: any) {
						ctx.ui.notify(`tmux spawn failed: ${err?.message ?? err}`, "error");
					}
					return;
				}
				await ctx.newSession();
				return;
			}

			if (action.session.path === currentSessionFile) return;

			if (inTmux) {
				try {
					const liveMap = readLiveSessions();
					const live = liveMap.get(action.session.path);

					if (live?.paneId && tmuxPaneExists(live.paneId)) {
						swapIntoCurrentPane(live.paneId);
						return;
					}

					const targetPane = spawnPiInBg(action.session.cwd || ctx.cwd, action.session.path);
					swapIntoCurrentPane(targetPane);
				} catch (err: any) {
					ctx.ui.notify(`tmux switch failed: ${err?.message ?? err}`, "error");
				}
				return;
			}

			await ctx.switchSession(action.session.path);
		},
	});
}
