import type { NetworkPeerId } from "../modules/networking/index.js";
import {
	type MultiplayerChatMessage,
	type MultiplayerConnectionStatus,
	type MultiplayerHostConfigInput,
	type MultiplayerLogEntry,
	type MultiplayerMode,
	type MultiplayerPlayerPose,
	type MultiplayerRemotePlayer,
	type MultiplayerRoomSettings,
	type MultiplayerSnapshot,
	type MultiplayerWireMessage,
	isMultiplayerWireMessage,
	normalizeRoomName,
	normalizeRoomSettings,
	sanitizeChatMessage,
	sanitizeDisplayName,
	sanitizePlayerPose,
	sanitizeRoomKey,
} from "./messages.js";

export type MultiplayerTransportPort = {
	readonly peerId: NetworkPeerId;
	readonly role: Exclude<MultiplayerMode, "idle">;
	send(message: MultiplayerWireMessage): void | Promise<void>;
	sendTo?(
		peerId: NetworkPeerId,
		message: MultiplayerWireMessage,
	): void | Promise<void>;
	broadcast(message: MultiplayerWireMessage): void | Promise<void>;
	disconnectPeer?(peerId: NetworkPeerId): void;
	onMessage(
		handler: (message: unknown, peerId?: NetworkPeerId) => void,
	): () => void;
	onPeerListChanged(
		handler: (peerIds: readonly NetworkPeerId[]) => void,
	): () => void;
	connectedPeers(): readonly NetworkPeerId[];
	dispose(): void;
};

export type RoomDirectoryPort = {
	register(roomName: string, hostId: NetworkPeerId): Promise<void>;
	lookup(roomName: string): Promise<NetworkPeerId>;
};

export type AttachMultiplayerTransportOptions = {
	readonly transport: MultiplayerTransportPort;
	readonly roomName?: string;
	readonly hostConfig?: MultiplayerHostConfigInput;
	readonly joinRoomKey?: string;
};

export type MultiplayerSession = {
	snapshot(): MultiplayerSnapshot;
	subscribe(listener: (snapshot: MultiplayerSnapshot) => void): () => void;
	setDisplayName(name: string): void;
	attachTransport(options: AttachMultiplayerTransportOptions): void;
	markConnecting(
		mode: Exclude<MultiplayerMode, "idle">,
		roomName?: string,
	): void;
	setError(message: string): void;
	disconnect(message?: string): void;
	publishLocalPose(pose: MultiplayerPlayerPose): void;
	sendChat(text: string): void;
	kickPeer(peerId: NetworkPeerId, reason?: string): void;
	banPeer(peerId: NetworkPeerId, reason?: string): void;
	unbanPeer(peerId: NetworkPeerId): void;
	updateHostConfig(patch: MultiplayerHostConfigInput): void;
};

const DEFAULT_AUTH_TIMEOUT_MS = 4500;
const POSE_WINDOW_MS = 1000;
const MAX_POSES_PER_WINDOW = 35;
const FLOOD_KICK_POSES_PER_WINDOW = 120;
const CHAT_WINDOW_MS = 5000;
const MAX_CHATS_PER_WINDOW = 5;

type PeerRateBucket = {
	poseWindowStart: number;
	poseCount: number;
	chatWindowStart: number;
	chatCount: number;
};

export function createMultiplayerSession(
	options: {
		readonly enabled?: boolean;
		readonly displayName?: string;
		readonly authTimeoutMs?: number;
		readonly now?: () => number;
		readonly timestamp?: () => string;
	} = {},
): MultiplayerSession {
	const enabled = options.enabled ?? true;
	const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
	const now = options.now ?? (() => Date.now());
	const timestamp = options.timestamp ?? (() => new Date().toISOString());
	const listeners = new Set<(snapshot: MultiplayerSnapshot) => void>();
	let transport: MultiplayerTransportPort | undefined;
	let removeMessageListener: (() => void) | undefined;
	let removePeerListListener: (() => void) | undefined;
	let hostLocalPlayer: MultiplayerRemotePlayer | undefined;

	const admittedPeers = new Set<NetworkPeerId>();
	const bannedPeers = new Set<NetworkPeerId>();
	const kickedActivePeers = new Set<NetworkPeerId>();
	const pendingAuthTimers = new Map<
		NetworkPeerId,
		ReturnType<typeof globalThis.setTimeout>
	>();
	const peerRateBuckets = new Map<NetworkPeerId, PeerRateBucket>();

	let state: MutableMultiplayerState = {
		enabled,
		mode: "idle",
		status: enabled ? "idle" : "disabled",
		localPeerId: undefined,
		displayName: sanitizeDisplayName(options.displayName ?? ""),
		roomName: undefined,
		roomSettings: undefined,
		connectedPeers: [],
		remotePlayers: new Map(),
		chatMessages: [],
		logs: [],
		error: undefined,
	};

	const session: MultiplayerSession = {
		snapshot,
		subscribe(listener) {
			listeners.add(listener);
			listener(snapshot());

			return () => {
				listeners.delete(listener);
			};
		},
		setDisplayName(name) {
			const next = sanitizeDisplayName(name);
			if (next === state.displayName) {
				return;
			}
			state = {
				...state,
				displayName: next,
			};
			notify();
		},
		attachTransport(attachOptions) {
			if (!state.enabled) {
				attachOptions.transport.dispose();
				return;
			}

			cleanupTransport();
			transport = attachOptions.transport;
			hostLocalPlayer = undefined;
			const roomSettings =
				transport.role === "host"
					? normalizeRoomSettings(attachOptions.hostConfig)
					: undefined;

			state = {
				...state,
				mode: transport.role,
				status: "connected",
				localPeerId: transport.peerId,
				roomName: attachOptions.roomName
					? normalizeRoomName(attachOptions.roomName)
					: state.roomName,
				roomSettings,
				connectedPeers: [],
				remotePlayers: new Map(),
				error: undefined,
			};
			addLog(
				transport.role === "host"
					? `Room "${state.roomName ?? ""}" live (${roomSettings?.accessMode ?? "open"}, max ${roomSettings?.maxPeers ?? 8})`
					: `Joined room "${state.roomName ?? ""}"`,
				"success",
			);

			removeMessageListener = transport.onMessage(handleTransportMessage);
			removePeerListListener = transport.onPeerListChanged((peerIds) => {
				const activeTransport = transport;
				if (!activeTransport) {
					return;
				}
				if (activeTransport.role === "client") {
					if (peerIds.length === 0 && state.status === "connected") {
						cleanupTransport();
						state = {
							...state,
							mode: "idle",
							status: "disconnected",
							localPeerId: undefined,
							connectedPeers: [],
							remotePlayers: new Map(),
							error: "Host closed the room or connection was lost.",
						};
						addLog("Connection to room host closed.", "warn");
						notify();
						return;
					}
					state = {
						...state,
						connectedPeers: [...peerIds],
					};
					notify();
					return;
				}

				reconcileHostPeers(peerIds);
			});

			if (
				transport?.role === "client" &&
				attachOptions.joinRoomKey !== undefined
			) {
				const cleanKey = sanitizeRoomKey(attachOptions.joinRoomKey);
				if (cleanKey.length > 0) {
					void transport.send({
						type: "multiplayer:auth",
						roomKey: cleanKey,
						...(state.displayName ? { displayName: state.displayName } : {}),
					});
				}
			}

			notify();
		},
		markConnecting(mode, roomName) {
			if (!state.enabled) {
				return;
			}
			state = {
				...state,
				mode,
				status: "connecting",
				roomName: roomName ? normalizeRoomName(roomName) : state.roomName,
				error: undefined,
			};
			addLog(
				mode === "host"
					? `Creating room "${state.roomName ?? ""}"...`
					: `Joining room "${state.roomName ?? ""}"...`,
			);
			notify();
		},
		setError(message) {
			cleanupTransport();
			state = {
				...state,
				mode: "idle",
				status: "error",
				localPeerId: undefined,
				roomSettings: undefined,
				connectedPeers: [],
				remotePlayers: new Map(),
				error: message,
			};
			addLog(message, "error");
			notify();
		},
		disconnect(message = "Left multiplayer room.") {
			cleanupTransport();
			hostLocalPlayer = undefined;
			bannedPeers.clear();
			state = {
				...state,
				mode: "idle",
				status: state.enabled ? "disconnected" : "disabled",
				localPeerId: undefined,
				roomSettings: undefined,
				connectedPeers: [],
				remotePlayers: new Map(),
				error: undefined,
			};
			addLog(message, "warn");
			notify();
		},
		publishLocalPose(pose) {
			if (!transport || state.status !== "connected" || !state.localPeerId) {
				return;
			}
			const cleanPose = sanitizePlayerPose(pose);
			if (!cleanPose) {
				return;
			}

			const enrichedPose: MultiplayerPlayerPose = state.displayName
				? {
						...cleanPose,
						displayName: cleanPose.displayName ?? state.displayName,
					}
				: cleanPose;

			if (transport.role === "host") {
				hostLocalPlayer = {
					peerId: state.localPeerId,
					pose: enrichedPose,
					updatedAt: now(),
				};
				if (admittedPeers.size > 0) {
					broadcastFullStateFromHost();
				}
				return;
			}

			void transport.send({
				type: "multiplayer:player-pose",
				peerId: state.localPeerId,
				pose: enrichedPose,
			});
		},
		sendChat(text) {
			const trimmedText = text.trim();

			if (
				!transport ||
				state.status !== "connected" ||
				!state.localPeerId ||
				trimmedText.length === 0
			) {
				return;
			}

			const message = sanitizeChatMessage(
				{
					id: `${state.localPeerId}:${timestamp()}:${state.chatMessages.length}`,
					senderId: state.localPeerId,
					...(state.displayName ? { senderName: state.displayName } : {}),
					text: trimmedText,
					timestamp: timestamp(),
				},
				state.localPeerId,
				timestamp(),
			);
			if (!message) {
				return;
			}

			state = {
				...state,
				chatMessages: [...state.chatMessages, message].slice(-100),
			};

			const wireMessage = {
				type: "multiplayer:chat",
				message,
			} satisfies MultiplayerWireMessage;

			if (transport.role === "host") {
				void transport.broadcast(wireMessage);
			} else {
				void transport.send(wireMessage);
			}

			notify();
		},
		kickPeer(peerId, reason = "Kicked by room host.") {
			if (!transport || transport.role !== "host" || !peerId) {
				return;
			}
			const display =
				state.remotePlayers.get(peerId)?.pose.displayName || shortPeer(peerId);
			rejectPeerFromHost(peerId, reason);
			addLog(`Kicked ${display} from room.`, "warn");
			broadcastFullStateFromHost();
			notify();
		},
		banPeer(peerId, reason = "Banned by room host.") {
			if (!transport || transport.role !== "host" || !peerId) {
				return;
			}
			bannedPeers.add(peerId);
			const display =
				state.remotePlayers.get(peerId)?.pose.displayName || shortPeer(peerId);
			rejectPeerFromHost(peerId, reason);
			addLog(`Banned ${display} from room.`, "warn");
			broadcastFullStateFromHost();
			notify();
		},
		unbanPeer(peerId) {
			if (!bannedPeers.delete(peerId)) {
				return;
			}
			addLog(`Unbanned ${shortPeer(peerId)}.`, "info");
			notify();
		},
		updateHostConfig(patch) {
			if (!transport || transport.role !== "host" || !state.roomSettings) {
				return;
			}
			const current = state.roomSettings;
			const nextMode = patch.accessMode ?? current.accessMode;
			const nextKey =
				patch.roomKey !== undefined
					? patch.roomKey
					: nextMode === current.accessMode
						? current.roomKey
						: undefined;
			const nextSettings = normalizeRoomSettings({
				accessMode: nextMode,
				...(nextKey !== undefined ? { roomKey: nextKey } : {}),
				maxPeers: patch.maxPeers ?? current.maxPeers,
				allowChat: patch.allowChat ?? current.allowChat,
				locked: patch.locked ?? current.locked,
			});
			state = {
				...state,
				roomSettings: nextSettings,
			};
			addLog(
				`Updated room settings (${nextSettings.locked ? "locked" : nextSettings.accessMode}, max ${nextSettings.maxPeers}, chat ${nextSettings.allowChat ? "on" : "muted"}).`,
				"info",
			);
			notify();
		},
	};

	function clearPendingAuthTimer(peerId: NetworkPeerId): void {
		const timer = pendingAuthTimers.get(peerId);
		if (timer !== undefined) {
			globalThis.clearTimeout(timer);
			pendingAuthTimers.delete(peerId);
		}
	}

	function rejectPeerFromHost(peerId: NetworkPeerId, reason: string): void {
		clearPendingAuthTimer(peerId);
		admittedPeers.delete(peerId);
		peerRateBuckets.delete(peerId);
		if (
			transport &&
			!transport.disconnectPeer &&
			transport.connectedPeers().includes(peerId)
		) {
			kickedActivePeers.add(peerId);
		}

		const nextRemote = new Map(state.remotePlayers);
		nextRemote.delete(peerId);
		state = {
			...state,
			connectedPeers: [...admittedPeers].sort(),
			remotePlayers: nextRemote,
		};

		if (transport) {
			try {
				void transport.sendTo?.(peerId, {
					type: "multiplayer:kick",
					reason,
				});
			} catch {
				// Ignore closed socket errors
			}
			transport.disconnectPeer?.(peerId);
		}
	}

	function reconcileHostPeers(rawPeerIds: readonly NetworkPeerId[]): void {
		const activeTransport = transport;
		if (!activeTransport || activeTransport.role !== "host") {
			return;
		}
		const liveSet = new Set(rawPeerIds);

		for (const kickedId of [...kickedActivePeers]) {
			if (!liveSet.has(kickedId)) {
				kickedActivePeers.delete(kickedId);
			}
		}

		for (const admittedId of [...admittedPeers]) {
			if (!liveSet.has(admittedId)) {
				admittedPeers.delete(admittedId);
				peerRateBuckets.delete(admittedId);
			}
		}

		for (const pendingId of [...pendingAuthTimers.keys()]) {
			if (!liveSet.has(pendingId)) {
				clearPendingAuthTimer(pendingId);
				peerRateBuckets.delete(pendingId);
			}
		}

		const settings = state.roomSettings ?? normalizeRoomSettings();

		for (const peerId of rawPeerIds) {
			if (
				admittedPeers.has(peerId) ||
				pendingAuthTimers.has(peerId) ||
				kickedActivePeers.has(peerId)
			) {
				continue;
			}

			if (bannedPeers.has(peerId)) {
				rejectPeerFromHost(peerId, "You were banned from this room.");
				continue;
			}
			if (settings.locked) {
				addLog(
					`Blocked connection from ${shortPeer(peerId)} (room locked).`,
					"warn",
				);
				rejectPeerFromHost(peerId, "Room is locked by the host.");
				continue;
			}
			if (admittedPeers.size >= settings.maxPeers) {
				addLog(
					`Blocked connection from ${shortPeer(peerId)} (room full).`,
					"warn",
				);
				rejectPeerFromHost(peerId, "Room is full.");
				continue;
			}

			if (settings.accessMode === "open") {
				admittedPeers.add(peerId);
			} else {
				const timer = globalThis.setTimeout(() => {
					pendingAuthTimers.delete(peerId);
					if (!admittedPeers.has(peerId)) {
						addLog(
							`Rejected ${shortPeer(peerId)} (missing room invite key or passcode).`,
							"warn",
						);
						rejectPeerFromHost(
							peerId,
							"Room requires a valid invite link or passcode.",
						);
						notify();
					}
				}, authTimeoutMs);
				pendingAuthTimers.set(peerId, timer);
			}
		}

		const pruned = pruneRemotePlayers(state.remotePlayers, [...admittedPeers]);
		state = {
			...state,
			connectedPeers: [...admittedPeers].sort(),
			remotePlayers: pruned,
		};
		if (admittedPeers.size > 0) {
			broadcastFullStateFromHost();
		}
		notify();
	}

	function broadcastFullStateFromHost(): void {
		if (!transport || transport.role !== "host") {
			return;
		}
		const players: MultiplayerRemotePlayer[] = [
			...(hostLocalPlayer ? [hostLocalPlayer] : []),
			...state.remotePlayers.values(),
		];
		const wire: MultiplayerWireMessage = {
			type: "multiplayer:full-state",
			players,
		};
		if (transport.sendTo && pendingAuthTimers.size > 0) {
			for (const peerId of admittedPeers) {
				void transport.sendTo(peerId, wire);
			}
		} else {
			void transport.broadcast(wire);
		}
	}

	function checkPeerRate(
		peerId: NetworkPeerId,
		kind: "pose" | "chat",
	): "allow" | "drop" | "kick" {
		const ts = now();
		let bucket = peerRateBuckets.get(peerId);
		if (!bucket) {
			bucket = {
				poseWindowStart: ts,
				poseCount: 0,
				chatWindowStart: ts,
				chatCount: 0,
			};
			peerRateBuckets.set(peerId, bucket);
		}
		if (kind === "pose") {
			if (ts - bucket.poseWindowStart >= POSE_WINDOW_MS) {
				bucket.poseWindowStart = ts;
				bucket.poseCount = 0;
			}
			bucket.poseCount += 1;
			if (bucket.poseCount > FLOOD_KICK_POSES_PER_WINDOW) {
				return "kick";
			}
			return bucket.poseCount <= MAX_POSES_PER_WINDOW ? "allow" : "drop";
		}

		if (ts - bucket.chatWindowStart >= CHAT_WINDOW_MS) {
			bucket.chatWindowStart = ts;
			bucket.chatCount = 0;
		}
		bucket.chatCount += 1;
		return bucket.chatCount <= MAX_CHATS_PER_WINDOW ? "allow" : "drop";
	}

	function handleTransportMessage(
		message: unknown,
		sourcePeerId?: NetworkPeerId,
	): void {
		if (!isMultiplayerWireMessage(message)) {
			return;
		}

		if (transport?.role === "host") {
			handleHostMessage(message, sourcePeerId);
		} else {
			handleClientMessage(message);
		}
	}

	function handleHostMessage(
		message: MultiplayerWireMessage,
		sourcePeerId?: NetworkPeerId,
	): void {
		if (!transport) {
			return;
		}
		const peerId =
			sourcePeerId ??
			(message.type === "multiplayer:player-pose" ? message.peerId : undefined);
		if (!peerId || bannedPeers.has(peerId) || kickedActivePeers.has(peerId)) {
			return;
		}

		const settings = state.roomSettings ?? normalizeRoomSettings();

		if (message.type === "multiplayer:auth") {
			if (admittedPeers.has(peerId)) {
				return;
			}
			if (settings.locked) {
				rejectPeerFromHost(peerId, "Room is locked by the host.");
				notify();
				return;
			}
			if (admittedPeers.size >= settings.maxPeers) {
				rejectPeerFromHost(peerId, "Room is full.");
				notify();
				return;
			}
			if (
				settings.accessMode !== "open" &&
				!constantTimeEqual(
					sanitizeRoomKey(message.roomKey),
					settings.roomKey ?? "",
				)
			) {
				addLog(
					`Rejected ${shortPeer(peerId)} (invalid passcode or invite key).`,
					"warn",
				);
				rejectPeerFromHost(peerId, "Invalid room passcode or invite key.");
				notify();
				return;
			}
			clearPendingAuthTimer(peerId);
			admittedPeers.add(peerId);
			state = {
				...state,
				connectedPeers: [...admittedPeers].sort(),
			};
			addLog(
				`Admitted ${message.displayName ? sanitizeDisplayName(message.displayName) : shortPeer(peerId)} to room.`,
				"success",
			);
			broadcastFullStateFromHost();
			notify();
			return;
		}

		if (!admittedPeers.has(peerId)) {
			// In open mode, admit known transport peers seamlessly if onPeerListChanged hasn't fired yet
			if (
				settings.accessMode === "open" &&
				!settings.locked &&
				admittedPeers.size < settings.maxPeers &&
				transport.connectedPeers().includes(peerId)
			) {
				admittedPeers.add(peerId);
				state = {
					...state,
					connectedPeers: [...admittedPeers].sort(),
				};
			} else {
				return;
			}
		}

		if (message.type === "multiplayer:player-pose") {
			const rate = checkPeerRate(peerId, "pose");
			if (rate === "kick") {
				session.kickPeer(peerId, "Disconnected for pose packet flooding.");
				return;
			}
			if (rate === "drop") {
				return;
			}
			const cleanPose = sanitizePlayerPose(message.pose);
			if (!cleanPose) {
				return;
			}
			state.remotePlayers.set(peerId, {
				peerId,
				pose: cleanPose,
				updatedAt: now(),
			});
			broadcastFullStateFromHost();
			notify();
			return;
		}

		if (message.type === "multiplayer:chat") {
			if (!settings.allowChat) {
				return;
			}
			if (checkPeerRate(peerId, "chat") !== "allow") {
				return;
			}
			const cleanChat = sanitizeChatMessage(
				message.message,
				peerId,
				timestamp(),
			);
			if (!cleanChat) {
				return;
			}
			if (
				!state.chatMessages.some((existing) => existing.id === cleanChat.id)
			) {
				state = {
					...state,
					chatMessages: [...state.chatMessages, cleanChat].slice(-100),
				};
				const wireChat: MultiplayerWireMessage = {
					type: "multiplayer:chat",
					message: cleanChat,
				};
				if (transport.sendTo && pendingAuthTimers.size > 0) {
					for (const admittedId of admittedPeers) {
						void transport.sendTo(admittedId, wireChat);
					}
				} else {
					void transport.broadcast(wireChat);
				}
				notify();
			}
		}
	}

	function handleClientMessage(message: MultiplayerWireMessage): void {
		if (message.type === "multiplayer:kick") {
			const reason = message.reason || "Removed from room by host.";
			cleanupTransport();
			state = {
				...state,
				mode: "idle",
				status: "error",
				localPeerId: undefined,
				roomSettings: undefined,
				connectedPeers: [],
				remotePlayers: new Map(),
				error: reason,
			};
			addLog(reason, "error");
			notify();
			return;
		}

		if (message.type === "multiplayer:full-state") {
			const localPeerId = state.localPeerId;
			const remotePlayers = new Map<NetworkPeerId, MultiplayerRemotePlayer>();

			for (const player of message.players) {
				if (
					player &&
					typeof player.peerId === "string" &&
					player.peerId !== localPeerId
				) {
					const cleanPose = sanitizePlayerPose(player.pose);
					if (cleanPose) {
						remotePlayers.set(player.peerId, {
							peerId: player.peerId,
							pose: cleanPose,
							updatedAt:
								typeof player.updatedAt === "number" &&
								Number.isFinite(player.updatedAt)
									? player.updatedAt
									: now(),
						});
					}
				}
			}

			state = {
				...state,
				remotePlayers,
			};
			notify();
			return;
		}

		if (message.type === "multiplayer:chat") {
			const cleanChat = sanitizeChatMessage(
				message.message,
				undefined,
				timestamp(),
			);
			if (!cleanChat) {
				return;
			}
			if (
				!state.chatMessages.some(
					(chatMessage) => chatMessage.id === cleanChat.id,
				)
			) {
				state = {
					...state,
					chatMessages: [...state.chatMessages, cleanChat].slice(-100),
				};
				notify();
			}
		}
	}

	function snapshot(): MultiplayerSnapshot {
		const base = {
			enabled: state.enabled,
			mode: state.mode,
			status: state.status,
			displayName: state.displayName,
			connectedPeers: [...state.connectedPeers],
			bannedPeers: [...bannedPeers].sort(),
			remotePlayers: [...state.remotePlayers.values()],
			chatMessages: [...state.chatMessages],
			logs: [...state.logs],
		};

		return {
			...base,
			...(state.localPeerId ? { localPeerId: state.localPeerId } : {}),
			...(state.roomName ? { roomName: state.roomName } : {}),
			...(state.roomSettings ? { roomSettings: state.roomSettings } : {}),
			...(state.error ? { error: state.error } : {}),
		};
	}

	function addLog(
		message: string,
		type: MultiplayerLogEntry["type"] = "info",
	): void {
		state = {
			...state,
			logs: [
				...state.logs,
				{
					message,
					type,
					timestamp: timestamp(),
				},
			].slice(-100),
		};
	}

	function notify(): void {
		const nextSnapshot = snapshot();

		for (const listener of listeners) {
			listener(nextSnapshot);
		}
	}

	function cleanupTransport(): void {
		for (const timer of pendingAuthTimers.values()) {
			globalThis.clearTimeout(timer);
		}
		pendingAuthTimers.clear();
		admittedPeers.clear();
		kickedActivePeers.clear();
		peerRateBuckets.clear();
		removeMessageListener?.();
		removePeerListListener?.();
		removeMessageListener = undefined;
		removePeerListListener = undefined;
		transport?.dispose();
		transport = undefined;
	}

	return session;
}

type MutableMultiplayerState = {
	readonly enabled: boolean;
	readonly mode: MultiplayerMode;
	readonly status: MultiplayerConnectionStatus;
	readonly localPeerId: NetworkPeerId | undefined;
	readonly displayName: string;
	readonly roomName: string | undefined;
	readonly roomSettings: MultiplayerRoomSettings | undefined;
	readonly connectedPeers: readonly NetworkPeerId[];
	readonly remotePlayers: Map<NetworkPeerId, MultiplayerRemotePlayer>;
	readonly chatMessages: readonly MultiplayerChatMessage[];
	readonly logs: readonly MultiplayerLogEntry[];
	readonly error: string | undefined;
};

function pruneRemotePlayers(
	players: Map<NetworkPeerId, MultiplayerRemotePlayer>,
	connectedPeers: readonly NetworkPeerId[],
): Map<NetworkPeerId, MultiplayerRemotePlayer> {
	const connectedPeerSet = new Set(connectedPeers);
	const nextPlayers = new Map<NetworkPeerId, MultiplayerRemotePlayer>();

	for (const [peerId, player] of players) {
		if (connectedPeerSet.has(peerId)) {
			nextPlayers.set(peerId, player);
		}
	}

	return nextPlayers;
}

function shortPeer(peerId: string): string {
	return peerId.length > 10 ? `${peerId.slice(0, 6)}…` : peerId;
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length || a.length === 0) {
		return false;
	}
	let diff = 0;
	for (let i = 0; i < a.length; i += 1) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
}
