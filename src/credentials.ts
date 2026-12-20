import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { GoogleAuthOptions } from "google-auth-library";

// =============================================================================
// Credential source for every GoogleAuth the extension builds
//
// Order:
//   1. GOOGLE_APPLICATION_CREDENTIALS names an existing file: google-auth-library
//      reads it, as before.
//   2. macOS: a service account key stored in the login keychain as a generic
//      password (service PI_VERTEX_KEYCHAIN_SERVICE, default
//      "pi-vertex-anthropic"; account PI_VERTEX_KEYCHAIN_ACCOUNT, default
//      "mtm-genai-dev"; value: the key JSON). This keeps the key off disk. A
//      GOOGLE_APPLICATION_CREDENTIALS that names a missing file counts as unset.
//   3. Default Application Default Credentials, as before.
//
// The keychain is read at most once per process. The parsed key stays in
// memory only: it is never written to disk, never put into the credential pi
// stores, and never logged.
// =============================================================================

export const DEFAULT_KEYCHAIN_SERVICE = "pi-vertex-anthropic";
export const DEFAULT_KEYCHAIN_ACCOUNT = "mtm-genai-dev";
const SECURITY_BIN = "/usr/bin/security";

export type CredentialSourceName = "env key file" | "keychain" | "default ADC";

export interface CredentialSource {
	readonly source: CredentialSourceName;
	/** Why the keychain wasn't used, when it was consulted and skipped. */
	readonly reason?: string;
	readonly authOptions: Pick<GoogleAuthOptions, "credentials" | "projectId">;
}

type KeychainResult =
	| { ok: true; credentials: { client_email: string; private_key: string }; projectId?: string }
	| { ok: false; reason: string };

let keychain: Promise<KeychainResult> | undefined;
let lastLogged: string | undefined;

function runSecurity(service: string, account: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			SECURITY_BIN,
			["find-generic-password", "-s", service, "-a", account, "-w"],
			{ timeout: 10_000 },
			(error, stdout) => (error ? reject(error) : resolve(String(stdout))),
		);
	});
}

async function readKeychain(): Promise<KeychainResult> {
	const service = process.env.PI_VERTEX_KEYCHAIN_SERVICE?.trim() || DEFAULT_KEYCHAIN_SERVICE;
	const account = process.env.PI_VERTEX_KEYCHAIN_ACCOUNT?.trim() || DEFAULT_KEYCHAIN_ACCOUNT;
	let raw: string;
	try {
		raw = await runSecurity(service, account);
	} catch (error) {
		// `security` exits 44 (errSecItemNotFound) when the item doesn't exist.
		const code = (error as { code?: unknown }).code;
		return {
			ok: false,
			reason: code === 44 ? `no keychain item ${service}/${account}` : `security failed (exit ${String(code)})`,
		};
	}
	let parsed: { client_email?: unknown; private_key?: unknown; project_id?: unknown };
	try {
		parsed = JSON.parse(raw.trim());
	} catch {
		return { ok: false, reason: `keychain item ${service}/${account} is not valid JSON` };
	}
	if (typeof parsed?.client_email !== "string" || typeof parsed.private_key !== "string") {
		return { ok: false, reason: `keychain item ${service}/${account} has no client_email/private_key` };
	}
	return {
		ok: true,
		credentials: { client_email: parsed.client_email, private_key: parsed.private_key },
		projectId: typeof parsed.project_id === "string" && parsed.project_id ? parsed.project_id : undefined,
	};
}

function log(source: CredentialSource): void {
	const line = source.reason ? `${source.source} (keychain skipped: ${source.reason})` : source.source;
	if (line === lastLogged) return;
	lastLogged = line;
	if (process.env.PI_VERTEX_DEBUG) console.error(`pi-vertex-anthropic: credentials from ${line}`);
}

export async function resolveCredentialSource(): Promise<CredentialSource> {
	const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
	let result: CredentialSource;
	if (keyFile && existsSync(keyFile)) {
		result = { source: "env key file", authOptions: {} };
	} else if (process.platform !== "darwin") {
		result = { source: "default ADC", reason: "not macOS", authOptions: {} };
	} else {
		keychain ??= readKeychain();
		const read = await keychain;
		result = read.ok
			? { source: "keychain", authOptions: { credentials: read.credentials, projectId: read.projectId } }
			: { source: "default ADC", reason: read.reason, authOptions: {} };
	}
	log(result);
	return result;
}

/** Forget the keychain read and the last logged source. For tests. */
export function resetCredentialSource(): void {
	keychain = undefined;
	lastLogged = undefined;
}
