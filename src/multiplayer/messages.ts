import type { NetworkPeerId } from "../modules/networking/index.js";

export type { NetworkPeerId };

export type MultiplayerMode = "idle" | "host" | "client";

export type MultiplayerConnectionStatus =
	| "disabled"
	| "idle"
	| "connecting"
	| "connected"
	| "disconnected"
	| "error";

export type MultiplayerAccessMode = "open" | "invite-key" | "passcode";

export type MultiplayerRoomSettings = {
	readonly accessMode: MultiplayerAccessMode;
	readonly roomKey?: string;
	readonly maxPeers: number;
	readonly allowChat: boolean;
	readonly locked: boolean;
};

export type MultiplayerHostConfigInput = {
	readonly accessMode?: MultiplayerAccessMode;
	readonly roomKey?: string;
	readonly maxPeers?: number;
	readonly allowChat?: boolean;
	readonly locked?: boolean;
};

export const DEFAULT_MAX_MULTIPLAYER_PEERS = 8;
export const MIN_MAX_MULTIPLAYER_PEERS = 1;
export const MAX_MAX_MULTIPLAYER_PEERS = 24;
export const MAX_COORDINATE_ABS = 2000;
export const MAX_JOINT_COUNT = 24;

/**
 * Shared wire-compatible player/actor pose schema across @ainekio/engine consumers.
 * Core fields (`position`, `rotation`, `tick`) support standard 3D avatars; optional
 * articulated actor metadata (`robotModel`, `jointsDeg`, `levelId`, `displayName`,
 * `faceName`) is read by simulator peers and safely ignored by simpler clients.
 */
export type MultiplayerPlayerPose = {
	readonly position: readonly [number, number, number];
	readonly rotation?: readonly [number, number, number, number];
	readonly tick: number;
	readonly robotModel?: string;
	readonly jointsDeg?: readonly number[];
	readonly levelId?: string;
	readonly displayName?: string;
	readonly faceName?: string;
};

export type MultiplayerRemotePlayer = {
	readonly peerId: NetworkPeerId;
	readonly pose: MultiplayerPlayerPose;
	readonly updatedAt: number;
};

export type MultiplayerChatMessage = {
	readonly id: string;
	readonly senderId: NetworkPeerId;
	readonly senderName?: string;
	readonly text: string;
	readonly timestamp: string;
};

export type MultiplayerLogEntry = {
	readonly message: string;
	readonly type: "info" | "success" | "error" | "warn";
	readonly timestamp: string;
};

export type MultiplayerWireMessage =
	| {
			readonly type: "multiplayer:player-pose";
			readonly peerId: NetworkPeerId;
			readonly pose: MultiplayerPlayerPose;
	  }
	| {
			readonly type: "multiplayer:full-state";
			readonly players: readonly MultiplayerRemotePlayer[];
	  }
	| {
			readonly type: "multiplayer:chat";
			readonly message: MultiplayerChatMessage;
	  }
	| {
			readonly type: "multiplayer:auth";
			readonly roomKey: string;
			readonly displayName?: string;
	  }
	| {
			readonly type: "multiplayer:kick";
			readonly reason?: string;
	  };

export type MultiplayerSnapshot = {
	readonly enabled: boolean;
	readonly mode: MultiplayerMode;
	readonly status: MultiplayerConnectionStatus;
	readonly localPeerId?: NetworkPeerId;
	readonly displayName: string;
	readonly roomName?: string;
	readonly roomSettings?: MultiplayerRoomSettings;
	readonly connectedPeers: readonly NetworkPeerId[];
	readonly bannedPeers: readonly NetworkPeerId[];
	readonly remotePlayers: readonly MultiplayerRemotePlayer[];
	readonly chatMessages: readonly MultiplayerChatMessage[];
	readonly logs: readonly MultiplayerLogEntry[];
	readonly error?: string;
};

export function isMultiplayerWireMessage(
	value: unknown,
): value is MultiplayerWireMessage {
	if (!isRecord(value) || typeof value.type !== "string") {
		return false;
	}

	switch (value.type) {
		case "multiplayer:player-pose":
			return (
				typeof value.peerId === "string" &&
				value.peerId.length > 0 &&
				value.peerId.length <= 128 &&
				sanitizePlayerPose(value.pose) !== undefined
			);
		case "multiplayer:full-state":
			return Array.isArray(value.players) && value.players.length <= 64;
		case "multiplayer:chat":
			return isRecord(value.message) && typeof value.message.text === "string";
		case "multiplayer:auth":
			return typeof value.roomKey === "string" && value.roomKey.length <= 64;
		case "multiplayer:kick":
			return (
				value.reason === undefined ||
				(typeof value.reason === "string" && value.reason.length <= 240)
			);
		default:
			return false;
	}
}

export function normalizeRoomName(roomName: string): string {
	return roomName
		.trim()
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^a-z0-9-]/g, "")
		.slice(0, 40);
}

export function sanitizeDisplayName(name: string): string {
	return stripControlChars(name).trim().replace(/\s+/g, " ").slice(0, 24);
}

export function sanitizeRoomKey(raw: string): string {
	return stripControlChars(raw).trim().slice(0, 48);
}

export function generateRoomKey(length = 12): string {
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
	const safeLen = Math.max(6, Math.min(32, Math.floor(length)));
	const bytes = new Uint8Array(safeLen);
	if (
		globalThis.crypto &&
		typeof globalThis.crypto.getRandomValues === "function"
	) {
		globalThis.crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < safeLen; i += 1) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
	}
	let out = "";
	for (let i = 0; i < safeLen; i += 1) {
		out += alphabet[(bytes[i] ?? 0) % alphabet.length];
	}
	return out;
}

export function normalizeRoomSettings(
	input?: MultiplayerHostConfigInput,
): MultiplayerRoomSettings {
	const accessMode: MultiplayerAccessMode =
		input?.accessMode === "invite-key" || input?.accessMode === "passcode"
			? input.accessMode
			: "open";
	const rawMax =
		typeof input?.maxPeers === "number" && Number.isFinite(input.maxPeers)
			? Math.round(input.maxPeers)
			: DEFAULT_MAX_MULTIPLAYER_PEERS;
	const maxPeers = Math.max(
		MIN_MAX_MULTIPLAYER_PEERS,
		Math.min(MAX_MAX_MULTIPLAYER_PEERS, rawMax),
	);
	const allowChat = input?.allowChat ?? true;
	const locked = Boolean(input?.locked);

	let roomKey: string | undefined;
	if (accessMode === "invite-key") {
		const candidate = input?.roomKey ? sanitizeRoomKey(input.roomKey) : "";
		roomKey = candidate.length >= 4 ? candidate : generateRoomKey(12);
	} else if (accessMode === "passcode") {
		const candidate = input?.roomKey ? sanitizeRoomKey(input.roomKey) : "";
		roomKey = candidate.length > 0 ? candidate : generateRoomKey(6);
	}

	return {
		accessMode,
		...(roomKey ? { roomKey } : {}),
		maxPeers,
		allowChat,
		locked,
	};
}

export function sanitizePlayerPose(
	value: unknown,
): MultiplayerPlayerPose | undefined {
	if (!isRecord(value) || !Array.isArray(value.position)) {
		return undefined;
	}
	if (value.position.length !== 3) {
		return undefined;
	}
	const px = value.position[0];
	const py = value.position[1];
	const pz = value.position[2];
	if (!isFiniteNumber(px) || !isFiniteNumber(py) || !isFiniteNumber(pz)) {
		return undefined;
	}
	const position: readonly [number, number, number] = [
		clamp(px, -MAX_COORDINATE_ABS, MAX_COORDINATE_ABS),
		clamp(py, -MAX_COORDINATE_ABS, MAX_COORDINATE_ABS),
		clamp(pz, -MAX_COORDINATE_ABS, MAX_COORDINATE_ABS),
	];

	const tick =
		isFiniteNumber(value.tick) && value.tick >= 0 ? Math.floor(value.tick) : 0;

	let rotation: readonly [number, number, number, number] | undefined;
	if (Array.isArray(value.rotation) && value.rotation.length === 4) {
		const rx = value.rotation[0];
		const ry = value.rotation[1];
		const rz = value.rotation[2];
		const rw = value.rotation[3];
		if (
			isFiniteNumber(rx) &&
			isFiniteNumber(ry) &&
			isFiniteNumber(rz) &&
			isFiniteNumber(rw)
		) {
			const norm = Math.hypot(rx, ry, rz, rw);
			if (norm > 1e-4 && norm < 100) {
				rotation = [rx / norm, ry / norm, rz / norm, rw / norm];
			}
		}
	}

	let jointsDeg: readonly number[] | undefined;
	if (Array.isArray(value.jointsDeg) && value.jointsDeg.length > 0) {
		const cleanJoints: number[] = [];
		const limit = Math.min(MAX_JOINT_COUNT, value.jointsDeg.length);
		for (let i = 0; i < limit; i += 1) {
			const v = value.jointsDeg[i];
			if (!isFiniteNumber(v)) {
				return undefined;
			}
			cleanJoints.push(clamp(v, -360, 360));
		}
		jointsDeg = cleanJoints;
	}

	const robotModel = sanitizeIdentifier(value.robotModel, 16);
	const levelId = sanitizeIdentifier(value.levelId, 32);
	const faceName = sanitizeIdentifier(value.faceName, 24);
	const displayName =
		typeof value.displayName === "string"
			? sanitizeDisplayName(value.displayName)
			: "";

	return {
		position,
		...(rotation ? { rotation } : {}),
		tick,
		...(robotModel ? { robotModel } : {}),
		...(jointsDeg ? { jointsDeg } : {}),
		...(levelId ? { levelId } : {}),
		...(displayName ? { displayName } : {}),
		...(faceName ? { faceName } : {}),
	};
}

export function sanitizeChatMessage(
	value: unknown,
	forcedSenderId?: NetworkPeerId,
	fallbackTimestamp?: string,
): MultiplayerChatMessage | undefined {
	if (!isRecord(value) || typeof value.text !== "string") {
		return undefined;
	}
	const text = stripControlChars(value.text).trim().slice(0, 200);
	if (text.length === 0) {
		return undefined;
	}
	const rawSender =
		forcedSenderId ??
		(typeof value.senderId === "string" ? value.senderId.trim() : "");
	if (!rawSender || rawSender.length > 128) {
		return undefined;
	}
	const id =
		typeof value.id === "string" && value.id.trim().length > 0
			? stripControlChars(value.id).trim().slice(0, 128)
			: `${rawSender}:${fallbackTimestamp ?? ""}`;
	const senderName =
		typeof value.senderName === "string"
			? sanitizeDisplayName(value.senderName)
			: "";
	const timestamp =
		typeof value.timestamp === "string" && value.timestamp.length <= 64
			? stripControlChars(value.timestamp)
			: fallbackTimestamp ?? "";

	return {
		id,
		senderId: rawSender,
		...(senderName ? { senderName } : {}),
		text,
		timestamp,
	};
}

function sanitizeIdentifier(
	value: unknown,
	maxLen: number,
): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const clean = value
		.trim()
		.replace(/[^a-zA-Z0-9_-]/g, "")
		.slice(0, maxLen);
	return clean.length > 0 ? clean : undefined;
}

function stripControlChars(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code >= 0x20 && code !== 0x7f) {
			out += value[i];
		}
	}
	return out;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
