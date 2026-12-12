export interface ContentPart {
	type: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ContextMessageLike {
	role?: string;
	toolName?: string;
	toolCallId?: string;
	content?: string | ContentPart[];
	timestamp?: number;
	[key: string]: unknown;
}

export interface PruneResult {
	messages: ContextMessageLike[];
	prunedCount: number;
	savedChars: number;
}

/**
 * Find the index before the last `keepRecentTurns` user messages.
 * Everything at or after this index is protected from pruning.
 */
export function findTurnCutoff(messages: readonly ContextMessageLike[], keepRecentTurns: number): number {
	if (keepRecentTurns <= 0) return messages.length;
	let userTurns = 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i]?.role === "user") {
			userTurns += 1;
			if (userTurns >= keepRecentTurns) return i;
		}
	}
	return 0;
}

function measureText(content: string | ContentPart[] | undefined): { chars: number; lines: number } {
	if (typeof content === "string") {
		return { chars: content.length, lines: content.length === 0 ? 0 : content.split("\n").length };
	}
	if (!Array.isArray(content)) return { chars: 0, lines: 0 };
	let chars = 0;
	let lines = 0;
	for (const part of content) {
		if (part?.type === "text" && typeof part.text === "string") {
			chars += part.text.length;
			lines += part.text.length === 0 ? 0 : part.text.split("\n").length;
		}
	}
	return { chars, lines };
}

function summarizeToolArgs(args: Record<string, unknown> | undefined): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const candidate =
		(typeof args.path === "string" && args.path) ||
		(typeof args.command === "string" && args.command) ||
		(typeof args.pattern === "string" && args.pattern) ||
		(typeof args.url === "string" && args.url) ||
		(typeof args.query === "string" && args.query) ||
		undefined;
	if (!candidate) return undefined;
	const oneLine = candidate.replace(/\s+/g, " ").trim();
	if (!oneLine) return undefined;
	return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

function collectToolSummaries(messages: readonly ContextMessageLike[], limit: number): Map<string, string> {
	const map = new Map<string, string>();
	for (let i = 0; i < limit; i += 1) {
		const msg = messages[i];
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
			const summary = summarizeToolArgs(part.arguments);
			if (summary) map.set(part.id, summary);
		}
	}
	return map;
}

function placeholder(toolName: string | undefined, target: string | undefined, lines: number, chars: number): string {
	const name = toolName || "tool";
	const kb = (chars / 1024).toFixed(1);
	const detail = target ? ` (${target})` : "";
	return `[pruned old ${name} output${detail}: ${lines} lines, ${kb} KB — re-run tool if needed]`;
}

/**
 * Deterministically replace oversized text payloads in `toolResult` messages
 * strictly before `watermark`. Preserves message structure, non-text parts,
 * and tool_use/tool_result pairing.
 */
export function pruneBeforeWatermark(
	messages: readonly ContextMessageLike[],
	watermark: number,
	minPruneChars: number,
): PruneResult {
	const limit = Math.min(Math.max(0, watermark), messages.length);
	if (limit === 0) return { messages: [...messages], prunedCount: 0, savedChars: 0 };

	const targets = collectToolSummaries(messages, limit);
	let prunedCount = 0;
	let savedChars = 0;
	const out = messages.map((msg, index) => {
		if (index >= limit || msg?.role !== "toolResult") return msg;
		const { chars, lines } = measureText(msg.content);
		if (chars < minPruneChars) return msg;

		const target = typeof msg.toolCallId === "string" ? targets.get(msg.toolCallId) : undefined;
		const note = placeholder(msg.toolName, target, lines, chars);
		prunedCount += 1;
		savedChars += Math.max(0, chars - note.length);

		if (typeof msg.content === "string") {
			return { ...msg, content: note };
		}
		if (Array.isArray(msg.content)) {
			const nonText = msg.content.filter((part) => part?.type !== "text");
			return { ...msg, content: [{ type: "text", text: note }, ...nonText] };
		}
		return msg;
	});

	return { messages: out, prunedCount, savedChars };
}
