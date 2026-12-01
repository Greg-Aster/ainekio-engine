import type { HudStoragePort } from "../../modules/ui/index.js";

export function createBrowserHudStorage(
	kind: "local" | "session" = "local",
): HudStoragePort {
	const resolveTarget = (): Storage | undefined => {
		try {
			if (typeof window === "undefined") {
				return undefined;
			}
			return kind === "local" ? window.localStorage : window.sessionStorage;
		} catch {
			return undefined;
		}
	};

	return {
		getItem(key: string): string | null | undefined {
			try {
				return resolveTarget()?.getItem(key);
			} catch {
				return undefined;
			}
		},
		setItem(key: string, value: string): void {
			try {
				resolveTarget()?.setItem(key, value);
			} catch {
				// Ignore private-browsing or quota errors.
			}
		},
		removeItem(key: string): void {
			try {
				resolveTarget()?.removeItem(key);
			} catch {
				// Ignore private-browsing or quota errors.
			}
		},
	};
}
