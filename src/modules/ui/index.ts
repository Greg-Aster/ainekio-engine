export type HudLabelMode = "icons" | "labels";

export type HudStoragePort = {
	getItem(key: string): string | null | undefined;
	setItem(key: string, value: string): void;
	removeItem?(key: string): void;
};

export type HudPanelDescriptor<TPanelId extends string = string> = {
	readonly id: TPanelId;
	readonly title: string;
	readonly description?: string;
	readonly icon?: string;
	readonly defaultOpen: boolean;
	readonly autoOpenOnActivity?: boolean;
	readonly shortcut?: string;
};

export type HudWorkspacePreset<TPanelId extends string = string> = {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly hudVisible?: boolean;
	readonly openPanels: Readonly<Partial<Record<TPanelId, boolean>>>;
};

export type HudWorkspaceSnapshot<TPanelId extends string = string> = {
	readonly hudVisible: boolean;
	readonly showLabels: boolean;
	readonly labelMode: HudLabelMode;
	readonly menuOpen: boolean;
	readonly openPanels: Readonly<Record<TPanelId, boolean>>;
	readonly unreadCounts: Readonly<Record<TPanelId, number>>;
	readonly activePresetId: string | null;
};

export type HudWorkspaceListener<TPanelId extends string = string> = (
	snapshot: HudWorkspaceSnapshot<TPanelId>,
) => void;

export type HudWorkspaceOptions<TPanelId extends string = string> = {
	readonly panels: readonly HudPanelDescriptor<TPanelId>[];
	readonly presets?: readonly HudWorkspacePreset<TPanelId>[];
	readonly defaultShowLabels?: boolean;
	readonly defaultHudVisible?: boolean;
	readonly storage?: HudStoragePort;
	readonly storageKey?: string;
};

type PersistedHudWorkspaceV1 = {
	readonly version: 1;
	readonly hudVisible?: boolean;
	readonly showLabels?: boolean;
	readonly openPanels?: Readonly<Record<string, boolean>>;
};

const DEFAULT_STORAGE_KEY = "ainekio.hud.workspace.v1";

export class HudWorkspaceController<TPanelId extends string = string> {
	readonly panels: readonly HudPanelDescriptor<TPanelId>[];
	readonly presets: readonly HudWorkspacePreset<TPanelId>[];

	readonly #panelMap = new Map<TPanelId, HudPanelDescriptor<TPanelId>>();
	readonly #defaultShowLabels: boolean;
	readonly #defaultHudVisible: boolean;
	readonly #storage: HudStoragePort | undefined;
	readonly #storageKey: string;
	readonly #listeners = new Set<HudWorkspaceListener<TPanelId>>();

	#hudVisible: boolean;
	#showLabels: boolean;
	#menuOpen = false;
	#openPanels: Record<TPanelId, boolean>;
	#unreadCounts: Record<TPanelId, number>;
	#seenActivityCounts: Record<TPanelId, number>;
	#totalActivityCounts: Record<TPanelId, number>;

	constructor(options: HudWorkspaceOptions<TPanelId>) {
		this.panels = [...options.panels];
		this.presets = [...(options.presets ?? [])];
		this.#defaultShowLabels = options.defaultShowLabels ?? false;
		this.#defaultHudVisible = options.defaultHudVisible ?? true;
		this.#storage = options.storage;
		this.#storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;

		const initialOpen = {} as Record<TPanelId, boolean>;
		const initialUnread = {} as Record<TPanelId, number>;
		const initialSeen = {} as Record<TPanelId, number>;
		const initialTotals = {} as Record<TPanelId, number>;

		for (const panel of this.panels) {
			this.#panelMap.set(panel.id, panel);
			initialOpen[panel.id] = panel.defaultOpen;
			initialUnread[panel.id] = 0;
			initialSeen[panel.id] = 0;
			initialTotals[panel.id] = 0;
		}

		this.#hudVisible = this.#defaultHudVisible;
		this.#showLabels = this.#defaultShowLabels;
		this.#openPanels = initialOpen;
		this.#unreadCounts = initialUnread;
		this.#seenActivityCounts = initialSeen;
		this.#totalActivityCounts = initialTotals;

		this.#hydrateFromStorage();
	}

	snapshot(): HudWorkspaceSnapshot<TPanelId> {
		return {
			hudVisible: this.#hudVisible,
			showLabels: this.#showLabels,
			labelMode: this.#showLabels ? "labels" : "icons",
			menuOpen: this.#menuOpen,
			openPanels: { ...this.#openPanels },
			unreadCounts: { ...this.#unreadCounts },
			activePresetId: this.#resolveActivePresetId(),
		};
	}

	subscribe(listener: HudWorkspaceListener<TPanelId>): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	isPanelOpen(panelId: TPanelId): boolean {
		return Boolean(this.#openPanels[panelId]);
	}

	setPanelOpen(
		panelId: TPanelId,
		open: boolean,
	): HudWorkspaceSnapshot<TPanelId> {
		if (!this.#panelMap.has(panelId)) {
			return this.snapshot();
		}
		const nextOpen = Boolean(open);
		const prevOpen = this.#openPanels[panelId];
		if (
			prevOpen === nextOpen &&
			(!nextOpen || this.#unreadCounts[panelId] === 0)
		) {
			return this.snapshot();
		}
		this.#openPanels[panelId] = nextOpen;
		if (nextOpen) {
			this.#hudVisible = true;
			this.#seenActivityCounts[panelId] =
				this.#totalActivityCounts[panelId] ?? 0;
			this.#unreadCounts[panelId] = 0;
		}
		this.#persistToStorage();
		return this.#emit();
	}

	togglePanel(panelId: TPanelId): HudWorkspaceSnapshot<TPanelId> {
		return this.setPanelOpen(panelId, !this.isPanelOpen(panelId));
	}

	setHudVisible(visible: boolean): HudWorkspaceSnapshot<TPanelId> {
		const next = Boolean(visible);
		if (this.#hudVisible === next) {
			return this.snapshot();
		}
		this.#hudVisible = next;
		if (next) {
			for (const panel of this.panels) {
				if (this.#openPanels[panel.id]) {
					this.#seenActivityCounts[panel.id] =
						this.#totalActivityCounts[panel.id] ?? 0;
					this.#unreadCounts[panel.id] = 0;
				}
			}
		}
		this.#persistToStorage();
		return this.#emit();
	}

	toggleHudVisible(): HudWorkspaceSnapshot<TPanelId> {
		return this.setHudVisible(!this.#hudVisible);
	}

	setShowLabels(showLabels: boolean): HudWorkspaceSnapshot<TPanelId> {
		const next = Boolean(showLabels);
		if (this.#showLabels === next) {
			return this.snapshot();
		}
		this.#showLabels = next;
		this.#persistToStorage();
		return this.#emit();
	}

	toggleShowLabels(): HudWorkspaceSnapshot<TPanelId> {
		return this.setShowLabels(!this.#showLabels);
	}

	setMenuOpen(open: boolean): HudWorkspaceSnapshot<TPanelId> {
		const next = Boolean(open);
		if (this.#menuOpen === next) {
			return this.snapshot();
		}
		this.#menuOpen = next;
		return this.#emit();
	}

	toggleMenu(): HudWorkspaceSnapshot<TPanelId> {
		return this.setMenuOpen(!this.#menuOpen);
	}

	notifyActivity(
		panelId: TPanelId,
		totalItems: number,
	): HudWorkspaceSnapshot<TPanelId> {
		const descriptor = this.#panelMap.get(panelId);
		if (!descriptor) {
			return this.snapshot();
		}
		const normalizedTotal = Math.max(0, Math.floor(totalItems));
		const prevTotal = this.#totalActivityCounts[panelId] ?? 0;
		const prevSeen = this.#seenActivityCounts[panelId] ?? 0;
		this.#totalActivityCounts[panelId] = normalizedTotal;

		if (normalizedTotal < prevSeen) {
			this.#seenActivityCounts[panelId] = normalizedTotal;
			if (this.#unreadCounts[panelId] !== 0) {
				this.#unreadCounts[panelId] = 0;
				return this.#emit();
			}
			return this.snapshot();
		}

		const isCurrentlyVisible = this.#hudVisible && this.#openPanels[panelId];
		if (isCurrentlyVisible) {
			this.#seenActivityCounts[panelId] = normalizedTotal;
			if (this.#unreadCounts[panelId] !== 0) {
				this.#unreadCounts[panelId] = 0;
				return this.#emit();
			}
			return this.snapshot();
		}

		if (
			normalizedTotal > prevTotal &&
			normalizedTotal > prevSeen &&
			descriptor.autoOpenOnActivity &&
			this.#hudVisible
		) {
			this.#openPanels[panelId] = true;
			this.#seenActivityCounts[panelId] = normalizedTotal;
			this.#unreadCounts[panelId] = 0;
			this.#persistToStorage();
			return this.#emit();
		}

		const nextUnread = Math.max(0, normalizedTotal - prevSeen);
		if (this.#unreadCounts[panelId] !== nextUnread) {
			this.#unreadCounts[panelId] = nextUnread;
			return this.#emit();
		}
		return this.snapshot();
	}

	applyPreset(presetId: string): HudWorkspaceSnapshot<TPanelId> {
		const preset = this.presets.find((item) => item.id === presetId);
		if (!preset) {
			return this.snapshot();
		}
		if (preset.hudVisible !== undefined) {
			this.#hudVisible = preset.hudVisible;
		} else {
			this.#hudVisible = true;
		}
		for (const panel of this.panels) {
			const configured = preset.openPanels[panel.id];
			const nextOpen = configured !== undefined ? Boolean(configured) : false;
			this.#openPanels[panel.id] = nextOpen;
			if (nextOpen && this.#hudVisible) {
				this.#seenActivityCounts[panel.id] =
					this.#totalActivityCounts[panel.id] ?? 0;
				this.#unreadCounts[panel.id] = 0;
			}
		}
		this.#persistToStorage();
		return this.#emit();
	}

	resetLayout(options?: {
		readonly resetPreferences?: boolean;
	}): HudWorkspaceSnapshot<TPanelId> {
		this.#hudVisible = this.#defaultHudVisible;
		if (options?.resetPreferences) {
			this.#showLabels = this.#defaultShowLabels;
		}
		for (const panel of this.panels) {
			this.#openPanels[panel.id] = panel.defaultOpen;
			if (panel.defaultOpen && this.#hudVisible) {
				this.#seenActivityCounts[panel.id] =
					this.#totalActivityCounts[panel.id] ?? 0;
				this.#unreadCounts[panel.id] = 0;
			}
		}
		this.#persistToStorage();
		return this.#emit();
	}

	#resolveActivePresetId(): string | null {
		for (const preset of this.presets) {
			const expectedHudVisible = preset.hudVisible ?? true;
			if (this.#hudVisible !== expectedHudVisible) {
				continue;
			}
			let matches = true;
			for (const panel of this.panels) {
				const expectedOpen = Boolean(preset.openPanels[panel.id] ?? false);
				if (this.#openPanels[panel.id] !== expectedOpen) {
					matches = false;
					break;
				}
			}
			if (matches) {
				return preset.id;
			}
		}
		return null;
	}

	#hydrateFromStorage(): void {
		if (!this.#storage) {
			return;
		}
		try {
			const raw = this.#storage.getItem(this.#storageKey);
			if (!raw) {
				return;
			}
			const parsed = JSON.parse(raw) as Partial<PersistedHudWorkspaceV1>;
			if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
				return;
			}
			if (typeof parsed.hudVisible === "boolean") {
				this.#hudVisible = parsed.hudVisible;
			}
			if (typeof parsed.showLabels === "boolean") {
				this.#showLabels = parsed.showLabels;
			}
			if (parsed.openPanels && typeof parsed.openPanels === "object") {
				for (const panel of this.panels) {
					const stored = parsed.openPanels[panel.id];
					if (typeof stored === "boolean") {
						this.#openPanels[panel.id] = stored;
					}
				}
			}
		} catch {
			// Ignore malformed persisted state and keep defaults.
		}
	}

	#persistToStorage(): void {
		if (!this.#storage) {
			return;
		}
		const payload: PersistedHudWorkspaceV1 = {
			version: 1,
			hudVisible: this.#hudVisible,
			showLabels: this.#showLabels,
			openPanels: { ...this.#openPanels },
		};
		try {
			this.#storage.setItem(this.#storageKey, JSON.stringify(payload));
		} catch {
			// Storage quota or permission restrictions should never disrupt HUD updates.
		}
	}

	#emit(): HudWorkspaceSnapshot<TPanelId> {
		const snap = this.snapshot();
		for (const listener of this.#listeners) {
			listener(snap);
		}
		return snap;
	}
}

export function createHudWorkspace<TPanelId extends string = string>(
	options: HudWorkspaceOptions<TPanelId>,
): HudWorkspaceController<TPanelId> {
	return new HudWorkspaceController(options);
}
