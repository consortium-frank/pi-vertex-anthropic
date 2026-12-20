import { vi } from "vitest";
import { keychainStub } from "./keychain-stub.ts";

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFile: (file: string, args: string[], _options: unknown, callback: (error: unknown, stdout: string) => void) => {
		keychainStub.calls.push([file, ...args]);
		const { code, stdout = "" } = keychainStub.respond();
		queueMicrotask(() => callback(code === 0 ? null : Object.assign(new Error("security failed"), { code }), stdout));
	},
}));
