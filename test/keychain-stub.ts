// Every test runs with `node:child_process` stubbed (test/setup.ts), so no test
// reads the developer's real keychain. By default the item doesn't exist.
export const keychainStub: {
	calls: string[][];
	respond: () => { code: number; stdout?: string };
} = {
	calls: [],
	respond: () => ({ code: 44 }),
};

export function resetKeychainStub(): void {
	keychainStub.calls = [];
	keychainStub.respond = () => ({ code: 44 });
}
