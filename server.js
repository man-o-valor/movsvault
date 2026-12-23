const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");

const rootDirectory = __dirname;
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const ipColorsPath = path.join(rootDirectory, "ip-colors.json");
const ipHashKeyPath = path.join(rootDirectory, ".ip-color-hash-key");
const randomColorUrl = "https://colornames.org/random/json/";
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

function loadOrCreateIpHashKey() {
	if (fs.existsSync(ipHashKeyPath)) {
		const key = fs.readFileSync(ipHashKeyPath, "utf8").trim();
		if (/^[0-9a-f]{64}$/i.test(key)) return Buffer.from(key, "hex");
	}
	const key = crypto.randomBytes(32);
	fs.writeFileSync(ipHashKeyPath, key.toString("hex"), { mode: 0o600 });
	return key;
}

const ipHashKey = loadOrCreateIpHashKey();

function loadIpColors() {
	if (!fs.existsSync(ipColorsPath)) return {};
	try {
		const colors = JSON.parse(fs.readFileSync(ipColorsPath, "utf8"));
		return colors && typeof colors === "object" && !Array.isArray(colors) ? colors : {};
	} catch (error) {
		console.error("Could not read ip-colors.json:", error.message);
		return {};
	}
}

let ipColors = loadIpColors();
const pendingIpColors = new Map();

function saveIpColors() {
	const temporaryPath = `${ipColorsPath}.tmp`;
	fs.writeFileSync(temporaryPath, `${JSON.stringify(ipColors, null, 2)}\n`);
	fs.renameSync(temporaryPath, ipColorsPath);
}

function hashIp(ip) {
	return crypto.createHmac("sha256", ipHashKey).update(ip).digest("hex");
}

async function requestRandomColor() {
	const response = await fetch(randomColorUrl, { signal: AbortSignal.timeout(10_000) });
	if (!response.ok) throw new Error(`Color service returned HTTP ${response.status}.`);
	const color = await response.json();
	if (
		typeof color?.name !== "string" ||
		typeof color?.hexCode !== "string" ||
		!/^[0-9a-f]{6}$/i.test(color.hexCode)
	) {
		throw new Error("Color service returned invalid data.");
	}
	return { name: color.name, hexCode: color.hexCode.toLowerCase() };
}

async function getIpColor(ip) {
	const hashedIp = hashIp(ip);
	if (ipColors[hashedIp]?.name && ipColors[hashedIp]?.hexCode) return ipColors[hashedIp];
	if (pendingIpColors.has(hashedIp)) return pendingIpColors.get(hashedIp);

	const assignment = (async () => {
		const color = await requestRandomColor();
		ipColors[hashedIp] = color;
		saveIpColors();
		return color;
	})();
	pendingIpColors.set(hashedIp, assignment);
	try {
		return await assignment;
	} finally {
		pendingIpColors.delete(hashedIp);
	}
}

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
		const webhookUrl = new URL("https://discord.com/api/webhooks/1568354927728926741/cfTq7fjeVxFm_WtEZii8tmTrQUx6rmO8GA24Zzr1CvV2HezrNOdLlekx7C0cBzrjqqwz");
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
	let ipColor;
	try {
		ipColor = await getIpColor(ip);
	} catch (error) {
		console.error("Could not assign a random color:", error.message);
		return sendJson(response, 502, { error: "Could not assign a sender color." });
	}
	const accentColor = Number.parseInt(ipColor.hexCode, 16);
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
					accent_color: accentColor,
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
					accent_color: accentColor,
					spoiler: false,
					components: [
						{ type: 10, content: body.message },
						{ type: 10, content: `-# sent by ${ipColor.name}` },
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