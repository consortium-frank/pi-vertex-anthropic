import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getVertexClient } from "../src/client.ts";
import { resetCredentialSource, resolveCredentialSource } from "../src/credentials.ts";
import { loginAdc, refreshAdc } from "../src/login.ts";
import { keychainStub, resetKeychainStub } from "./keychain-stub.ts";

const auth = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));

vi.mock("google-auth-library", () => ({
	GoogleAuth: class {
		constructor(options: Record<string, unknown>) {
			auth.options.push(options);
		}
		async getClient() {
			return { getRequestHeaders: async () => new Headers({ authorization: "Bearer test" }) };
		}
		async getProjectId() {
			return "auto-detected-project";
		}
	},
}));

const PRIVATE_KEY_MATERIAL = "stub-private-key-material";
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${PRIVATE_KEY_MATERIAL}\n-----END PRIVATE KEY-----\n`;
const CLIENT_EMAIL = "stub-sa@keychain-project.iam.gserviceaccount.com";
const KEY_ID = "stub-private-key-id";
const KEY_JSON = JSON.stringify({
	type: "service_account",
	project_id: "keychain-project",
	private_key_id: KEY_ID,
	private_key: PRIVATE_KEY,
	client_email: CLIENT_EMAIL,
});
const SECURITY_CALL = [
	"/usr/bin/security",
	"find-generic-password",
	"-s",
	"pi-vertex-anthropic",
	"-a",
	"mtm-genai-dev",
	"-w",
];

const ENV = [
	"GOOGLE_APPLICATION_CREDENTIALS",
	"ANTHROPIC_VERTEX_PROJECT_ID",
	"GOOGLE_CLOUD_PROJECT",
	"GCLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"PI_VERTEX_DEBUG",
	"PI_VERTEX_KEYCHAIN_SERVICE",
	"PI_VERTEX_KEYCHAIN_ACCOUNT",
] as const;

const CALLBACKS = { onSelect: async () => "global" } as unknown as OAuthLoginCallbacks;

describe("credential source order", () => {
	let saved: Record<string, string | undefined>;
	const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
	let dir: string;
	let logged: string[];

	function setPlatform(value: string) {
		Object.defineProperty(process, "platform", { ...platform, value });
	}

	beforeEach(() => {
		saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
		for (const k of ENV) delete process.env[k];
		process.env.GOOGLE_CLOUD_LOCATION = "global";
		process.env.PI_VERTEX_DEBUG = "1";
		setPlatform("darwin");
		dir = mkdtempSync(join(tmpdir(), "vertex-keychain-"));
		auth.options = [];
		logged = [];
		for (const method of ["log", "info", "warn", "error", "debug"] as const) {
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
				logged.push(args.map(String).join(" "));
			});
		}
		resetKeychainStub();
		resetCredentialSource();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		Object.defineProperty(process, "platform", platform);
		rmSync(dir, { recursive: true, force: true });
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	it("uses an existing GOOGLE_APPLICATION_CREDENTIALS file and doesn't call security", async () => {
		const keyFile = join(dir, "key.json");
		writeFileSync(keyFile, "{}");
		process.env.GOOGLE_APPLICATION_CREDENTIALS = keyFile;
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });

		await loginAdc(CALLBACKS);

		expect(keychainStub.calls).toEqual([]);
		expect(auth.options[0]).not.toHaveProperty("credentials");
		expect(logged).toEqual(["pi-vertex-anthropic: credentials from env key file"]);
	});

	it("uses the keychain key when GOOGLE_APPLICATION_CREDENTIALS is unset", async () => {
		keychainStub.respond = () => ({ code: 0, stdout: `${KEY_JSON}\n` });

		const credential = await loginAdc(CALLBACKS);

		expect(keychainStub.calls).toEqual([SECURITY_CALL]);
		expect(auth.options[0]).toMatchObject({
			credentials: { client_email: CLIENT_EMAIL, private_key: PRIVATE_KEY },
			projectId: "keychain-project",
		});
		expect(credential.projectId).toBe("keychain-project");
		expect(logged).toEqual(["pi-vertex-anthropic: credentials from keychain"]);
	});

	it("honors PI_VERTEX_KEYCHAIN_SERVICE and PI_VERTEX_KEYCHAIN_ACCOUNT", async () => {
		process.env.PI_VERTEX_KEYCHAIN_SERVICE = "other-service";
		process.env.PI_VERTEX_KEYCHAIN_ACCOUNT = "other-account";
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });

		expect((await resolveCredentialSource()).source).toBe("keychain");
		expect(keychainStub.calls).toEqual([
			["/usr/bin/security", "find-generic-password", "-s", "other-service", "-a", "other-account", "-w"],
		]);
	});

	it("treats a GOOGLE_APPLICATION_CREDENTIALS that names a missing file as unset", async () => {
		const deadPath = join(dir, "deleted-key.json");
		process.env.GOOGLE_APPLICATION_CREDENTIALS = deadPath;
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });

		await loginAdc(CALLBACKS);

		expect(keychainStub.calls).toEqual([SECURITY_CALL]);
		expect(auth.options[0]).toHaveProperty("credentials");
		expect(auth.options[0]).not.toHaveProperty("keyFilename");
		expect(JSON.stringify(auth.options[0])).not.toContain(deadPath);
	});

	it.each([
		["no item", { code: 44 }, "no keychain item pi-vertex-anthropic/mtm-genai-dev"],
		["a failing security call", { code: 1 }, "security failed (exit 1)"],
		[
			"invalid JSON",
			{ code: 0, stdout: "not json" },
			"keychain item pi-vertex-anthropic/mtm-genai-dev is not valid JSON",
		],
		[
			"JSON without a key",
			{ code: 0, stdout: '{"type":"service_account"}' },
			"keychain item pi-vertex-anthropic/mtm-genai-dev has no client_email/private_key",
		],
	])("falls back to default ADC on %s, with the reason in the source line", async (_name, response, reason) => {
		keychainStub.respond = () => response;

		const source = await resolveCredentialSource();

		expect(source).toEqual({ source: "default ADC", reason, authOptions: {} });
		expect(logged).toEqual([`pi-vertex-anthropic: credentials from default ADC (keychain skipped: ${reason})`]);
	});

	it("falls back to default ADC off macOS without calling security", async () => {
		setPlatform("linux");
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });

		expect(await resolveCredentialSource()).toEqual({ source: "default ADC", reason: "not macOS", authOptions: {} });
		expect(keychainStub.calls).toEqual([]);
	});

	it("logs nothing without PI_VERTEX_DEBUG", async () => {
		delete process.env.PI_VERTEX_DEBUG;
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });

		await resolveCredentialSource();

		expect(logged).toEqual([]);
	});

	it("reads the keychain once and logs the source once across logins, refreshes and requests", async () => {
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });

		const credential = await loginAdc(CALLBACKS);
		await refreshAdc(credential);
		await getVertexClient("keychain-project", "global");
		await getVertexClient("keychain-project", "us-east5");
		await resolveCredentialSource();

		expect(keychainStub.calls).toEqual([SECURITY_CALL]);
		expect(logged).toEqual(["pi-vertex-anthropic: credentials from keychain"]);
	});

	it("keeps the key out of logs, progress messages and the stored credential", async () => {
		keychainStub.respond = () => ({ code: 0, stdout: KEY_JSON });
		const progress: string[] = [];

		const credential = await loginAdc({ ...CALLBACKS, onProgress: (m: string) => progress.push(m) });
		const refreshed = await refreshAdc(credential);

		expect(progress).toContain("Credentials from keychain.");
		const visible = JSON.stringify([logged, progress, credential, refreshed]);
		for (const secret of [PRIVATE_KEY_MATERIAL, "BEGIN PRIVATE KEY", KEY_ID, CLIENT_EMAIL]) {
			expect(visible).not.toContain(secret);
		}
		expect(credential).toMatchObject({ access: "adc", refresh: "adc" });
	});
});
