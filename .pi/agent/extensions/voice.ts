/**
 * Voice mode for pi — local push-to-talk dictation with live streaming transcription.
 *
 *   Hold Space                 → record while held; text streams into the editor live,
 *                                finalised on release. Works with or without text typed
 *                                (a normal tap still types a space, instantly).
 *   Ctrl+Space                 → toggle recording on/off
 *   Enter while recording      → finish and submit
 *   Esc while recording        → cancel (removes the dictated text)
 *   /voice                     → status · /voice start|stop|restart · /voice autosubmit
 *
 * Release detection: X11 key-state polling (~/.pi/agent/voice/x11-keywatch) — exact,
 * independent of tmux / terminal. Falls back to the OS key-repeat heuristic when X11
 * isn't reachable, and honours Kitty-protocol key-release events if present.
 *
 * Audio: pw-record --raw (fallback arecord) → 16 kHz mono s16 PCM, kept in memory.
 * STT:   local faster-whisper daemon (~/.pi/agent/voice/stt-server.sh) on 127.0.0.1:8178,
 *        shared by all pi instances, auto-started. Audio never leaves the box.
 * Live:  the uncommitted audio tail is re-transcribed whenever the previous pass finishes;
 *        the dictated region in the editor is rewritten in place, so words can change as
 *        Whisper gets more context. On long dictations, segments that stay stable across
 *        passes are committed and their audio dropped, keeping each pass fast.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const VOICE_DIR = path.join(os.homedir(), ".pi", "agent", "voice");
const SERVER_SH = path.join(VOICE_DIR, "stt-server.sh");
const KEYWATCH = path.join(VOICE_DIR, "x11-keywatch");
const SERVER_LOG = path.join(os.tmpdir(), "pi-voice-stt.log");
const PORT = Number(process.env.PI_VOICE_PORT || 8178);
const BASE_URL = `http://127.0.0.1:${PORT}`;

const TOGGLE_KEY = process.env.PI_VOICE_TOGGLE_KEY || "ctrl+space";
/** How long Space must be physically held (X11) before it counts as push-to-talk. */
const HOLD_CONFIRM_MS = Number(process.env.PI_VOICE_HOLD_MS || 220);
/** Hold-to-talk also when the editor already has text (0 = only when empty). */
const HOLD_WITH_TEXT = process.env.PI_VOICE_HOLD_WITH_TEXT !== "0";
/** Live partial transcripts (0 = transcribe once on release). */
const LIVE = process.env.PI_VOICE_LIVE !== "0";
/** Without X11: max wait for the first OS key-repeat (xset repeat delay is 660ms here). */
const REPEAT_WAIT_MS = 1000;
/** Without X11: stop when repeats pause for this long. */
const DEADMAN_MS = 300;
const MIN_RECORDING_MS = 350;

const BYTES_PER_SEC = 16000 * 2;
const LIVE_MIN_AUDIO_S = 0.6; // first partial once we have this much audio
const LIVE_MIN_NEW_S = 0.25; // and at least this much new audio since the last pass
const COMMIT_AFTER_S = 18; // start committing stable segments once the tail exceeds this
const COMMIT_MARGIN_S = 4; // never commit segments ending this close to the live edge
const FORCE_COMMIT_S = 28; // commit even unstable segments beyond this tail length

const WIDGET_ID = "voice";

const DEBUG_LOG = process.env.PI_VOICE_DEBUG ? path.join(os.tmpdir(), "pi-voice-debug.log") : undefined;
const dbg = (msg: string) => {
	if (DEBUG_LOG) fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`);
};

type Phase = "idle" | "pending" | "hold" | "toggle" | "finalizing";

interface EditorLike {
	getText(): string;
	getLines?(): string[];
	getCursor?(): { line: number; col: number };
	insertTextAtCursor(text: string): void;
	handleInput(data: string): void;
	invalidate?(): void;
	onChange?: (text: string) => void;
}

interface Segment {
	start: number;
	end: number;
	text: string;
}

function isMainEditor(c: unknown): c is EditorLike {
	// CustomEditor (incl. subclasses from other extensions); dialogs/overlays don't have actionHandlers.
	return (
		!!c &&
		typeof (c as any).insertTextAtCursor === "function" &&
		typeof (c as any).getText === "function" &&
		(c as any).actionHandlers instanceof Map
	);
}

const whichCache = new Map<string, boolean>();
function which(bin: string): boolean {
	let hit = whichCache.get(bin);
	if (hit === undefined) {
		try {
			execFileSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" });
			hit = true;
		} catch {
			hit = false;
		}
		whichCache.set(bin, hit);
	}
	return hit;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const joinText = (a: string, b: string) => clean(`${a} ${b}`);

function wavFromPcm(pcm: Buffer): Buffer {
	const h = Buffer.alloc(44);
	h.write("RIFF", 0);
	h.writeUInt32LE(36 + pcm.length, 4);
	h.write("WAVE", 8);
	h.write("fmt ", 12);
	h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20); // PCM
	h.writeUInt16LE(1, 22); // mono
	h.writeUInt32LE(16000, 24);
	h.writeUInt32LE(BYTES_PER_SEC, 28);
	h.writeUInt16LE(2, 32);
	h.writeUInt16LE(16, 34);
	h.write("data", 36);
	h.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([h, pcm]);
}

// ── STT server ───────────────────────────────────────────────────────────────

type Probe = "ready" | "loading" | "down";

/** Health payload; undefined if not answering. Also records readiness in `serverReady`. */
let serverReady = false;
let lastProbeAt = 0;
async function health(timeoutMs = 600): Promise<{ probe: Probe; info?: any }> {
	lastProbeAt = Date.now();
	try {
		const r = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(timeoutMs) });
		if (r.ok) {
			const info: any = await r.json();
			serverReady = true;
			return { probe: "ready", info };
		}
		serverReady = false;
		return { probe: "down" };
	} catch (err: any) {
		// The daemon binds its port before loading the model, so a timeout means "loading"
		// (or briefly busy, if it was ready before); only a refused connection means "down".
		if (err?.name === "TimeoutError") return { probe: serverReady ? "ready" : "loading" };
		serverReady = false;
		return { probe: "down" };
	}
}

let serverStarting: Promise<boolean> | undefined;
let serverStartingSince = 0;

/** Spawns the daemon; the returned function tells whether that process has exited. */
function spawnServer(): () => boolean {
	if (!fs.existsSync(SERVER_SH)) throw new Error(`missing ${SERVER_SH}`);
	const out = fs.openSync(SERVER_LOG, "a");
	const child = spawn(SERVER_SH, [], { detached: true, stdio: ["ignore", out, out] });
	let exited = false;
	child.once("exit", () => (exited = true));
	child.once("error", () => (exited = true));
	child.unref();
	fs.closeSync(out);
	return () => exited;
}

/**
 * Ensure the shared daemon is up; spawns it if needed. Safe to call concurrently.
 * Resolves false as soon as the daemon dies. The wait is long because the first start
 * downloads the model, so never await this while holding the user's input.
 */
function ensureServer(maxWaitMs = 30 * 60_000): Promise<boolean> {
	if (serverStarting) return serverStarting;
	serverStartingSince = Date.now();
	serverStarting = (async () => {
		let { probe } = await health();
		if (probe === "ready") return true;
		// If another pi is already loading one, just wait for it. If we race, ours exits with EADDRINUSE.
		const exited = probe === "down" ? spawnServer() : () => true;
		const deadline = Date.now() + maxWaitMs;
		while (Date.now() < deadline) {
			const gone = exited(); // sample before probing, so a racing winner is seen as listening
			({ probe } = await health(1500));
			if (probe === "ready") return true;
			if (probe === "down" && gone) return false;
			await new Promise((r) => setTimeout(r, 500).unref());
		}
		return false;
	})().finally(() => {
		serverStarting = undefined;
	});
	return serverStarting;
}

async function transcribe(pcm: Buffer, prompt?: string): Promise<{ text: string; segments: Segment[]; ms: number }> {
	const headers: Record<string, string> = { "Content-Type": "audio/wav" };
	if (prompt) headers["X-Prompt"] = encodeURIComponent(prompt.slice(-400));
	const r = await fetch(`${BASE_URL}/inference`, {
		method: "POST",
		headers,
		body: wavFromPcm(pcm),
		signal: AbortSignal.timeout(120_000),
	});
	const j: any = await r.json();
	if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
	return { text: clean(String(j.text ?? "")), segments: Array.isArray(j.segments) ? j.segments : [], ms: Number(j.ms ?? 0) };
}

// ── Recorder (raw PCM into memory) ───────────────────────────────────────────

class Recorder {
	readonly startedAt = Date.now();
	private chunks: Buffer[] = [];
	private total = 0;
	private proc: ChildProcess;
	private exited: Promise<void>;

	constructor() {
		const args = ["--format", "s16", "--rate", "16000", "--channels", "1"];
		const testAudio = process.env.PI_VOICE_TEST_AUDIO; // debug: stream a file in real time instead of the mic
		this.proc = testAudio
			? spawn("ffmpeg", ["-loglevel", "quiet", "-re", "-i", testAudio, "-f", "s16le", "-ar", "16000", "-ac", "1", "-"], {
					stdio: ["ignore", "pipe", "ignore"],
				})
			: which("pw-record")
			? spawn("pw-record", ["--raw", ...args, "-"], { stdio: ["ignore", "pipe", "ignore"] })
			: spawn("arecord", ["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1", "-"], {
					stdio: ["ignore", "pipe", "ignore"],
				});
		this.proc.stdout!.on("data", (b: Buffer) => {
			this.chunks.push(b);
			this.total += b.length;
		});
		this.exited = new Promise((res) => {
			this.proc.once("close", () => res());
			this.proc.once("error", () => res());
		});
	}

	get bytes(): number {
		return this.total & ~1;
	}

	get elapsedMs(): number {
		return Date.now() - this.startedAt;
	}

	/** PCM from byte offset `from` to now (sample-aligned). */
	pcm(from = 0): Buffer {
		if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
		const all = this.chunks[0] ?? Buffer.alloc(0);
		return all.subarray(from & ~1, all.length & ~1);
	}

	async stop(): Promise<void> {
		this.kill();
		const t = setTimeout(() => this.proc.kill("SIGKILL"), 1500);
		await this.exited;
		clearTimeout(t);
	}

	kill(): void {
		if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGINT");
	}
}

// ── X11 key watcher ──────────────────────────────────────────────────────────

class KeyWatch {
	state: "unknown" | "down" | "up" = "unknown";
	failed = false;
	private proc?: ChildProcess;

	constructor(onChange: (state: "down" | "up") => void, onFail: () => void) {
		if (!fs.existsSync(KEYWATCH)) {
			this.failed = true;
			return;
		}
		const env = { ...process.env, DISPLAY: process.env.DISPLAY || ":0" };
		const proc = spawn(KEYWATCH, ["space", "12"], { env, stdio: ["pipe", "pipe", "ignore"] });
		this.proc = proc;
		let buf = "";
		proc.stdout!.setEncoding("utf8");
		proc.stdout!.on("data", (chunk: string) => {
			buf += chunk;
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line === "down" || line === "up") {
					this.state = line;
					onChange(line);
				}
			}
		});
		proc.once("error", () => {
			this.failed = true;
			onFail();
		});
		proc.once("exit", (code) => {
			if (code !== 0 && this.state === "unknown") {
				this.failed = true;
				onFail();
			}
		});
	}

	stop(): void {
		try {
			this.proc?.stdin?.end();
			this.proc?.kill("SIGTERM");
		} catch {
			// ignore
		}
	}
}

// ── Live region: a span of editor text we own and rewrite in place ───────────

class LiveRegion {
	/** false once we can't safely rewrite (editor internals changed / user edited the span). */
	ok = true;
	private started = false;
	private line = 0;
	private col = 0;
	private current = "";
	private readonly prefix: string;
	private readonly suffix: string;

	constructor(private readonly ed: EditorLike) {
		const lines = ed.getLines?.();
		const cur = ed.getCursor?.();
		const lineText = lines && cur ? (lines[cur.line] ?? "") : "";
		const before = cur ? lineText.slice(0, cur.col) : "";
		const after = cur ? lineText.slice(cur.col) : "";
		this.prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
		this.suffix = after.length > 0 && !/^\s/.test(after) ? " " : "";
		const st = (ed as any).state;
		if (!st || !Array.isArray(st.lines) || typeof st.cursorCol !== "number") this.ok = false;
	}

	get text(): string {
		return this.current;
	}

	/** Replace the owned span with `text` (already cleaned). Returns false if it couldn't. */
	set(text: string): boolean {
		const next = text ? this.prefix + text + this.suffix : "";
		if (!this.started) {
			if (!next) return true;
			const cur = this.ed.getCursor?.();
			if (!cur) return (this.ok = false);
			this.line = cur.line;
			this.col = cur.col;
			this.ed.insertTextAtCursor(next); // one undo snapshot for the whole dictation
			this.started = true;
			this.current = next;
			this.placeCursor();
			return true;
		}
		if (!this.ok) return false;
		if (next === this.current) return true;
		const st = (this.ed as any).state;
		const lineText: string | undefined = st?.lines?.[this.line];
		if (typeof lineText !== "string" || lineText.slice(this.col, this.col + this.current.length) !== this.current) {
			return (this.ok = false);
		}
		st.lines[this.line] = lineText.slice(0, this.col) + next + lineText.slice(this.col + this.current.length);
		this.current = next;
		this.placeCursor();
		this.ed.onChange?.(this.ed.getText());
		this.ed.invalidate?.();
		return true;
	}

	/** Cursor sits right after the dictated words (before any suffix space). */
	private placeCursor(): void {
		const st = (this.ed as any).state;
		if (!st || !this.ok) return;
		st.cursorLine = this.line;
		const col = this.col + this.current.length - (this.current ? this.suffix.length : 0);
		if (typeof (this.ed as any).setCursorCol === "function") (this.ed as any).setCursorCol(col);
		else st.cursorCol = col;
	}
}

// ── Dictation session ────────────────────────────────────────────────────────

class Dictation {
	rec?: Recorder;
	region?: LiveRegion;
	committedText = "";
	committedBytes = 0;
	partial = "";
	inflight = false;
	lastSentBytes = 0;
	prevSegs: Segment[] = [];
	dead = false;
	submitOnFinish = false;
	lastMs = 0;

	constructor(readonly editor: EditorLike | undefined) {}

	get display(): string {
		return joinText(this.committedText, this.partial);
	}
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	let tui: TUI | undefined;
	let theme: Theme | undefined;
	let phase: Phase = "idle";
	let dict: Dictation | undefined;
	let keywatch: KeyWatch | undefined;
	let timers: ReturnType<typeof setTimeout>[] = [];
	let ticker: ReturnType<typeof setInterval> | undefined;
	let message: { text: string; kind: "info" | "error"; until: number } | undefined;
	let unsubscribeInput: (() => void) | undefined;
	let autoSubmit = process.env.PI_VOICE_AUTOSUBMIT === "1";
	/** Swallow trailing OS key-repeats after a hold ended early (Enter/Esc while still holding). */
	let swallowSpacesUntil = 0;
	/** The user tried to dictate too early and is waiting to hear when voice is ready. */
	let announceReady = false;

	const render = () => tui?.requestRender();

	const clearTimers = () => {
		for (const t of timers) clearTimeout(t);
		timers = [];
	};
	const after = (ms: number, fn: () => void) => {
		timers.push(setTimeout(fn, ms));
	};

	const flash = (text: string, kind: "info" | "error" = "info", ms = 3000) => {
		message = { text, kind, until: Date.now() + ms };
		render();
		setTimeout(render, ms + 20);
	};

	const startTicker = () => {
		if (!ticker) ticker = setInterval(tick, 100);
	};
	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	};

	const stopKeywatch = () => {
		keywatch?.stop();
		keywatch = undefined;
	};

	const reset = () => {
		clearTimers();
		stopTicker();
		stopKeywatch();
		if (dict) dict.dead = true;
		dict = undefined;
		phase = "idle";
		render();
	};

	const focusedEditor = (): EditorLike | undefined => {
		const f = tui?.getFocusedComponent();
		return isMainEditor(f) ? f : undefined;
	};

	const isRecording = () => phase === "hold" || phase === "toggle";

	// ── recording lifecycle ──

	const startRecorder = (d: Dictation) => {
		if (!d.rec) d.rec = new Recorder();
	};

	/** Readiness gate: if the daemon can't transcribe yet, say so and start it in the background. */
	const refuseUntilReady = () => {
		const waited = serverStarting ? ` (${Math.round((Date.now() - serverStartingSince) / 1000)}s)` : "";
		flash(`voice isn't ready yet: speech model loading${waited}`);
		if (announceReady) return;
		announceReady = true;
		ensureServer()
			.then((ok) => {
				if (ok) flash("voice ready: hold Space to talk");
				else flash(`speech server failed to start (see ${SERVER_LOG})`, "error", 8000);
			})
			.catch((err) => flash(`speech server failed to start: ${err?.message ?? err}`, "error", 8000))
			.finally(() => {
				announceReady = false;
			});
	};

	const cancel = (note?: string) => {
		const d = dict;
		if (d) {
			d.rec?.kill();
			d.region?.set(""); // remove anything we streamed in
		}
		reset();
		if (note) flash(note);
	};

	const enterHold = () => {
		const d = dict;
		if (!d) return;
		clearTimers();
		// The space was typed optimistically — take it back now that it's a hold.
		const ed = d.editor;
		if (ed && d.region === undefined) {
			const lines = ed.getLines?.();
			const cur = ed.getCursor?.();
			if (lines && cur && cur.col > 0 && lines[cur.line]?.[cur.col - 1] === " ") ed.handleInput("\x7f");
		}
		if (!serverReady) {
			reset();
			swallowSpacesUntil = Date.now() + REPEAT_WAIT_MS; // Space is still held: eat its key-repeats
			refuseUntilReady();
			return;
		}
		if (ed) d.region = new LiveRegion(ed);
		startRecorder(d);
		phase = "hold";
		startTicker();
		if (!x11Tracking()) armDeadman();
		render();
	};

	/** True when X11 is reliably reporting the physical Space state (no dead-man timer needed). */
	const x11Tracking = () => !!keywatch && !keywatch.failed && keywatch.state === "down";

	const armDeadman = () => {
		clearTimers();
		after(DEADMAN_MS, () => void finish());
	};

	/** Space was a tap: it's already typed; just drop any speculative capture. */
	const resolveAsTap = () => {
		dict?.rec?.kill();
		reset();
	};

	const showText = (d: Dictation) => {
		const text = d.display;
		if (d.region?.ok) d.region.set(text);
		render();
	};

	/** Live loop: re-transcribe the uncommitted tail whenever the previous pass is done. */
	const tick = () => {
		render();
		const d = dict;
		if (!LIVE || !d || !d.rec || !isRecording() || d.inflight) return;
		const tailBytes = d.rec.bytes - d.committedBytes;
		if (tailBytes < LIVE_MIN_AUDIO_S * BYTES_PER_SEC) return;
		if (d.rec.bytes - d.lastSentBytes < LIVE_MIN_NEW_S * BYTES_PER_SEC) return;
		if (!serverReady) return;
		d.inflight = true;
		d.lastSentBytes = d.rec.bytes;
		const base = d.committedBytes;
		const pcm = d.rec.pcm(base);
		transcribe(pcm, d.committedText || undefined)
			.then((r) => {
				if (d.dead || !isRecording() || d.committedBytes !== base) return;
				d.lastMs = r.ms;
				d.partial = r.text;
				dbg(`partial tail=${(pcm.length / BYTES_PER_SEC).toFixed(1)}s ${r.ms}ms segs=${r.segments.length}`);
				maybeCommit(d, r.segments, pcm.length / BYTES_PER_SEC);
				showText(d);
			})
			.catch(() => {})
			.finally(() => {
				d.inflight = false;
			});
	};

	/** Commit leading segments that are stable across passes and well behind the live edge. */
	const maybeCommit = (d: Dictation, segs: Segment[], tailSec: number) => {
		const prev = d.prevSegs;
		d.prevSegs = segs;
		if (tailSec < COMMIT_AFTER_S) return;
		const force = tailSec >= FORCE_COMMIT_S;
		let n = 0;
		while (n < segs.length - 1) {
			const s = segs[n]!;
			if (s.end > tailSec - COMMIT_MARGIN_S) break;
			const stable = prev[n] && clean(prev[n]!.text) === clean(s.text);
			if (!stable && !force) break;
			n++;
		}
		if (n === 0) return;
		const done = segs.slice(0, n);
		d.committedText = joinText(d.committedText, done.map((s) => s.text).join(" "));
		d.committedBytes += Math.floor(done[n - 1]!.end * 16000) * 2;
		d.partial = clean(segs.slice(n).map((s) => s.text).join(" "));
		d.prevSegs = [];
		dbg(`commit ${n} seg(s) up to ${done[n - 1]!.end}s force=${force}: "${done.map((s) => s.text).join(" ")}"`);
	};

	const finish = async (opts: { submit?: boolean } = {}) => {
		if (!isRecording() || !dict?.rec) return;
		const d = dict;
		const rec = d.rec!;
		if (opts.submit) d.submitOnFinish = true;
		clearTimers();
		stopKeywatch();
		phase = "finalizing";
		render();

		await rec.stop();
		if (d.dead) return;
		const tail = rec.pcm(d.committedBytes);
		if (rec.bytes < (MIN_RECORDING_MS / 1000) * BYTES_PER_SEC && !d.committedText) {
			cancel("too short — hold longer");
			return;
		}
		try {
			// Never wait for a (re)start here: input is blocked while finalizing.
			if ((await health(2000)).probe !== "ready") {
				void ensureServer().catch(() => {});
				throw new Error("speech server went away; restarting it, try again shortly");
			}
			if (d.dead) return;
			const r = tail.length >= 0.2 * BYTES_PER_SEC ? await transcribe(tail, d.committedText || undefined) : undefined;
			if (d.dead) return;
			d.partial = r?.text ?? "";
			const finalText = d.display;
			dbg(`final tail=${(tail.length / BYTES_PER_SEC).toFixed(1)}s ${r?.ms}ms: "${finalText}"`);
			const ed = d.editor ?? focusedEditor();
			const submit = d.submitOnFinish || autoSubmit;
			reset();
			if (!finalText) {
				d.region?.set("");
				flash("heard nothing");
				return;
			}
			if (d.region?.ok) d.region.set(finalText);
			else if (ed) {
				// couldn't stream in place → insert once now
				const region = new LiveRegion(ed);
				region.set(finalText);
			} else {
				flash(`editor unavailable — "${finalText}"`, "error", 8000);
				return;
			}
			render();
			flash(`✓ ${(rec.bytes / BYTES_PER_SEC).toFixed(1)}s audio${r ? ` · final ${r.ms}ms` : ""}`, "info", 1500);
			if (submit && ed) ed.handleInput("\r");
		} catch (err: any) {
			reset();
			flash(`STT failed: ${err?.message ?? err}`, "error", 6000);
		}
	};

	// ── input routing ──

	const onInput = (data: string): { consume?: boolean; data?: string } | undefined => {
		const release = isKeyRelease(data);
		const isSpaceRelease = release && matchesKey(data, "space");
		const isSpace = !release && (/^ +$/.test(data) || matchesKey(data, "space"));
		const isEsc = !release && matchesKey(data, "escape");
		const isEnter = !release && (data === "\r" || matchesKey(data, "enter"));
		const isToggle = !release && matchesKey(data, TOGGLE_KEY);

		switch (phase) {
			case "idle": {
				if (isSpace && Date.now() < swallowSpacesUntil) {
					swallowSpacesUntil = Date.now() + 150;
					return { consume: true };
				}
				if (isToggle) {
					const ed = focusedEditor();
					if (!ed) return undefined;
					if (!serverReady) {
						refuseUntilReady();
						return { consume: true };
					}
					dict = new Dictation(ed);
					dict.region = new LiveRegion(ed);
					startRecorder(dict);
					phase = "toggle";
					startTicker();
					render();
					return { consume: true };
				}
				if (isSpace) {
					const ed = focusedEditor();
					if (!ed) return undefined;
					const empty = ed.getText().length === 0;
					if (!empty && !HOLD_WITH_TEXT) return undefined;
					dict = new Dictation(ed);
					// Empty editor: start capturing speculatively so no audio is lost while we decide.
					// With text: wait for hold confirmation (don't pop the mic on every typed space).
					if (empty && serverReady) startRecorder(dict);
					// Notice a daemon that died (or came up) since; usually answers before the hold is confirmed.
					if (Date.now() - lastProbeAt > 5000) void health();
					phase = "pending";
					keywatch = new KeyWatch(
						(state) => {
							if (state === "up" && phase === "pending") resolveAsTap();
							else if (state === "up" && phase === "hold") void finish();
						},
						() => {
							if (phase === "hold") armDeadman();
						},
					);
					ed.handleInput(" "); // type it now (zero lag); taken back if this becomes a hold
					if (data.length > 1) enterHold(); // repeats already batched up
					else {
						after(HOLD_CONFIRM_MS, () => {
							if (phase !== "pending") return;
							if (keywatch?.state === "down") enterHold();
							else if (keywatch?.state === "up") resolveAsTap();
							// unknown / no X11: keep waiting for an OS key-repeat (or timeout below)
						});
						after(REPEAT_WAIT_MS, () => {
							if (phase === "pending") resolveAsTap();
						});
					}
					render();
					return { consume: true };
				}
				return undefined;
			}

			case "pending": {
				if (isSpace) {
					enterHold(); // OS key-repeat arrived → definitely held
					return { consume: true };
				}
				if (isSpaceRelease) {
					resolveAsTap();
					return { consume: true };
				}
				if (release) return undefined;
				// Any other key: it was a typed space followed by more typing.
				resolveAsTap();
				return undefined;
			}

			case "hold":
			case "toggle": {
				if (isSpace) {
					if (phase === "hold" && !x11Tracking()) armDeadman();
					return { consume: true };
				}
				if (isSpaceRelease && phase === "hold") {
					void finish();
					return { consume: true };
				}
				if (isToggle && phase === "toggle") {
					void finish();
					return { consume: true };
				}
				if (isEnter) {
					if (phase === "hold") swallowSpacesUntil = Date.now() + 150;
					void finish({ submit: true });
					return { consume: true };
				}
				if (isEsc) {
					if (phase === "hold") swallowSpacesUntil = Date.now() + 150;
					cancel("cancelled");
					return { consume: true };
				}
				// Block other editing while we own a live span of the editor.
				return release ? undefined : { consume: true };
			}

			case "finalizing": {
				if (isSpace && Date.now() < swallowSpacesUntil) {
					swallowSpacesUntil = Date.now() + 150;
					return { consume: true };
				}
				if (isEsc) {
					cancel("cancelled");
					return { consume: true };
				}
				if (isEnter && dict) {
					dict.submitOnFinish = true;
					return { consume: true };
				}
				return release ? undefined : { consume: true };
			}
		}
	};

	// ── badge widget ──

	class VoiceBadge implements Component {
		invalidate(): void {}
		render(width: number): string[] {
			const t = theme;
			if (!t) return [];
			const d = dict;
			let line: string | undefined;
			if (isRecording() && d) {
				const secs = ((d.rec?.bytes ?? 0) / BYTES_PER_SEC).toFixed(1);
				const blink = Math.floor(Date.now() / 500) % 2 === 0;
				const dot = t.fg("error", blink ? "●" : "○");
				const live = LIVE ? t.fg(d.inflight ? "accent" : "dim", d.inflight ? " ◌" : " ·") : "";
				const hint =
					phase === "hold"
						? "release to finish · enter send · esc cancel"
						: `${TOGGLE_KEY} finish · enter send · esc cancel`;
				line = ` ${dot} ${t.bold("Recording")} ${t.fg("accent", `${secs}s`)}${live}  ${t.fg("dim", hint)}`;
				// If we can't stream into the editor, show the live text here instead.
				if (d.region && !d.region.ok && d.display) {
					const head = `${line}  `;
					const room = width - visibleWidth(head) - 1;
					if (room > 10) {
						const txt = d.display.length > room ? `…${d.display.slice(-(room - 1))}` : d.display;
						line = head + t.fg("text", txt);
					}
				}
			} else if (phase === "finalizing") {
				line = ` ${t.fg("accent", "◌")} ${t.fg("muted", "Finalizing…")}  ${t.fg("dim", "esc cancel")}`;
			} else if (message && Date.now() < message.until) {
				line = ` ${t.fg(message.kind === "error" ? "error" : "dim", `🎙 ${message.text}`)}`;
			}
			return line ? [truncateToWidth(line, width)] : [];
		}
	}

	// ── lifecycle ──

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(WIDGET_ID, (t, th) => {
			tui = t;
			theme = th;
			return new VoiceBadge();
		});
		unsubscribeInput?.();
		unsubscribeInput = ctx.ui.onTerminalInput(onInput);
		// Warm the shared STT daemon in the background so the first dictation is instant.
		if (process.env.PI_VOICE_AUTOSTART !== "0") void ensureServer().catch(() => {});
	});

	pi.on("session_shutdown", () => {
		dict?.rec?.kill();
		reset();
		unsubscribeInput?.();
		unsubscribeInput = undefined;
	});

	pi.registerCommand("voice", {
		description: "Voice mode: status | start | stop | restart | autosubmit",
		getArgumentCompletions: (prefix: string) => {
			const items = ["status", "start", "stop", "restart", "autosubmit"]
				.filter((s) => s.startsWith(prefix))
				.map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const cmd = args.trim() || "status";
			if (cmd === "autosubmit") {
				autoSubmit = !autoSubmit;
				ctx.ui.notify(`voice auto-submit ${autoSubmit ? "on" : "off"}`, "info");
				return;
			}
			if (cmd === "stop" || cmd === "restart") {
				try {
					await fetch(`${BASE_URL}/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) });
				} catch {
					// not running
				}
				serverReady = false;
				if (cmd === "stop") {
					ctx.ui.notify("STT server stopped (VRAM freed)", "info");
					return;
				}
				await new Promise((r) => setTimeout(r, 800));
			}
			if (cmd === "start" || cmd === "restart") {
				ctx.ui.notify("starting STT server…", "info");
				// Not awaited: the first start downloads the model and can take minutes.
				ensureServer()
					.then((ok) =>
						flash(ok ? "STT server ready" : `STT server failed (see ${SERVER_LOG})`, ok ? "info" : "error", 6000),
					)
					.catch((err) => flash(`STT server failed: ${err?.message ?? err}`, "error", 6000));
				return;
			}
			const { probe, info: h } = await health(1000);
			const serverInfo = h
				? `${h.model} on ${h.device}/${h.compute} (pid ${h.pid})`
				: { ready: "busy", loading: "loading model…", down: "not running" }[probe];
			const x11 = fs.existsSync(KEYWATCH)
				? `x11 key-watch (DISPLAY=${process.env.DISPLAY || ":0"})`
				: "key-repeat heuristic";
			const recBin = which("pw-record") ? "pw-record" : which("arecord") ? "arecord" : "NONE";
			ctx.ui.notify(
				[
					`STT: ${serverInfo}`,
					`recorder: ${recBin} · release detection: ${x11} · live: ${LIVE ? "on" : "off"}`,
					`hold Space${HOLD_WITH_TEXT ? "" : " (empty editor)"} or ${TOGGLE_KEY} to toggle · auto-submit ${autoSubmit ? "on" : "off"}`,
				].join("\n"),
				"info",
			);
		},
	});
}
