import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { join } from "node:path";

import { chatRoot, chatSessionsDir, isChatDirectory, planChatLaunch } from "./index.ts";

describe("chat mode", () => {
	const home = "/tmp/fake-home";

	it("recognizes directories inside ~/.pi/agent/chat", () => {
		assert.equal(isChatDirectory(chatRoot(home), home), true);
		assert.equal(isChatDirectory(join(chatRoot(home), "abc-123"), home), true);
		assert.equal(isChatDirectory("/tmp/fake-home/.pi", home), false);
		assert.equal(isChatDirectory("/tmp/fake-home/.pi/agent/chat-other", home), false);
	});

	it("plans an isolated chat directory and unified session dir for --chat", () => {
		const plan = planChatLaunch(
			["node", "/usr/local/bin/pi", "--chat"],
			"/tmp/fake-home/.pi",
			home,
			() => "sess-001",
		);
		assert.ok(plan);
		assert.equal(plan.chatDir, join(chatRoot(home), "sess-001"));
		assert.equal(plan.sessionsDir, chatSessionsDir(home));
		assert.deepEqual(plan.args, [
			"/usr/local/bin/pi",
			"--chat",
			"--session-dir",
			chatSessionsDir(home),
			"--session-id",
			"sess-001",
		]);
	});

	it("reuses an explicit --session-id without duplicating the flag", () => {
		const plan = planChatLaunch(
			["node", "/usr/local/bin/pi", "--chat", "--session-id", "custom-id"],
			"/tmp/fake-home/repos/app",
			home,
			() => "unused",
		);
		assert.ok(plan);
		assert.equal(plan.chatDir, join(chatRoot(home), "custom-id"));
		assert.equal(plan.args.filter((a) => a === "--session-id").length, 1);
	});

	it("does not redirect when already inside ~/.pi/agent/chat or without --chat", () => {
		assert.equal(
			planChatLaunch(["node", "/usr/local/bin/pi"], "/tmp/fake-home/.pi", home),
			null,
		);
		assert.equal(
			planChatLaunch(["node", "/usr/local/bin/pi", "--chat"], join(chatRoot(home), "sess-001"), home),
			null,
		);
		assert.equal(
			planChatLaunch(["node", "/usr/local/bin/pi", "--chat", "--no-session"], "/tmp/fake-home/.pi", home),
			null,
		);
	});
});
