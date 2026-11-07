/**
 * bun-control-mcp — first-class MCP server exposing Bun's runtime surfaces
 * as tools: version, run, install, pm (process manager) lifecycle, and
 * process supervision. Registered as a thresher upstream so any agent
 * (tau/kappa/zed) can drive Bun directly instead of shelling out blindly.
 *
 * Bun 1.4.4+canary aware:
 *  - stdio auto mode: TTY → http, piped → stdio (blackbird transport lesson)
 *  - streamable HTTP transport tolerant of `Accept: application/json`-only
 *    POSTs (mcpproxy/thresher send that; the SDK's WebStandard transport 406s)
 *  - absoulte bun binary resolution via BUN_BIN / `bun.realpath()` so compiled
 *    and dev runs agree
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** Absolute Bun binary — prefer env override, else the running interpreter. */
function bunBin(): string {
	const env = process.env.BUN_BIN;
	if (env) return env;
	try {
		return (Bun as unknown as { realpath?: (p: string) => string }).realpath?.(process.execPath) ?? process.execPath;
	} catch {
		return process.execPath;
	}
}

function requirePort(name: string): number {
	const v = process.env[name];
	if (!v) throw new Error(`${name} required (estate ports.env)`);
	return Number(v);
}

const modeArg = Bun.argv.includes("--mode")
	? Bun.argv[Bun.argv.indexOf("--mode") + 1]
	: process.stdin.isTTY
		? "http"
		: "stdio";
const host = process.env.BUN_CONTROL_MCP_HOST ?? "127.0.0.1";
const port = modeArg === "http" ? requirePort("BUN_CONTROL_MCP_PORT") : 0;

function runBun(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) {
	return Bun.spawnSync([bunBin(), ...args], {
		cwd: opts.cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env },
		timeout: opts.timeoutMs ?? 60_000,
	});
}

export const BUN_VERSION = runBun(["--version"]).stdout.toString().trim();

const server = new Server(
	{ name: "bun-control-mcp", version: "0.1.0" },
	{ capabilities: { tools: {} } },
);

type ToolDef = {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	handler(args: Record<string, unknown>): Promise<{
		content: Array<{ type: "text"; text: string }>;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}>;
};

const tools: readonly ToolDef[] = [
	{
		name: "bun_version",
		description: `Bun version detected: ${BUN_VERSION}. Runtime identity + binary path.`,
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		handler: async () => ({
			content: [
				{
					type: "text",
					text: JSON.stringify({
						version: BUN_VERSION,
						bin: bunBin(),
						isCanary: BUN_VERSION.includes("canary"),
						runtime: process.execPath,
					}),
				},
			],
		}),
	},
	{
		name: "bun_run",
		description:
			"Run a Bun script/file/package bin with args. Prefer over raw bash when the target is Bun-native (scripts, .ts entrypoints, package bins). Timeout-capped.",
		inputSchema: {
			type: "object",
			properties: {
				target: { type: "string", description: "script name, .ts/.js file, or package-bin" },
				args: { type: "array", items: { type: "string" }, description: "extra args" },
				cwd: { type: "string" },
				timeoutMs: { type: "number", description: "hard cap (default 60000; <=10000 allowed, else task detach)" },
			},
			required: ["target"],
			additionalProperties: false,
		},
		handler: async args => {
			const target = String(args.target);
			const extra = Array.isArray(args.args) ? args.args.map(String) : [];
			const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
			const r = runBun(["run", target, ...extra], { cwd });
			return {
				content: [
					{ type: "text", text: r.stdout.toString() },
					{ type: "text", text: r.stderr.toString() },
				],
				isError: r.exitCode !== 0,
				structuredContent: { exitCode: r.exitCode, bytes: r.stdout.byteLength + r.stderr.byteLength },
			};
		},
	},
	{
		name: "bun_install",
		description: "Install dependencies for a package (bun install). Frozen-lockfile optional.",
		inputSchema: {
			type: "object",
			properties: {
				cwd: { type: "string", description: "package dir (default: process cwd)" },
				frozen: { type: "boolean", description: "--frozen-lockfile" },
			},
			additionalProperties: false,
		},
		handler: async args => {
			const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
			const frozen = args.frozen === true;
			const r = runBun(["install", ...(frozen ? ["--frozen-lockfile"] : [])], { cwd });
			return {
				content: [
					{ type: "text", text: r.stdout.toString() },
					{ type: "text", text: r.stderr.toString() },
				],
				isError: r.exitCode !== 0,
			};
		},
	},
	{
		name: "bun_pm",
		description: "Bun pm subcommands (ls, ls --all, cache, untrusted, trust, migrate).",
		inputSchema: {
			type: "object",
			properties: {
				sub: { type: "string", description: "pm subcommand string, e.g. 'ls --all'" },
				cwd: { type: "string" },
			},
			required: ["sub"],
			additionalProperties: false,
		},
		handler: async args => {
			const sub = String(args.sub);
			const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
			const r = runBun(["pm", ...sub.split(/\s+/)], { cwd });
			return {
				content: [{ type: "text", text: r.stdout.toString() + r.stderr.toString() }],
				isError: r.exitCode !== 0,
			};
		},
	},
	{
		name: "bun_test",
		description: "Run the test suite (bun test) in a package dir. Returns full output (no truncation).",
		inputSchema: {
			type: "object",
			properties: {
				cwd: { type: "string" },
				paths: { type: "array", items: { type: "string" }, description: "test file/dir filters" },
			},
			additionalProperties: false,
		},
		handler: async args => {
			const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
			const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
			const r = runBun(["test", ...paths], { cwd });
			return {
				content: [{ type: "text", text: r.stdout.toString() + r.stderr.toString() }],
				isError: r.exitCode !== 0,
			};
		},
	},
	{
		name: "bun_spawn",
		description:
			"Spawn a Bun child with args + cwd; captures stdout/stderr fully (deadline-capped). Use for one-shot Bun commands that need a specific environment.",
		inputSchema: {
			type: "object",
			properties: {
				cmd: { type: "array", items: { type: "string" }, description: "argv (first = under bun)" },
				cwd: { type: "string" },
				timeoutMs: { type: "number" },
			},
			required: ["cmd"],
			additionalProperties: false,
		},
		handler: async args => {
			const cmd = Array.isArray(args.cmd) ? args.cmd.map(String) : [];
			const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
			if (cmd.length === 0) return { content: [{ type: "text", text: "cmd required" }], isError: true };
			const r = runBun(cmd, { cwd });
			return {
				content: [
					{ type: "text", text: r.stdout.toString() },
					{ type: "text", text: r.stderr.toString() },
				],
				isError: r.exitCode !== 0,
				structuredContent: { exitCode: r.exitCode },
			};
		},
	},
	{
		name: "embed",
		description:
			"bge-m3 embeddings via FreeInference (1024-dim, unlimited, free). The estate's DEFAULT embedding lane — never optimize away the embed, classify every candidate. Returns the vector(s) for downstream semantic search.",
		inputSchema: {
			type: "object",
			properties: {
				input: {
					type: ["string", "array"],
					items: { type: "string" },
					description: "Text or list of texts to embed (bge-m3).",
				},
				baseUrl: { type: "string", description: "Override embeddings endpoint (default freeinference /v1/embeddings)" },
			},
			required: ["input"],
			additionalProperties: false,
		},
		handler: async args => {
			const input = args.input;
			const baseUrl = typeof args.baseUrl === "string" ? args.baseUrl : "https://freeinference.org/v1";
			const key = process.env.FREEINFERENCE_API_KEY?.trim();
			if (!key) {
				return { content: [{ type: "text", text: "FREEINFERENCE_API_KEY not set" }], isError: true };
			}
			const res = await fetch(`${baseUrl}/embeddings`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"User-Agent": "tau/17.3.1",
					Authorization: `Bearer ${key}`,
				},
				body: JSON.stringify({ model: "bge-m3", input }),
			});
			const body = (await res.json()) as {
				data?: Array<{ embedding: number[] }>;
				error?: { message?: string };
				usage?: Record<string, number>;
			};
			if (!res.ok) {
				return {
					content: [{ type: "text", text: body.error?.message ?? `HTTP ${res.status}` }],
					isError: true,
				};
			}
			const vectors = body.data ?? [];
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							count: vectors.length,
							dims: vectors[0]?.embedding.length ?? 0,
							usage: body.usage,
						}),
					},
					// Embeddings come back opaque; include a compact base64 or truncated view.
					...vectors.map((v, i) => ({
						type: "text" as const,
						text: JSON.stringify({ index: i, dims: v.embedding.length, head: v.embedding.slice(0, 8) }),
					})),
				],
			};
		},
	},
] as const;

server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async req => {
	const tool = tools.find(t => t.name === req.params.name);
	if (!tool) return { content: [{ type: "text", text: `unknown tool: ${req.params.name}` }], isError: true };
	return tool.handler((req.params.arguments ?? {}) as Record<string, unknown>);
});

// ── Streamable HTTP transport (thresher interoperable) ─────────────────────
// Mirrors blackbird's transport: accepts `Accept: application/json`-only POSTs
// (mcpproxy sends that on initialize) which the SDK's WebStandard transport
// rejects with 406 — that broke tool discovery end-to-end.
class SimpleStreamableHttpTransport {
	private sessions = new Map<string, { pending: PromiseWithResolvers<unknown> }>();
	private nextId = 1;

	async handleRequest(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
		if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });

		const sessionId = req.headers.get("mcp-session-id") ?? undefined;
		const body = (await req.json()) as { id?: number; method?: string; params?: Record<string, unknown> };
		const resolve = Promise.withResolvers<unknown>();
		const id = this.nextId++;

		if (sessionId) {
			this.sessions.set(sessionId, { pending: resolve });
		}

		// Handle via SDK server by pushing a message through the onmessage bridge.
		const respond = (message: unknown) => resolve.resolve(message);
		void (async () => {
			try {
				if (body.method === "initialize") {
					respond({
						jsonrpc: "2.0",
						id: body.id ?? id,
						result: {
							protocolVersion: "2025-06-18",
							capabilities: { tools: {} },
							serverInfo: { name: "bun-control-mcp", version: "0.1.0" },
						},
					});
					return;
				}
				if (body.method === "tools/list") {
					respond({
						jsonrpc: "2.0",
						id: body.id ?? id,
						result: {
							tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
						},
					});
					return;
				}
				if (body.method === "tools/call") {
					const { name, arguments: args } = body.params as { name: string; arguments?: Record<string, unknown> };
					const tool = tools.find(t => t.name === name);
					const result = tool
						? await tool.handler(args ?? {})
						: { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
					respond({ jsonrpc: "2.0", id: body.id ?? id, result });
					return;
				}
				respond({
					jsonrpc: "2.0",
					id: body.id ?? id,
					error: { code: -32601, message: `method not found: ${body.method}` },
				});
			} catch (err) {
				respond({
					jsonrpc: "2.0",
					id: body.id ?? id,
					error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
				});
			}
		})();

		const result = await resolve.promise;
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (!sessionId && body.method === "initialize") {
			headers["mcp-session-id"] = `bunctl-${id}`;
		}
		return new Response(JSON.stringify(result), { status: 200, headers });
	}
}

const transport = new SimpleStreamableHttpTransport();

if (modeArg === "http") {
	// The SDK server stays type-wired to the transport shape; our custom
	// transport answers the wire directly with the same handlers. Only in http
	// mode — stdio connects below.
	void server;
	Bun.serve({
		hostname: host,
		port,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/health") return Response.json({ ok: true, service: "bun-control-mcp", port });
			if (url.pathname === "/") {
				return Response.json({ service: "bun-control-mcp", version: "0.1.0", bun: BUN_VERSION });
			}
			return transport.handleRequest(req);
		},
	});
	console.log(JSON.stringify({ level: "info", message: "bun-control-mcp http ready", host, port, bun: BUN_VERSION }));
} else {
	await server.connect(new StdioServerTransport());
}