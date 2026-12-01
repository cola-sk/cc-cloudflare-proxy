// worker.js — Claude Code -> Cloudflare AI Gateway (/ai/v1/messages) proxy
//
// Improvements over the original:
//   * robust model-name normalisation (4-5 -> 4.5, dated snapshots, legacy ordering)
//   * forwards anthropic-beta and other AI Gateway headers
//   * keeps streaming intact (strips upstream content-length/content-encoding)
//   * handles CORS preflight instead of returning 405
//   * no request-body logging unless DEBUG=1
//   * merges system-role messages into a valid Anthropic `system` value

const ANTHROPIC_VERSION_DEFAULT = "2023-06-01";

// Client headers forwarded to AI Gateway.
const FORWARD_REQUEST_HEADERS = [
	"anthropic-version",
	"anthropic-beta",
	"cf-aig-gateway-id",
	"cf-aig-cache-ttl",
	"cf-aig-cache-key",
	"cf-aig-skip-cache",
	"cf-aig-metadata",
	"cf-aig-collect-log-payload",
];

// Upstream response headers that describe the *encoded* upstream body and must
// not be copied onto the streamed body we return.
const STRIP_RESPONSE_HEADERS = [
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"connection",
	"keep-alive",
];

const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "POST, OPTIONS",
	"Access-Control-Allow-Headers":
		"Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta, cf-aig-gateway-id",
	"Access-Control-Max-Age": "86400",
};

/**
 * Map any Claude model name a client may send onto a Cloudflare catalog ID.
 *
 *   claude-sonnet-5-5            -> anthropic/claude-sonnet-5.5
 *   claude-sonnet-4-5-20250929   -> anthropic/claude-sonnet-4.5
 *   claude-haiku-4-5@20251001    -> anthropic/claude-haiku-4.5
 *   claude-opus-5                -> anthropic/claude-opus-5
 *   claude-3-5-sonnet-20241022   -> anthropic/claude-sonnet-3.5
 *   anthropic/claude-fable-5.2   -> anthropic/claude-fable-5.2
 */
function normalizeModel(raw) {
	if (typeof raw !== "string" || raw.length === 0) return raw;

	let model = raw.trim();
	if (model.startsWith("anthropic/")) model = model.slice("anthropic/".length);

	// Drop snapshot / date suffixes: -20250929, @20250929, -latest
	model = model.replace(/[@-]\d{8}$/, "").replace(/-latest$/, "");

	// claude-<family>-<major>-<minor>  ->  claude-<family>-<major>.<minor>
	model = model.replace(/^(claude-[a-z]+)-(\d+)-(\d+)$/, "$1-$2.$3");

	// Legacy ordering: claude-<major>-<minor>-<family>  ->  claude-<family>-<major>.<minor>
	model = model.replace(/^claude-(\d+)-(\d+)-(sonnet|opus|haiku)$/, "claude-$3-$1.$2");

	return `anthropic/${model}`;
}

/**
 * Anthropic only accepts `user` / `assistant` in `messages`. Fold any
 * `system`-role messages into `body.system`, preserving block arrays.
 */
function normalizeMessages(body) {
	if (!Array.isArray(body.messages)) return;

	const kept = [];
	const systemParts = [];

	if (typeof body.system === "string" && body.system) {
		systemParts.push(body.system);
	} else if (Array.isArray(body.system)) {
		systemParts.push(...body.system);
	}

	for (const msg of body.messages) {
		if (!msg || typeof msg !== "object") continue;

		if (msg.role === "user" || msg.role === "assistant") {
			kept.push(msg);
			continue;
		}

		if (msg.role === "system") {
			if (typeof msg.content === "string") {
				systemParts.push(msg.content);
			} else if (Array.isArray(msg.content)) {
				systemParts.push(...msg.content);
			} else if (msg.content != null) {
				systemParts.push(String(msg.content));
			}
		}
	}

	body.messages = kept;

	if (systemParts.length === 0) return;

	const hasBlock = systemParts.some((part) => typeof part === "object" && part !== null);
	body.system = hasBlock
		? systemParts.map((part) => (typeof part === "string" ? { type: "text", text: part } : part))
		: systemParts.join("\n\n");
}

function jsonResponse(payload, status) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "Content-Type": "application/json", ...CORS_HEADERS },
	});
}

export default {
	async fetch(request, env) {
		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: CORS_HEADERS });
		}

		if (request.method !== "POST") {
			return jsonResponse({ error: "Method not allowed" }, 405);
		}

		let body;
		try {
			body = await request.json();
		} catch {
			return jsonResponse({ error: "Invalid JSON body" }, 400);
		}

		body.model = normalizeModel(body.model);
		normalizeMessages(body);

		const headers = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.CF_API_TOKEN}`,
		};

		for (const name of FORWARD_REQUEST_HEADERS) {
			const value = request.headers.get(name);
			if (value) headers[name] = value;
		}

		if (!headers["anthropic-version"]) {
			headers["anthropic-version"] = ANTHROPIC_VERSION_DEFAULT;
		}

		const targetUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/v1/messages`;

		if (env.DEBUG === "1") {
			console.log("proxy ->", body.model, "stream:", body.stream === true);
		}

		let upstream;
		try {
			upstream = await fetch(targetUrl, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
			});
		} catch (err) {
			return jsonResponse({ error: "Upstream request failed", detail: String(err) }, 502);
		}

		const responseHeaders = new Headers();
		for (const [key, value] of upstream.headers) {
			if (!STRIP_RESPONSE_HEADERS.includes(key.toLowerCase())) {
				responseHeaders.set(key, value);
			}
		}
		for (const [key, value] of Object.entries(CORS_HEADERS)) {
			responseHeaders.set(key, value);
		}

		if (env.DEBUG === "1") {
			console.log("upstream status:", upstream.status);
		}

		return new Response(upstream.body, {
			status: upstream.status,
			headers: responseHeaders,
		});
	},
};
