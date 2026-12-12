import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import contextPrune from "./index.ts";
import { type ContextMessageLike } from "./prune.ts";

function bigOutput(label: string): string {
	return `${label}\n` + "x".repeat(2000);
}

function makeConversation(turns: number): ContextMessageLike[] {
	const messages: ContextMessageLike[] = [];
	for (let i = 1; i <= turns; i += 1) {
		messages.push({ role: "user", content: `turn ${i}` });
		messages.push({
			role: "assistant",
			content: [{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `src/file-${i}.ts` } }],
		});
		messages.push({
			role: "toolResult",
			toolName: "read",
			toolCallId: `call-${i}`,
			content: [{ type: "text", text: bigOutput(`file-${i}`) }],
		});
		messages.push({ role: "assistant", content: [{ type: "text", text: `done ${i}` }] });
	}
	return messages;
}

function harness(options: {
	initialTimestamp?: number;
	initialBranch?: any[];
	idleThresholdMs?: number;
	warmedIdleThresholdMs?: number;
	keepRecentTurns?: number;
	hasPromptCache?: boolean;
} = {}) {
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
	let clock = options.initialTimestamp ?? 1_000_000;
	const notices: string[] = [];
	let branch: any[] = options.initialBranch
		? [...options.initialBranch]
		: (options.initialTimestamp ? [{ timestamp: options.initialTimestamp }] : []);

	const pi = {
		on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data, timestamp: clock });
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		model: options.hasPromptCache ? { promptCache: { short: 300 } } : {},
		ui: {
			notify: (message: string) => { notices.push(message); },
		},
		sessionManager: {
			getBranch: () => branch,
		},
	} as unknown as ExtensionContext;

	contextPrune(pi, {
		idleThresholdMs: options.idleThresholdMs ?? 60_000,
		warmedIdleThresholdMs: options.warmedIdleThresholdMs ?? 300_000,
		keepRecentTurns: options.keepRecentTurns ?? 2,
		now: () => clock,
	});

	const emit = async (event: string, payload: any = {}) => {
		let last: any;
		for (const handler of handlers.get(event) ?? []) last = await handler(payload, ctx);
		return last;
	};

	return {
		emit,
		notices,
		setBranch: (next: any[]) => { branch = [...next]; },
		advance: (ms: number) => { clock += ms; },
	};
}

describe("context-prune", () => {
	it("does nothing during active turns below the idle threshold", async () => {
		const app = harness({ idleThresholdMs: 60_000, keepRecentTurns: 2 });
		await app.emit("session_start");
		const messages = makeConversation(5);
		app.advance(10_000);

		const res = await app.emit("context", { messages });
		assert.equal(res, undefined);
	});

	it("prunes old large tool results after an idle gap and keeps the watermark frozen on subsequent turns", async () => {
		const app = harness({ idleThresholdMs: 60_000, keepRecentTurns: 2 });
		await app.emit("session_start");
		const messages = makeConversation(5);

		// Idle gap exceeds threshold -> prune turns 1..3, protect turns 4..5.
		app.advance(120_000);
		const first = await app.emit("context", { messages });
		assert.ok(first?.messages);
		assert.equal(first.messages.length, messages.length);

		const toolResults = first.messages.filter((m: ContextMessageLike) => m.role === "toolResult");
		assert.match((toolResults[0].content[0] as any).text, /^\[pruned old read output \(src\/file-1\.ts\):/);
		assert.match((toolResults[2].content[0] as any).text, /^\[pruned old read output \(src\/file-3\.ts\):/);
		// Recent 2 turns remain intact.
		assert.match((toolResults[3].content[0] as any).text, /^file-4\n/);
		assert.match((toolResults[4].content[0] as any).text, /^file-5\n/);

		// Next turn arrives quickly -> watermark stays frozen, prefix stays identical, no duplicate notice.
		app.advance(5_000);
		const extended = [...messages, { role: "user", content: "turn 6" }];
		const second = await app.emit("context", { messages: extended });
		assert.ok(second?.messages);
		assert.deepEqual(second.messages.slice(0, messages.length), first.messages);
		assert.equal(app.notices.length, 1);
		assert.match(app.notices[0], /^Pruned 3 old tool outputs \(~[\d.]+k? tokens, [\d.]+ KB\)$/);
	});

	it("uses the longer warmed threshold for models with promptCache", async () => {
		const app = harness({
			idleThresholdMs: 60_000,
			warmedIdleThresholdMs: 300_000,
			keepRecentTurns: 2,
			hasPromptCache: true,
		});
		await app.emit("session_start");
		const messages = makeConversation(4);

		app.advance(120_000);
		assert.equal(await app.emit("context", { messages }), undefined);
		assert.equal(app.notices.length, 0);

		app.advance(310_000);
		assert.ok(await app.emit("context", { messages }));
		assert.equal(app.notices.length, 1);
	});

	it("restores persisted watermark across /reload and recalibrates on /tree", async () => {
		const app = harness({ idleThresholdMs: 60_000, keepRecentTurns: 2 });
		await app.emit("session_start");
		const messages = makeConversation(5);

		// Trigger pruning and persist watermark into the branch.
		app.advance(120_000);
		const first = await app.emit("context", { messages });
		assert.ok(first?.messages);

		// Simulate /reload right away (< idleThresholdMs): watermark must survive.
		app.advance(2_000);
		await app.emit("session_start");
		const afterReload = await app.emit("context", { messages });
		assert.deepEqual(afterReload?.messages, first.messages);

		// Simulate /tree jumping back to an earlier 2-turn branch without prune entry.
		app.setBranch([{ timestamp: 1_122_000 }]);
		await app.emit("session_tree");
		app.advance(2_000);
		assert.equal(await app.emit("context", { messages: makeConversation(2) }), undefined);
	});

	it("slims compactionSummary file lists to recent 3 compactions in LRU order without noise paths", async () => {
		const toolEntry = (name: "read" | "edit", path: string) => ({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: `c-${path}`, name, arguments: { path } }],
			},
		});
		const branch = [
			toolEntry("read", "/repo/ancient-read.ts"),
			toolEntry("edit", "/repo/ancient-mod.ts"),
			{ type: "compaction", timestamp: 100 },
			toolEntry("read", "/repo/c1-read.ts"),
			{ type: "compaction", timestamp: 200 },
			toolEntry("edit", "/repo/c2-mod.ts"),
			{ type: "compaction", timestamp: 300 },
			toolEntry("read", "/tmp/scratch.txt"),
			toolEntry("read", "/repo/node_modules/pkg/index.js"),
			toolEntry("read", "/repo/c3-read.ts"),
			{ type: "compaction", timestamp: 400 },
			toolEntry("edit", "/repo/latest-mod.ts"),
		];
		const app = harness({ initialBranch: branch, initialTimestamp: 1_000_000 });
		await app.emit("session_start");

		const summaryMsg: ContextMessageLike = {
			role: "compactionSummary",
			summary: [
				"Summary body",
				"<read-files>",
				"/repo/ancient-read.ts",
				"/repo/c1-read.ts",
				"/repo/c3-read.ts",
				"/tmp/scratch.txt",
				"/repo/node_modules/pkg/index.js",
				"</read-files>",
				"<modified-files>",
				"/repo/ancient-mod.ts",
				"/repo/c2-mod.ts",
				"/repo/latest-mod.ts",
				"</modified-files>",
			].join("\n"),
		};
		const res = await app.emit("context", { messages: [summaryMsg, { role: "user", content: "hi" }] });
		assert.ok(res?.messages);
		const text = res.messages[0].summary as string;
		assert.doesNotMatch(text, /ancient-read|ancient-mod|scratch\.txt|node_modules/);
		assert.match(text, /\/repo\/c3-read\.ts/);
		assert.match(text, /\/repo\/c2-mod\.ts/);
		assert.match(text, /\/repo\/latest-mod\.ts/);
		assert.ok(text.indexOf("/repo/latest-mod.ts") < text.indexOf("/repo/c2-mod.ts"));
		assert.equal(app.notices.length, 1);
		assert.match(app.notices[0], /^Slimmed compaction file list \(~[\d.]+k? tokens, [\d.]+ KB\)$/);
		// Subsequent turns must not repeat the slimming notice.
		await app.emit("context", { messages: [summaryMsg, { role: "user", content: "hi again" }] });
		assert.equal(app.notices.length, 1);
	});

	it("resets the watermark on session_compact", async () => {
		const app = harness({ idleThresholdMs: 60_000, keepRecentTurns: 2 });
		await app.emit("session_start");
		const messages = makeConversation(4);

		app.advance(120_000);
		assert.ok(await app.emit("context", { messages }));

		await app.emit("session_compact");
		app.advance(5_000);
		assert.equal(await app.emit("context", { messages }), undefined);
	});
});
