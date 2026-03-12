import { z } from "zod";
import { CityResponse, Reader } from "maxmind";

// <begin> CHANGE THESE VALUES TO MATCH YOUR SERVICE </begin> -----------------

const SERVICE_NAME = "IP City Lookup";
const SERVICE_DESCRIPTION =
	"Look up city, country, and coordinates for any IP address using MaxMind GeoLite2.";
const COST = 0;
const TAGS = ["ip", "geolocation", "city", "country", "maxmind", "geoip"];

const RUN_REQUEST_SCHEMA = z.object({
	ip: z.union([z.ipv4(), z.ipv6()]),
});

const RUN_RESPONSE_SCHEMA = z.object({
	ip: z.string(),
	city: z.string().nullable(),
	country: z.string().nullable(),
	countryCode: z.string().nullable(),
	latitude: z.number().nullable(),
	longitude: z.number().nullable(),
	timezone: z.string().nullable(),
	accuracyRadius: z.number().nullable(),
});

const REQUEST_EXAMPLE: z.infer<typeof RUN_REQUEST_SCHEMA> = { ip: "8.8.8.8" };
const RESPONSE_EXAMPLE: z.infer<typeof RUN_RESPONSE_SCHEMA> = {
	ip: "8.8.8.8",
	city: "Mountain View",
	country: "United States",
	countryCode: "US",
	latitude: 37.386,
	longitude: -122.0838,
	timezone: "America/Los_Angeles",
	accuracyRadius: 1000,
};

// --- MaxMind Privacy Exclusions ---

interface Exclusion {
	network: bigint;
	prefixLen: number;
}

let cachedExclusions: Exclusion[] | null = null;
let exclusionsFetchedAt = 0;
const EXCLUSIONS_TTL_MS = 60 * 60 * 1000; // refresh every hour

function ipToBigInt(ip: string): bigint {
	if (ip.includes(":")) {
		// IPv6
		const expanded = expandIPv6(ip);
		const parts = expanded.split(":");
		let result = 0n;
		for (const part of parts) {
			result = (result << 16n) | BigInt(parseInt(part, 16));
		}
		return result;
	}
	// IPv4
	const parts = ip.split(".");
	let result = 0n;
	for (const part of parts) {
		result = (result << 8n) | BigInt(parseInt(part, 10));
	}
	return result;
}

function expandIPv6(ip: string): string {
	// Handle ::
	let parts = ip.split("::");
	let left = parts[0] ? parts[0].split(":") : [];
	let right = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	const middle = Array(missing).fill("0000");
	const full = [...left, ...middle, ...right];
	return full.map((p) => p.padStart(4, "0")).join(":");
}

function isIpInNetwork(
	ip: string,
	networkAddr: bigint,
	prefixLen: number,
): boolean {
	const isV6 = ip.includes(":");
	const totalBits = isV6 ? 128 : 32;
	const ipVal = ipToBigInt(ip);
	const shift = BigInt(totalBits - prefixLen);
	return (ipVal >> shift) === (networkAddr >> shift);
}

function parseCIDR(cidr: string): Exclusion {
	const [addr, prefix] = cidr.split("/");
	return {
		network: ipToBigInt(addr),
		prefixLen: parseInt(prefix, 10),
	};
}

async function getExclusions(env: Env): Promise<Exclusion[]> {
	const now = Date.now();
	if (cachedExclusions && now - exclusionsFetchedAt < EXCLUSIONS_TTL_MS) {
		return cachedExclusions;
	}

	const credentials = btoa(
		`${env.MAXMIND_ACCOUNT_ID}:${env.MAXMIND_LICENSE_KEY}`,
	);
	const res = await fetch("https://api.maxmind.com/privacy/exclusions", {
		headers: { Authorization: `Basic ${credentials}` },
	});

	if (!res.ok) {
		const body = await res.text();
		console.error(`Privacy exclusions API error: ${res.status} ${body}`);
		// If we have a stale cache, use it rather than failing
		if (cachedExclusions) return cachedExclusions;
		throw new Error(`Failed to fetch privacy exclusions: ${res.status}`);
	}

	const data = (await res.json()) as {
		exclusions: Array<{
			data_type: string;
			value: string;
		}>;
	};

	cachedExclusions = data.exclusions
		.filter((e) => e.data_type === "network")
		.map((e) => parseCIDR(e.value));
	exclusionsFetchedAt = now;
	return cachedExclusions;
}

function isExcluded(ip: string, exclusions: Exclusion[]): boolean {
	for (const ex of exclusions) {
		if (isIpInNetwork(ip, ex.network, ex.prefixLen)) {
			return true;
		}
	}
	return false;
}

// --- MaxMind DB Reader ---

let cachedReader: Reader<CityResponse> | null = null;

async function getReader(env: Env): Promise<Reader<CityResponse>> {
	if (cachedReader) return cachedReader;

	const obj = await env.GEODATA_BUCKET.get("GeoLite2-City.mmdb");
	if (!obj) {
		throw new Error("GeoLite2-City.mmdb not found in R2 bucket");
	}

	const arrayBuffer = await obj.arrayBuffer();
	const buffer = Buffer.from(arrayBuffer);
	cachedReader = new Reader<CityResponse>(buffer);
	return cachedReader;
}

const businessLogic = async (
	input: z.infer<typeof RUN_REQUEST_SCHEMA>,
	env: Env,
): Promise<z.infer<typeof RUN_RESPONSE_SCHEMA>> => {
	const exclusions = await getExclusions(env);
	if (isExcluded(input.ip, exclusions)) {
		throw new PrivacyExclusionError(input.ip);
	}

	const reader = await getReader(env);
	const result = reader.get(input.ip);

	return {
		ip: input.ip,
		city: result?.city?.names?.en ?? null,
		country: result?.country?.names?.en ?? null,
		countryCode: result?.country?.iso_code ?? null,
		latitude: result?.location?.latitude ?? null,
		longitude: result?.location?.longitude ?? null,
		timezone: result?.location?.time_zone ?? null,
		accuracyRadius: result?.location?.accuracy_radius ?? null,
	};
};

class PrivacyExclusionError extends Error {
	constructor(ip: string) {
		super(
			`IP ${ip} is excluded from geolocation results due to privacy regulations`,
		);
		this.name = "PrivacyExclusionError";
	}
}

// <end> CHANGE THESE VALUES TO MATCH YOUR SERVICE </end> ---------------------

const handleRun = async (request: Request, env: Env): Promise<Response> => {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const parsed = RUN_REQUEST_SCHEMA.safeParse(body);
	if (!parsed.success) {
		return Response.json(
			{ error: parsed.error.flatten().fieldErrors },
			{ status: 400 },
		);
	}

	try {
		return Response.json(await businessLogic(parsed.data, env));
	} catch (err) {
		if (err instanceof PrivacyExclusionError) {
			return Response.json({ error: err.message }, { status: 403 });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Internal error" },
			{ status: 500 },
		);
	}
};

const buildRunContract = (baseUrl: string) => ({
	method: "POST",
	endpointPath: `${baseUrl}/run`,
	inputSchema: z.toJSONSchema(RUN_REQUEST_SCHEMA),
	outputSchema: z.toJSONSchema(RUN_RESPONSE_SCHEMA),
	requestExampleJson: JSON.stringify(REQUEST_EXAMPLE),
	responseExampleJson: JSON.stringify(RESPONSE_EXAMPLE),
});

const handleContract = (request: Request): Response => {
	const baseUrl = new URL(request.url).origin;
	const runContract = buildRunContract(baseUrl);

	return Response.json({
		listing: {
			title: SERVICE_NAME,
			description: SERVICE_DESCRIPTION,
			tags: TAGS,
			listingState: "published",
			price: { currency: "USD", amountCents: COST, unit: "call" },
			runContract,
		},
		runContract,
	});
};

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/run" && request.method === "POST") {
			return handleRun(request, env);
		}

		if (url.pathname === "/contract" && request.method === "GET") {
			return handleContract(request);
		}

		if (url.pathname === "/" && request.method === "GET") {
			return Response.json({
				service: SERVICE_NAME,
				description: SERVICE_DESCRIPTION,
			});
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	},
} satisfies ExportedHandler<Env>;
