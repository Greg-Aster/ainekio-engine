import assert from "node:assert/strict";
import { World } from "../dist/core/index.js";
import {
	lengthSquaredVec3,
	quat,
	subtractVec3,
	vec3,
} from "../dist/math/index.js";
import {
	type RenderTransform,
	TRANSFORM_COMPONENT,
} from "../dist/modules/rendering/index.js";
import {
	type HudStoragePort,
	createHudWorkspace,
} from "../dist/modules/ui/index.js";
import {
	type MultiplayerTransportPort,
	type MultiplayerWireMessage,
	createMultiplayerSession,
	sanitizePlayerPose,
} from "../dist/multiplayer/index.js";
import { EngineRuntime } from "../dist/runtime/index.js";

// 1. ECS World, math, and EngineRuntime fixed-step tick
{
	const runtime = new EngineRuntime({ fixedDeltaSeconds: 1 / 60 });
	const entity = runtime.world.createEntity();
	const transform: RenderTransform = {
		position: vec3(1, 2, 3),
		rotation: quat(),
		scale: vec3(1, 1, 1),
	};
	runtime.world.addComponent(entity, TRANSFORM_COMPONENT, transform);

	const stored = runtime.world.getComponent<RenderTransform>(
		entity,
		TRANSFORM_COMPONENT,
	);
	assert.ok(stored, "Transform component should be stored on entity");
	assert.equal(
		lengthSquaredVec3(subtractVec3(stored.position, vec3(1, 2, 3))),
		0,
	);

	let ticks = 0;
	runtime.scheduler.registerSystem("gameplay", {
		id: "test-tick",
		update() {
			ticks += 1;
		},
	});
	runtime.start();
	const snap = runtime.update(1 / 60);
	assert.equal(ticks, 1, "EngineRuntime should execute registered systems");
	assert.equal(snap.tick, 1);
	runtime.stop();
}

// 2. Framework-neutral MultiplayerSession contract
{
	const session = createMultiplayerSession({ enabled: true });
	session.markConnecting("host", "sandbox-room");
	const snap = session.snapshot();
	assert.equal(snap.mode, "host");
	assert.equal(snap.roomName, "sandbox-room");
	assert.equal(snap.status, "connecting");
	session.disconnect("done");
	assert.equal(session.snapshot().status, "disconnected");
	assert.equal(session.snapshot().mode, "idle");
}

// 3. Standalone World sanity
{
	const world = new World();
	const e = world.createEntity();
	assert.equal(world.isAlive(e), true);
	assert.equal(world.destroyEntity(e), true);
	assert.equal(world.isAlive(e), false);
}

// 4. Framework-neutral HUD Workspace & Window Layout controller
{
	const memory = new Map<string, string>();
	const storage: HudStoragePort = {
		getItem: (key) => memory.get(key),
		setItem: (key, val) => {
			memory.set(key, val);
		},
		removeItem: (key) => {
			memory.delete(key);
		},
	};

	type PanelId = "drive" | "poses" | "vision" | "telemetry" | "comms";
	const panels = [
		{ id: "drive" as const, title: "Drive", defaultOpen: true },
		{ id: "poses" as const, title: "Poses", defaultOpen: true },
		{ id: "vision" as const, title: "Vision", defaultOpen: false },
		{ id: "telemetry" as const, title: "Telemetry", defaultOpen: false },
		{
			id: "comms" as const,
			title: "Comms",
			defaultOpen: false,
			autoOpenOnActivity: true,
		},
	];
	const presets = [
		{
			id: "default",
			label: "Focused Drive",
			openPanels: {
				drive: true,
				poses: true,
				vision: false,
				telemetry: false,
				comms: false,
			},
		},
		{
			id: "minimal",
			label: "Viewport Only",
			openPanels: {
				drive: false,
				poses: false,
				vision: false,
				telemetry: false,
				comms: false,
			},
		},
	];

	const hud = createHudWorkspace<PanelId>({
		panels,
		presets,
		storage,
		storageKey: "test.hud.v1",
	});

	// Icon-first default + active preset matching
	assert.equal(hud.snapshot().showLabels, false);
	assert.equal(hud.snapshot().labelMode, "icons");
	assert.equal(hud.snapshot().activePresetId, "default");
	assert.equal(hud.isPanelOpen("drive"), true);
	assert.equal(hud.isPanelOpen("poses"), true);
	assert.equal(hud.isPanelOpen("vision"), false);
	assert.equal(hud.isPanelOpen("comms"), false);

	// 0-item activity does not open comms; first incoming message auto-opens comms
	hud.notifyActivity("comms", 0);
	assert.equal(hud.isPanelOpen("comms"), false);
	hud.notifyActivity("comms", 1);
	assert.equal(hud.isPanelOpen("comms"), true);
	assert.equal(hud.snapshot().unreadCounts.comms, 0);

	// Closing comms keeps unread 0 until a new message arrives; while HUD hidden, tracks unread
	hud.setPanelOpen("comms", false);
	hud.setHudVisible(false);
	hud.notifyActivity("comms", 3);
	assert.equal(hud.snapshot().unreadCounts.comms, 2);
	hud.setPanelOpen("comms", true);
	assert.equal(hud.snapshot().hudVisible, true);
	assert.equal(hud.snapshot().unreadCounts.comms, 0);

	// Toggle labels & preset persistence across reload
	hud.toggleShowLabels();
	hud.applyPreset("minimal");
	assert.equal(hud.snapshot().showLabels, true);
	assert.equal(hud.snapshot().activePresetId, "minimal");

	const reloaded = createHudWorkspace<PanelId>({
		panels,
		presets,
		storage,
		storageKey: "test.hud.v1",
	});
	assert.equal(reloaded.snapshot().showLabels, true);
	assert.equal(reloaded.snapshot().activePresetId, "minimal");
	reloaded.resetLayout({ resetPreferences: true });
	assert.equal(reloaded.snapshot().showLabels, false);
	assert.equal(reloaded.snapshot().activePresetId, "default");
}

// 5. Multiplayer room security: invite-key/passcode auth, kick, ban, lock, maxPeers, sanitization & flood protection
{
	assert.equal(
		sanitizePlayerPose({ position: [Number.NaN, 0, 0], tick: 1 }),
		undefined,
	);
	const clamped = sanitizePlayerPose({
		position: [99999, 1, -99999],
		rotation: [0, 2, 0, 0],
		tick: 4,
		jointsDeg: new Array(40).fill(500),
		displayName: "  Bot\u0007Name   ExtraLong1234567890 ",
	});
	assert.ok(clamped);
	assert.deepEqual(clamped.position, [2000, 1, -2000]);
	assert.deepEqual(clamped.rotation, [0, 1, 0, 0]);
	assert.equal(clamped.jointsDeg?.length, 24);
	assert.equal(clamped.jointsDeg?.[0], 360);
	assert.equal(clamped.displayName, "BotName ExtraLong1234567");

	class MockHost implements MultiplayerTransportPort {
		readonly role = "host" as const;
		readonly clients = new Map<string, MockClient>();
		readonly msgListeners = new Set<(m: unknown, p?: string) => void>();
		readonly peerListeners = new Set<(ids: readonly string[]) => void>();
		constructor(readonly peerId: string) {}
		send(): void {}
		sendTo(peerId: string, msg: MultiplayerWireMessage): void {
			this.clients.get(peerId)?.deliver(msg);
		}
		broadcast(msg: MultiplayerWireMessage): void {
			for (const c of this.clients.values()) c.deliver(msg);
		}
		disconnectPeer(peerId: string): void {
			const c = this.clients.get(peerId);
			if (c) {
				this.clients.delete(peerId);
				c.markClosed();
				this.emitPeers();
			}
		}
		onMessage(fn: (m: unknown, p?: string) => void): () => void {
			this.msgListeners.add(fn);
			return () => this.msgListeners.delete(fn);
		}
		onPeerListChanged(fn: (ids: readonly string[]) => void): () => void {
			this.peerListeners.add(fn);
			fn(this.connectedPeers());
			return () => this.peerListeners.delete(fn);
		}
		connectedPeers(): readonly string[] {
			return [...this.clients.keys()].sort();
		}
		accept(c: MockClient): void {
			this.clients.set(c.peerId, c);
			this.emitPeers();
		}
		receiveFrom(peerId: string, msg: unknown): void {
			for (const fn of this.msgListeners) fn(msg, peerId);
		}
		emitPeers(): void {
			const ids = this.connectedPeers();
			for (const fn of this.peerListeners) fn(ids);
		}
		dispose(): void {
			for (const c of this.clients.values()) c.markClosed();
			this.clients.clear();
		}
	}

	class MockClient implements MultiplayerTransportPort {
		readonly role = "client" as const;
		readonly msgListeners = new Set<(m: unknown, p?: string) => void>();
		readonly peerListeners = new Set<(ids: readonly string[]) => void>();
		open = true;
		constructor(
			readonly peerId: string,
			readonly host: MockHost,
		) {}
		send(msg: MultiplayerWireMessage): void {
			if (this.open) this.host.receiveFrom(this.peerId, msg);
		}
		broadcast(msg: MultiplayerWireMessage): void {
			this.send(msg);
		}
		onMessage(fn: (m: unknown, p?: string) => void): () => void {
			this.msgListeners.add(fn);
			return () => this.msgListeners.delete(fn);
		}
		onPeerListChanged(fn: (ids: readonly string[]) => void): () => void {
			this.peerListeners.add(fn);
			fn(this.connectedPeers());
			return () => this.peerListeners.delete(fn);
		}
		connectedPeers(): readonly string[] {
			return this.open ? [this.host.peerId] : [];
		}
		deliver(msg: MultiplayerWireMessage): void {
			for (const fn of this.msgListeners) fn(msg, this.host.peerId);
		}
		markClosed(): void {
			if (!this.open) return;
			this.open = false;
			for (const fn of this.peerListeners) fn([]);
		}
		dispose(): void {
			this.open = false;
		}
	}

	const fakeNow = 1000;
	const host = createMultiplayerSession({
		displayName: "Host",
		now: () => fakeNow,
	});
	const hostTp = new MockHost("host-1");
	host.attachTransport({
		transport: hostTp,
		roomName: "Protected Lab",
		hostConfig: {
			accessMode: "passcode",
			roomKey: "4829",
			maxPeers: 2,
			allowChat: false,
		},
	});
	assert.equal(host.snapshot().roomSettings?.accessMode, "passcode");
	assert.equal(host.snapshot().roomSettings?.roomKey, "4829");
	assert.equal(host.snapshot().roomSettings?.maxPeers, 2);

	// Unauthenticated intruder cannot inject poses & gets rejected on wrong passcode
	const badSession = createMultiplayerSession({ displayName: "Bot" });
	const badTp = new MockClient("bot-1", hostTp);
	hostTp.accept(badTp);
	badSession.attachTransport({
		transport: badTp,
		roomName: "Protected Lab",
	});
	badSession.publishLocalPose({ position: [5, 0, 5], tick: 1 });
	assert.equal(host.snapshot().remotePlayers.length, 0);
	hostTp.receiveFrom("bot-1", { type: "multiplayer:auth", roomKey: "0000" });
	assert.equal(badSession.snapshot().status, "error");
	assert.ok(badSession.snapshot().error?.includes("Invalid"));

	// Valid passcode peer joins cleanly
	const guest1 = createMultiplayerSession({ displayName: "Friend" });
	const guest1Tp = new MockClient("guest-1", hostTp);
	hostTp.accept(guest1Tp);
	guest1.attachTransport({
		transport: guest1Tp,
		roomName: "Protected Lab",
		joinRoomKey: "4829",
	});
	guest1.publishLocalPose({ position: [1, 0, 2], tick: 1 });
	assert.equal(host.snapshot().remotePlayers.length, 1);
	assert.equal(host.snapshot().remotePlayers[0]?.peerId, "guest-1");

	// Guest chat muted when allowChat=false; works + enforces senderId when enabled
	guest1.sendChat("should be muted");
	assert.equal(host.snapshot().chatMessages.length, 0);
	host.updateHostConfig({ allowChat: true });
	hostTp.receiveFrom("guest-1", {
		type: "multiplayer:chat",
		message: {
			id: "spoof-1",
			senderId: "host-1",
			text: "hello",
			timestamp: "now",
		},
	});
	assert.equal(host.snapshot().chatMessages.length, 1);
	assert.equal(host.snapshot().chatMessages[0]?.senderId, "guest-1");

	// Room lock rejects new connections even with right key
	host.updateHostConfig({ locked: true });
	const late = createMultiplayerSession({ displayName: "Late" });
	const lateTp = new MockClient("late-1", hostTp);
	late.attachTransport({
		transport: lateTp,
		roomName: "Protected Lab",
		joinRoomKey: "4829",
	});
	hostTp.accept(lateTp);
	assert.equal(late.snapshot().status, "error");
	assert.ok(late.snapshot().error?.includes("locked"));
	host.updateHostConfig({ locked: false });

	// Host kick & ban immediately boots guest and blocks reconnect
	host.banPeer("guest-1", "Booted circle bot.");
	assert.equal(host.snapshot().remotePlayers.length, 0);
	assert.deepEqual(host.snapshot().bannedPeers, ["guest-1"]);
	assert.equal(guest1.snapshot().status, "error");
	assert.equal(guest1.snapshot().error, "Booted circle bot.");

	const retryTp = new MockClient("guest-1", hostTp);
	hostTp.accept(retryTp);
	assert.equal(retryTp.open, false);

	// Pose flood > 120 poses/sec auto-kicks flooding peer
	const flooder = createMultiplayerSession({ displayName: "Flooder" });
	const floodTp = new MockClient("flood-1", hostTp);
	hostTp.accept(floodTp);
	flooder.attachTransport({
		transport: floodTp,
		roomName: "Protected Lab",
		joinRoomKey: "4829",
	});
	for (let i = 0; i < 125; i += 1) {
		flooder.publishLocalPose({ position: [i, 0, 0], tick: i });
	}
	assert.equal(flooder.snapshot().status, "error");
	assert.ok(flooder.snapshot().error?.includes("flooding"));
	host.disconnect();
}

console.log("@ainekio/engine contract tests passed.");
