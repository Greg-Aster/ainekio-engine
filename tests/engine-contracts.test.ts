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
import { createMultiplayerSession } from "../dist/multiplayer/index.js";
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

console.log("@ainekio/engine contract tests passed.");
