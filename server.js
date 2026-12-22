const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const csscolors = require('css-color-names');

const rootDirectory = __dirname;
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const contentTypes = {
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".png": "image/png",
	".ttf": "font/ttf",
};

function loadLocalEnvironment() {
	const environmentPath = path.join(rootDirectory, ".env");
	if (!fs.existsSync(environmentPath)) return;

	for (const line of fs.readFileSync(environmentPath, "utf8").split(/\r?\n/)) {
		const match = line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!match || Object.hasOwn(process.env, match[1])) continue;
		let value = match[2].trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		process.env[match[1]] = value;
	}
}

loadLocalEnvironment();

function sendJson(response, statusCode, body) {
	response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(body));
}

async function readJsonBody(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > 2 * 1024 * 1024) throw new Error("Request body too large.");
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function getWebhookUrl() {
	try {
		const webhookUrl = new URL(process.env.DISCORD_WEBHOOK_URL);
		const allowedWebhookHosts = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);
		if (
			webhookUrl.protocol !== "https:" ||
			!allowedWebhookHosts.has(webhookUrl.hostname) ||
			!/^\/api\/webhooks\/\d+\/[^/]+$/.test(webhookUrl.pathname)
		) {
			return null;
		}
		return webhookUrl;
	} catch {
		return null;
	}
}

function getClientIp(request) {
	const cloudflareIp = request.headers["cf-connecting-ip"];
	if (typeof cloudflareIp === "string" && cloudflareIp.trim()) return cloudflareIp.trim();

	const realIp = request.headers["x-real-ip"];
	if (typeof realIp === "string" && realIp.trim()) return realIp.trim();

	const forwardedFor = request.headers["x-forwarded-for"];
	if (typeof forwardedFor === "string" && forwardedFor.trim()) {
		return forwardedFor.split(",")[0].trim();
	}

	return request.socket.remoteAddress ?? "unknown";
}

function getIpColor(ip) {
	const colorNames = Object.keys(csscolors).filter((name) => /^#[0-9a-f]{6}$/i.test(csscolors[name]));
	const digest = crypto.createHash("sha256").update(ip).digest();
	const colorName = colorNames[digest.readUInt32BE(0) % colorNames.length];
	const hex = csscolors[colorName].replace("#", "");
	return {
		name: colorName,
		accentColor: Number.parseInt(hex, 16),
	};
}

async function handleSubmission(request, response) {
	if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
		return sendJson(response, 415, { error: "Expected a JSON request." });
	}

	let body;
	try {
		body = await readJsonBody(request);
	} catch {
		return sendJson(response, 400, { error: "Invalid request body." });
	}

	const webhookUrl = getWebhookUrl();
	if (!webhookUrl) {
		return sendJson(response, 500, { error: "The Discord webhook is not configured." });
	}
	webhookUrl.searchParams.set("with_components", "true");
	webhookUrl.searchParams.set("wait", "true");

	let ip = getClientIp(request);
	const ipColor = getIpColor(ip);
	let discordMessage;
	let drawingBuffer = null;

	if (body?.type === "drawing") {
		if (typeof body.image !== "string") {
			return sendJson(response, 400, { error: "A drawing image is required." });
		}
		const imageMatch = body.image.match(/^data:image\/png;base64,(.+)$/);
		if (!imageMatch) {
			return sendJson(response, 400, { error: "The drawing must be a PNG image." });
		}
		drawingBuffer = Buffer.from(imageMatch[1], "base64");
		if (
			drawingBuffer.length === 0 ||
			drawingBuffer.length > 4 * 1024 * 1024 ||
			drawingBuffer[0] !== 0x89 ||
			drawingBuffer[1] !== 0x50 ||
			drawingBuffer[2] !== 0x4e ||
			drawingBuffer[3] !== 0x47
		) {
			return sendJson(response, 400, { error: "Invalid drawing image." });
		}
		discordMessage = {
			flags: 1 << 15,
			allowed_mentions: { parse: [] },
			components: [
				{
					type: 17,
					accent_color: ipColor.accentColor,
					spoiler: false,
					components: [
						{
							type: 12,
							items: [
								{
									media: { url: "attachment://drawing.png" },
									description: null,
									spoiler: false,
								},
							],
						},
						{ type: 10, content: `-# sent by ${ipColor.name}` },
					],
				},
			],
		};
	} else {
		if (typeof body.message !== "string" || !body.message.trim() || body.message.length > 2000) {
			return sendJson(response, 400, { error: "Message must contain 1 to 2000 characters." });
		}
		console.log(`${ip} said:\n${body.message}`);
		discordMessage = {
			flags: 1 << 15,
			allowed_mentions: { parse: [] },
			components: [
				{
					type: 17,
					accent_color: ipColor.accentColor,
					spoiler: false,
					components: [
						{ type: 10, content: body.message },
						{ type: 10, content: `-# Sent by: ${ipColor.name}` },
					],
				},
			],
		};
	}

	try {
		let requestOptions;
		if (drawingBuffer) {
			const form = new FormData();
			form.set("payload_json", JSON.stringify(discordMessage));
			form.set("files[0]", new Blob([new Uint8Array(drawingBuffer)], { type: "image/png" }), "drawing.png");
			requestOptions = { method: "POST", body: form };
		} else {
			requestOptions = {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(discordMessage),
			};
		}
		const discordResponse = await fetch(webhookUrl, requestOptions);
		if (!discordResponse.ok) {
			const responseBody = await discordResponse.text();
			let discordError = "Discord could not accept the message.";
			try {
				const details = JSON.parse(responseBody);
				if (typeof details.message === "string") discordError = details.message;
				if (details.code) discordError += ` (${details.code})`;
			} catch {
				if (responseBody) discordError = responseBody.slice(0, 300);
			}
			console.error(`Discord webhook returned HTTP ${discordResponse.status}: ${discordError}`);
			return sendJson(response, 502, { error: discordError });
		}
		response.writeHead(204, { "Cache-Control": "no-store" });
		response.end();
	} catch (error) {
		console.error("Discord webhook request failed:", error.message);
		sendJson(response, 502, { error: "Discord could not be reached." });
	}
}

async function serveStaticFile(request, response, pathname) {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return sendJson(response, 405, { error: "Method not allowed." });
	}

	let relativePath;
	try {
		relativePath = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
	} catch {
		return sendJson(response, 400, { error: "Invalid path." });
	}
	const filePath = path.resolve(rootDirectory, `.${relativePath}`);
	if (
		(!filePath.startsWith(`${rootDirectory}${path.sep}`) && filePath !== path.join(rootDirectory, "index.html")) ||
		path.relative(rootDirectory, filePath).split(path.sep).some((part) => part.startsWith("."))
	) {
		return sendJson(response, 404, { error: "Not found." });
	}

	try {
		const content = await fs.promises.readFile(filePath);
		response.writeHead(200, {
			"Content-Type": contentTypes[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
			"X-Content-Type-Options": "nosniff",
		});
		response.end(request.method === "HEAD" ? undefined : content);
	} catch {
		sendJson(response, 404, { error: "Not found." });
	}
}

const server = http.createServer(async (request, response) => {
	const requestUrl = new URL(request.url, "http://localhost");
	if (request.method === "POST" && requestUrl.pathname === "/api/gimmick") {
		return handleSubmission(request, response);
	}
	return serveStaticFile(request, response, requestUrl.pathname);
});

server.listen(port, "0.0.0.0", () => {
	console.log(`Mov's Vault is running at http://localhost:${port}`);
});