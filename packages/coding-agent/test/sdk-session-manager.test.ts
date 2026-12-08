import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { getShellConfig, prepareBashPtyLaunch } from "../src/index.ts";

describe("createAgentSession session manager defaults", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-sdk-session-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("uses agentDir for the default persisted session path", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
		});

		const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
		const expectedSessionDir = join(agentDir, "sessions", safePath);
		const sessionDir = session.sessionManager.getSessionDir();
		const sessionFile = session.sessionManager.getSessionFile();

		expect(sessionDir).toBe(expectedSessionDir);
		expect(sessionFile?.startsWith(`${expectedSessionDir}/`)).toBe(true);

		session.dispose();
	});

	it("keeps an explicit sessionManager override", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			sessionManager,
		});

		expect(session.sessionManager).toBe(sessionManager);
		expect(session.sessionManager.isPersisted()).toBe(false);

		session.dispose();
	});

	it("derives cwd from an explicit sessionManager when cwd is omitted", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const sessionCwd = join(tempDir, "session-project");
		mkdirSync(sessionCwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(sessionCwd);
		const { session } = await createAgentSession({
			agentDir,
			model: model!,
			sessionManager,
		});

		expect(session.sessionManager).toBe(sessionManager);
		expect(session.systemPrompt).toContain(`<cwd>\n${sessionCwd}\n</cwd>`);

		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash");
		expect(bashTool).toBeTruthy();
		const result = await bashTool!.execute("test", { command: "pwd" });
		const output = result.content
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => item.text)
			.join("");

		expect(realpathSync(output.trim())).toBe(realpathSync(sessionCwd));

		session.dispose();
	});

	it("exposes current session state to the built-in bash tool", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			thinkingLevel: "high",
		});
		expect(session.sessionFile).toBeTruthy();
		expect(session.systemPrompt).toContain(
			"You can inspect PI_* environment variables for current model and session details.",
		);

		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash");
		expect(bashTool).toBeTruthy();
		const result = await bashTool!.execute("test", {
			command: `printf '%s\\n' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL"`,
		});
		const output = result.content
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => item.text)
			.join("");

		expect(output.trim().split("\n")).toEqual([
			session.sessionId,
			session.sessionFile,
			model!.provider,
			model!.id,
			session.thinkingLevel,
		]);

		session.dispose();
	});

	it("prepares Bash for a PTY with the invoking session's environment and shell settings", async () => {
		vi.stubEnv("PI_SESSION_ID", "inherited-parent-session");
		vi.stubEnv("PI_PTY_HOOK_REMOVED", "inherited-value");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const model = getModel("anthropic", "claude-sonnet-4-6")!;
		const { session } = await createAgentSession({ cwd, agentDir, model, thinkingLevel: "high" });
		try {
			const ctx = session.extensionRunner.createContext();
			const shellPath = getShellConfig().shell;
			const launch = prepareBashPtyLaunch(
				`printf '%s\\n' "$PI_PTY_PREFIX" "$PI_PTY_HOOK_SESSION_ID" "$PI_SESSION_ID"`,
				ctx,
				{
					shellPath: isAbsolute(shellPath) ? pathToFileURL(shellPath).href : undefined,
					commandPrefix: "PI_PTY_PREFIX=prefix",
					spawnHook: ({ command, cwd: invocationCwd, env }) => ({
						command: command.replace("=prefix", "=prefix-hook"),
						cwd: join(invocationCwd, ".."),
						env: { ...env, PI_PTY_HOOK_SESSION_ID: env.PI_SESSION_ID, PI_PTY_HOOK_REMOVED: undefined },
					}),
				},
			);
			const [shell, ...args] = launch.command;
			expect(shell).toBe(shellPath);
			expect(launch.cwd).toBe(tempDir);
			expect(launch.env).not.toHaveProperty("PI_PTY_HOOK_REMOVED");
			expect(launch.env).toMatchObject({
				PI_SESSION_ID: session.sessionId,
				PI_SESSION_FILE: session.sessionFile,
				PI_PROVIDER: model.provider,
				PI_MODEL: model.id,
				PI_REASONING_LEVEL: session.thinkingLevel,
			});
			const pathEntry = Object.entries(launch.env).find(([key]) => key.toLowerCase() === "path");
			expect(pathEntry?.[1].split(delimiter)).toContain(join(agentDir, "bin"));
			const result = spawnSync(shell, args, { cwd: launch.cwd, env: launch.env, encoding: "utf8", timeout: 5000 });
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(0);
			expect(result.stdout.trim().split(/\r?\n/)).toEqual(["prefix-hook", session.sessionId, session.sessionId]);
		} finally {
			session.dispose();
		}
	});
});
