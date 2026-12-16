/**
 * Single-line Footer Extension
 *
 * Collapses Pi's default two-line footer (cwd on line 1, stats/model on line 2)
 * into a single clean line:
 *   ~/dir (branch) · ↑in ↓out $cost ctx%          model • thinking
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import * as os from "node:os";
import * as path from "node:path";

function formatTokens(count: number): string {
	if (count < 1000) return `${count}`;
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function shortenCwd(cwd: string): string {
	const home = os.homedir();
	if (cwd === home) return "~";
	if (cwd.startsWith(home + path.sep)) return "~" + cwd.slice(home.length);
	return cwd;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());

			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					let input = 0;
					let output = 0;
					let cost = 0;

					for (const entry of ctx.sessionManager.getEntries()) {
						if (entry.type === "message" && entry.message.role === "assistant") {
							const usage = (entry.message as AssistantMessage).usage;
							if (usage) {
								input += usage.input;
								output += usage.output;
								cost += usage.cost.total;
							}
						}
					}

					const sep = (s: string) => theme.fg("dim", s);

					// Left: cwd (branch) • sessionName · tokens cost ctx%
					let cwdPart = theme.fg("accent", shortenCwd(ctx.cwd));
					const branch = footerData.getGitBranch();
					if (branch) cwdPart += ` ${sep("(")}${theme.fg("success", branch)}${sep(")")}`;
					const sessionName = pi.getSessionName();
					if (sessionName) cwdPart += ` ${sep("•")} ${theme.fg("syntaxKeyword", sessionName)}`;

					const stats: string[] = [];
					if (input) stats.push(theme.fg("syntaxFunction", `↑${formatTokens(input)}`));
					if (output) stats.push(theme.fg("syntaxString", `↓${formatTokens(output)}`));
					if (cost > 0) stats.push(theme.fg("syntaxNumber", `$${cost.toFixed(3)}`));

					const usage = ctx.getContextUsage();
					const ctxWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const pct = usage?.percent;
					let ctxStr = "";
					if (ctxWindow > 0) {
						const pctText =
							pct !== null && pct !== undefined
								? `${pct.toFixed(1)}%/${formatTokens(ctxWindow)}`
								: `?/${formatTokens(ctxWindow)}`;
						if (pct !== null && pct !== undefined && pct > 90) {
							ctxStr = theme.fg("error", pctText);
						} else if (pct !== null && pct !== undefined && pct > 70) {
							ctxStr = theme.fg("warning", pctText);
						} else {
							ctxStr = theme.fg("success", pctText);
						}
					}

					const leftSegments: string[] = [cwdPart];
					if (stats.length > 0) {
						leftSegments.push(stats.join(" "));
					}
					if (ctxStr) {
						leftSegments.push(ctxStr);
					}
					const left = leftSegments.join(theme.fg("dim", " · "));

					// Right: model • thinking
					const modelId = ctx.model?.id || "no-model";
					let right = theme.fg("mdHeading", modelId);
					if (ctx.model?.reasoning) {
						const level = pi.getThinkingLevel();
						const token = `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}` as any;
						let levelText: string;
						try {
							levelText = theme.fg(token, level);
						} catch {
							levelText = theme.fg("muted", level);
						}
						right += ` ${sep("•")} ${levelText}`;
					}

					const leftWidth = visibleWidth(left);
					const rightWidth = visibleWidth(right);
					const minGap = 2;

					let line: string;
					if (leftWidth + minGap + rightWidth <= width) {
						const pad = " ".repeat(width - leftWidth - rightWidth);
						line = left + pad + right;
					} else {
						const availLeft = Math.max(10, width - rightWidth - minGap);
						const truncLeft = truncateToWidth(left, availLeft, theme.fg("dim", "…"));
						const pad = " ".repeat(Math.max(1, width - visibleWidth(truncLeft) - rightWidth));
						line = truncateToWidth(truncLeft + pad + right, width);
					}

					const lines = [line];

					// Keep extension status line if any extension sets one
					const extStatuses = footerData.getExtensionStatuses();
					if (extStatuses.size > 0) {
						const statusLine = Array.from(extStatuses.entries())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, text]) => text.replace(/[\r\n\t]+/g, " ").trim())
							.filter(Boolean)
							.join(" ");
						if (statusLine) {
							lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "…")));
						}
					}

					return lines;
				},
			};
		});
	});
}
