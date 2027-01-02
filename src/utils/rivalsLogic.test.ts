import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeSkyMovementClock,
  computeCustomFrameIndex,
  shaderIdToUniformMode,
  SKY_DOME_FRAGMENT_SHADER,
  CUSTOM_SKY_FRAGMENT_SHADER,
  ANIMATED_SKY_PRESETS,
} from './skyShaders.ts';
import {
  RIVALS_PLACE_ID,
  haversineKm,
  estimatePingMs,
  normalizeAndRankDatacenters,
  mergeServersWithDatacentersAndPublic,
  buildRobloxJoinUri,
  parseReservedServerFromLogText,
} from './serverTools.ts';
import {
  ARENA_BASE_YAW_RAD,
  ARENA_GLTF_SCENE_OFFSET,
  ARENA_GLTF_URL,
  ARENA_MAX_YAW_OFFSET_RAD,
  ARENA_PITCH_LIMITS,
  ARENA_STUDS_PER_TILE,
  clampArenaCameraAngles,
  computeArenaPartUvOffset,
  computeStudPlanarUV,
  generateVanillaRivalsArenaTile,
  getDefaultArenaCameraAngles,
} from './arenaModel.ts';
import {
  BOUNTY_CHARM_CREATORS,
  RIVALS_PLACE_ID_NUM,
  classifyRobloxPresence,
  detectNewBcsAlerts,
  isValidRobloxUsername,
  normalizeRobloxHandle,
  sortBcsCreators,
  type BcsCreatorState,
} from './bountyCharms.ts';
import { INITIAL_ARENA_TEXTURES, normalizeToRivalsRaw } from './rivalsColorShift.ts';
import { INITIAL_SOUND_SLOTS } from './wavEncoder.ts';
import {
  DEFAULT_BACKGROUND_SERVICE,
  DEFAULT_CUSTOM_FFLAGS_CONFIG,
  DEFAULT_ROBLOX_FFLAGS,
  REMOVE_ARMS_ASSET_IDS,
} from './clientProfile.ts';
import { buildDeployPayload } from './deployPayload.ts';
import {
  addProfileToStore,
  captureProfileData,
  createInitialProfilesStore,
  deleteProfileFromStore,
  hydrateProfileData,
  importProfileIntoStore,
  parseImportedProfileJson,
  readProfilesStoreFromStorage,
  renameProfileInStore,
  sanitizeProfileFilename,
  serializeProfileForExport,
  switchActiveProfileInStore,
  writeProfilesStoreToStorage,
  type StorageLike,
} from './profiles.ts';
import {
  isBlockedHostname,
  isPrivateOrReservedIp,
  normalizeExternalFetchUrl,
  parseAssetSourceInput,
  sanitizeImportedName,
} from './externalAsset.ts';

test('computeSkyMovementClock runs strictly forward and scales by animationSpeed', () => {
  assert.equal(computeSkyMovementClock(1.2, false, 1.45, 2.0), 0);
  const t1 = computeSkyMovementClock(0.3625, true, 1.45, 1.0);
  assert.ok(Math.abs(t1 - 0.25) < 1e-6);

  // Double speed reaches 0.50 in the exact same elapsed time
  const t2 = computeSkyMovementClock(0.3625, true, 1.45, 2.0);
  assert.ok(Math.abs(t2 - 0.5) < 1e-6);

  // Monotonically wraps forward (no reverse / sawtooth triangle)
  const a = computeSkyMovementClock(0.8, true, 1.45, 1.0);
  const b = computeSkyMovementClock(1.1, true, 1.45, 1.0);
  assert.ok(b > a, 'forward clock should increase within period');
});

test('computeCustomFrameIndex maps animation loop smoothly without reversing', () => {
  assert.equal(computeCustomFrameIndex(1.0, 24, 1, true, 1.0), 0);
  assert.equal(computeCustomFrameIndex(1.0, 24, 10, false, 1.0), 0);

  const seen: number[] = [];
  for (let i = 0; i < 8; i++) {
    seen.push(computeCustomFrameIndex(i * 0.15, 8, 10, true, 1.0));
  }
  assert.ok(seen[seen.length - 1] > seen[0]);
});

test('Sky shader GLSL matches HLSL horizon tint and brightness pipeline', () => {
  assert.equal(shaderIdToUniformMode('aurora'), 1);
  assert.equal(shaderIdToUniformMode('crimson'), 5);
  assert.equal(shaderIdToUniformMode('daylight'), 6);
  assert.equal(shaderIdToUniformMode('none'), 0);
  assert.ok(SKY_DOME_FRAGMENT_SHADER.includes('renderDaylight'));
  assert.ok(SKY_DOME_FRAGMENT_SHADER.includes('uHorizonTint'));
  assert.ok(SKY_DOME_FRAGMENT_SHADER.includes('uBrightness'));
  assert.ok(CUSTOM_SKY_FRAGMENT_SHADER.includes('uHorizonTint'));
  assert.ok(CUSTOM_SKY_FRAGMENT_SHADER.includes('uBrightness'));
});

test('haversineKm and estimatePingMs rank Poland -> Warsaw below Poland -> US', () => {
  const warsawDist = haversineKm(52.23, 21.01, 52.2297, 21.0122);
  const frankfurtDist = haversineKm(52.23, 21.01, 50.1109, 8.6821);
  const ashburnDist = haversineKm(52.23, 21.01, 39.0438, -77.4874);

  assert.ok(warsawDist < 5);
  assert.ok(frankfurtDist > 800 && frankfurtDist < 1000);
  assert.ok(ashburnDist > 6000);

  assert.ok(estimatePingMs(warsawDist) < estimatePingMs(frankfurtDist));
  assert.ok(estimatePingMs(frankfurtDist) < estimatePingMs(ashburnDist));
});

test('normalizeAndRankDatacenters deduplicates city IDs and ranks closest first', () => {
  const userGeo = { city: 'Warsaw', country: 'PL', lat: 52.2297, lon: 21.0122 };
  const ranked = normalizeAndRankDatacenters(
    [
      {
        dataCenterIds: [401],
        location: { city: 'Ashburn', country: 'US', latLong: ['39.0438', '-77.4874'] },
      },
      {
        dataCenterIds: [501],
        location: { city: 'Warsaw', country: 'PL', latLong: ['52.2300', '21.0120'] },
      },
      {
        dataCenterIds: [502],
        location: { city: 'Warsaw', country: 'PL', latLong: ['52.2300', '21.0120'] },
      },
      {
        dataCenterIds: [301],
        location: { city: 'Frankfurt', country: 'DE', latLong: ['50.1109', '8.6821'] },
      },
    ],
    userGeo,
  );

  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].city, 'Warsaw');
  assert.deepEqual(ranked[0].dataCenterIds, [501, 502]);
  assert.equal(ranked[1].city, 'Frankfurt');
  assert.equal(ranked[2].city, 'Ashburn');
});

test('mergeServersWithDatacentersAndPublic attaches player count and sorts best ping', () => {
  const userGeo = { city: 'Warsaw', country: 'PL', lat: 52.2297, lon: 21.0122 };
  const dcs = normalizeAndRankDatacenters(
    [
      {
        dataCenterIds: [501],
        location: { city: 'Warsaw', country: 'PL', latLong: ['52.23', '21.01'] },
      },
      {
        dataCenterIds: [301],
        location: { city: 'Frankfurt', country: 'DE', latLong: ['50.11', '8.68'] },
      },
    ],
    userGeo,
  );

  const merged = mergeServersWithDatacentersAndPublic(
    [
      { server_id: 'de-server-1111', datacenter_id: 301, city: 'Frankfurt', country: 'DE' },
      { server_id: 'pl-server-2222', datacenter_id: 501, city: 'Warsaw', country: 'PL' },
    ],
    [
      { id: 'pl-server-2222', playing: 7, maxPlayers: 12, fps: 59.9, ping: 14 },
    ],
    dcs,
    userGeo,
  );

  assert.equal(merged.length, 2);
  assert.equal(merged[0].serverId, 'pl-server-2222');
  assert.equal(merged[0].playing, 7);
  assert.equal(merged[0].livePingMs, 14);
});

test('buildRobloxJoinUri locks strictly to RIVALS 17625359962 and rejects invalid tokens', () => {
  const uri = buildRobloxJoinUri({ placeId: RIVALS_PLACE_ID, jobId: 'abc-12345678' });
  assert.equal(
    uri,
    'roblox://experiences/start?placeId=17625359962&gameInstanceId=abc-12345678',
  );

  const reservedUri = buildRobloxJoinUri({ accessCode: 'my_reserved-code_99' });
  assert.equal(
    reservedUri,
    'roblox://experiences/start?placeId=17625359962&accessCode=my_reserved-code_99',
  );

  assert.throws(() => buildRobloxJoinUri({ jobId: 'bad token!' }));
  assert.throws(() => buildRobloxJoinUri({ accessCode: '../../evil' }));
});

test('mergeServersWithDatacentersAndPublic keeps unmatched Roblox public servers when unfiltered', () => {
  const merged = mergeServersWithDatacentersAndPublic(
    [],
    [
      { id: 'pub-server-aaa11111', playing: 5, maxPlayers: 12, fps: 60, ping: 28 },
    ],
    [],
    null,
    { includeUnmatchedPublic: true },
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].serverId, 'pub-server-aaa11111');
  assert.equal(merged[0].city, 'Roblox Matchmaking');
  assert.equal(merged[0].livePingMs, 28);
});

test('parseReservedServerFromLogText extracts RIVALS reserved accessCode, jobId, and tracks public/idle transitions', () => {
  const sampleLog = [
    "2026-12-01T01:00:00Z [FLog::Output] ! Joining game 'a1b2c3d4-1111-2222-3333-444455556666' place 17625359962 at 128.116.1.2",
    "2026-12-01T01:02:10Z [FLog::Output] doTeleport: joinScriptUrl=https://assetgame.roblox.com/Game/PlaceLauncher.ashx?request=RequestPrivateGame&placeId=17625359962&accessCode=rivals_secret_code_777&JoinTypeId=5",
  ].join('\n');

  const res = parseReservedServerFromLogText(sampleLog);
  assert.equal(res.found, true);
  assert.equal(res.isReserved, true);
  assert.equal(res.sessionState, 'reserved');
  assert.equal(res.placeId, '17625359962');
  assert.equal(res.accessCode, 'rivals_secret_code_777');
  assert.equal(res.jobId, 'a1b2c3d4-1111-2222-3333-444455556666');

  const publicOnlyLog =
    "2026-12-01T01:00:00Z [FLog::Output] ! Joining game 'b1b2c3d4-1111-2222-3333-444455556666' place 17625359962 at 128.116.1.2";
  const pubRes = parseReservedServerFromLogText(publicOnlyLog);
  assert.equal(pubRes.sessionState, 'public');
  assert.equal(pubRes.isReserved, false);

  const disconnectedReserved = sampleLog + '\n2026-12-01T01:10:00Z [FLog::Network] Client:Disconnect';
  const idleRes = parseReservedServerFromLogText(disconnectedReserved);
  assert.equal(idleRes.sessionState, 'idle');
  assert.equal(idleRes.lastReservedAccessCode, 'rivals_secret_code_777');
});

test('captureProfileData & hydrateProfileData round-trip custom textures, sounds, skybox, and keep NONE first', () => {
  const customPixels = new Uint8ClampedArray([255, 255, 255, 200, 255, 255, 255, 0]);
  const customSamples = new Float32Array([0.1, -0.45, 0.85, -0.25]);

  const data = captureProfileData({
    skybox: { ...ANIMATED_SKY_PRESETS[1], animationSpeed: 1.75 },
    activeTextureId: 'custom-tex-1',
    textures: [
      ...INITIAL_ARENA_TEXTURES,
      {
        id: 'custom-tex-1',
        name: 'Sharp Pixel Grid',
        description: 'Custom 2x1',
        enabled: true,
        sourceType: 'uploaded',
        width: 2,
        height: 1,
        rawPixels: customPixels,
        filterMode: 'linear',
        targetAssetIds: ['123'],
      },
    ],
    sounds: INITIAL_SOUND_SLOTS.map((s) =>
      s.id === 'hitmarker'
        ? { ...s, enabled: true, presetId: 'osu-hitsound', customName: 'Crisp Hit', customSamples }
        : s,
    ),
    customSoundPresets: [{ id: 'snd-1', name: 'Crisp Hit', samples: customSamples, sampleRate: 44100 }],
    fflags: { ...DEFAULT_ROBLOX_FFLAGS, DFIntTaskSchedulerTargetFps: 360 },
    customFflags: { ...DEFAULT_CUSTOM_FFLAGS_CONFIG, enabled: true, warningAccepted: true, flags: { FFlagTest: 'True' } },
    backgroundService: { ...DEFAULT_BACKGROUND_SERVICE, launchAtStartup: true },
    fov: 105,
  });

  const hydrated = hydrateProfileData(data, INITIAL_ARENA_TEXTURES);
  assert.equal(hydrated.textures[0].id, 'none');
  assert.equal(hydrated.activeTextureId, 'custom-tex-1');
  const uploaded = hydrated.textures.find((t) => t.id === 'custom-tex-1');
  assert.ok(uploaded);
  assert.deepEqual(Array.from(uploaded.rawPixels), Array.from(customPixels));
  assert.equal(hydrated.skybox.shaderId, 'daylight');
  assert.equal(hydrated.skybox.animationSpeed, 1.75);
  assert.equal(hydrated.fov, 105);
  assert.equal(hydrated.fflags.DFIntTaskSchedulerTargetFps, 360);
  assert.equal(hydrated.customSoundPresets.length, 1);
  assert.ok(Math.abs(hydrated.customSoundPresets[0].samples[2] - 0.85) < 1e-5);
});

test('Profile store add, switch, rename, delete, export/import, and auto-save storage', () => {
  let store = createInitialProfilesStore('2026-12-01T00:00:00Z');
  assert.equal(store.profiles.length, 1);

  const compData = captureProfileData({
    skybox: ANIMATED_SKY_PRESETS[2],
    activeTextureId: 'none',
    textures: INITIAL_ARENA_TEXTURES,
    sounds: INITIAL_SOUND_SLOTS,
    customSoundPresets: [],
    fflags: DEFAULT_ROBLOX_FFLAGS,
    customFflags: DEFAULT_CUSTOM_FFLAGS_CONFIG,
    backgroundService: DEFAULT_BACKGROUND_SERVICE,
    fov: 100,
  });

  const added = addProfileToStore(store, 'Comp Setup', compData, '2026-12-01T01:00:00Z');
  store = added.store;
  assert.equal(store.profiles.length, 2);
  assert.equal(store.activeProfileId, added.profile.id);

  // Switch back to Default while preserving updated FOV on Comp Setup
  const switched = switchActiveProfileInStore(
    store,
    { ...compData, fov: 112 },
    'default',
    '2026-12-01T01:05:00Z',
  );
  store = switched.store;
  assert.equal(store.activeProfileId, 'default');
  assert.equal(store.profiles.find((p) => p.id === added.profile.id)?.data.fov, 112);

  // Rename & Export -> Import
  store = renameProfileInStore(store, added.profile.id, 'Tournament Mode');
  const renamed = store.profiles.find((p) => p.id === added.profile.id)!;
  assert.equal(renamed.name, 'Tournament Mode');
  assert.equal(sanitizeProfileFilename(renamed.name), 'tournament-mode.flint.json');

  const exportedJson = serializeProfileForExport(renamed);
  const imported = importProfileIntoStore(store, exportedJson);
  store = imported.store;
  assert.equal(store.profiles.length, 3);
  assert.equal(imported.profile.name, 'Tournament Mode (2)');
  assert.equal(imported.profile.data.fov, 112);

  // Invalid JSON throws descriptive validation error
  assert.throws(() => parseImportedProfileJson('{broken json'));
  assert.throws(() => parseImportedProfileJson(JSON.stringify({ hello: 'world' })));

  // Deleting down to 1 profile works, cannot delete final remaining profile
  store = deleteProfileFromStore(store, imported.profile.id);
  store = deleteProfileFromStore(store, added.profile.id);
  assert.equal(store.profiles.length, 1);
  store = deleteProfileFromStore(store, 'default');
  assert.equal(store.profiles.length, 1);

  // Simulated localStorage persistence round-trip
  const mem = new Map<string, string>();
  const mockStorage: StorageLike = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => {
      mem.set(k, v);
    },
  };
  const writeRes = writeProfilesStoreToStorage(store, mockStorage);
  assert.equal(writeRes.ok, true);
  const reloaded = readProfilesStoreFromStorage(mockStorage);
  assert.ok(reloaded);
  assert.equal(reloaded.activeProfileId, 'default');
});

test('clampArenaCameraAngles and computeStudPlanarUV handle glTF arena camera and 5-stud tiling', () => {
  const texDefault = getDefaultArenaCameraAngles('texture');
  assert.equal(texDefault.yawOffset, 0);
  assert.equal(texDefault.pitch, ARENA_PITCH_LIMITS.texture.defaultPitch);
  assert.ok(ARENA_BASE_YAW_RAD > 0 && ARENA_MAX_YAW_OFFSET_RAD < Math.PI / 4);

  const extremeRight = clampArenaCameraAngles(Math.PI, 2.0, 'texture');
  assert.equal(extremeRight.yawOffset, ARENA_MAX_YAW_OFFSET_RAD);
  assert.equal(extremeRight.pitch, ARENA_PITCH_LIMITS.texture.max);

  const extremeLeft = clampArenaCameraAngles(-Math.PI, -2.0, 'skybox');
  assert.equal(extremeLeft.yawOffset, -ARENA_MAX_YAW_OFFSET_RAD);
  assert.equal(extremeLeft.pitch, ARENA_PITCH_LIMITS.skybox.min);

  const nanSafe = clampArenaCameraAngles(Number.NaN, Number.NaN, 'skybox');
  assert.equal(nanSafe.yawOffset, 0);
  assert.equal(nanSafe.pitch, ARENA_PITCH_LIMITS.skybox.defaultPitch);

  assert.equal(ARENA_GLTF_URL, '/assets/rivals_arena.gltf');
  assert.equal(ARENA_STUDS_PER_TILE, 5);
  assert.deepEqual(ARENA_GLTF_SCENE_OFFSET, [21.3385296, -5.0, -5.0]);

  // 20x5x20 Gazebo roof -> -0.5..+0.5 maps to 4x4 stud tiles (-2..+2)
  const [ru0, rv0] = computeStudPlanarUV(-0.5, 0.5, -0.5, 0, 1, 0, 20, 5, 20);
  const [ru1, rv1] = computeStudPlanarUV(0.5, 0.5, 0.5, 0, 1, 0, 20, 5, 20);
  assert.equal(ru1 - ru0, 4);
  assert.equal(rv1 - rv0, 4);

  // 90x30x5 perimeter wall front face -> 18 tiles wide x 6 tiles high
  const [wu0, wv0] = computeStudPlanarUV(-0.5, -0.5, 0.5, 0, 0, 1, 90, 30, 5);
  const [wu1, wv1] = computeStudPlanarUV(0.5, 0.5, 0.5, 0, 0, 1, 90, 30, 5);
  assert.equal(wu1 - wu0, 18);
  assert.equal(wv1 - wv0, 6);

  // 15x15 wedge slope face -> clean non-stretched diagonal tile span for both slope orientations
  const [su0, sv0] = computeStudPlanarUV(-0.5, 0.5, -0.5, 0, 0.707, 0.707, 20, 15, 15);
  const [su1, sv1] = computeStudPlanarUV(0.5, -0.5, 0.5, 0, 0.707, 0.707, 20, 15, 15);
  assert.equal(su1 - su0, 4);
  assert.ok(Math.abs(sv1 - sv0 - Math.hypot(15, 15) / 5) < 1e-5);

  // Actual glTF mesh:1 slope normal (0, 0.709, -0.709) with vertices (-0.5, -0.5) .. (+0.5, +0.5)
  const [gsu0, gsv0] = computeStudPlanarUV(-0.5, -0.5, -0.5, 0, 0.709, -0.709, 20, 15, 15);
  const [gsu1, gsv1] = computeStudPlanarUV(0.5, 0.5, 0.5, 0, 0.709, -0.709, 20, 15, 15);
  assert.equal(gsu1 - gsu0, 4);
  assert.ok(Math.abs(gsv1 - gsv0 - Math.hypot(15, 15) / 5) < 1e-5);

  // Outer wall (Node 2) & Gazebo pillar/roof (Node 24..28) align cleanly to floor Y=0 & tile edges
  const wallOff = computeArenaPartUvOffset({ x: 47.5, y: 2.5, z: 0 }, { x: 140, y: 30, z: 5 }, undefined, { x: 0, y: 0, z: 0 });
  assert.deepEqual(wallOff, [70, 15, 2.5]);
  const gazeboPillarOff = computeArenaPartUvOffset({ x: -7.5, y: -2.5, z: -7.5 }, { x: 5, y: 15, z: 5 }, 'Model', { x: 0, y: 0, z: 0 });
  assert.deepEqual(gazeboPillarOff, [2.5, 10, 2.5]);
  const gazeboRoofOff = computeArenaPartUvOffset({ x: 0, y: 7.5, z: 0 }, { x: 20, y: 5, z: 20 }, 'Model', { x: 0, y: 0, z: 0 });
  assert.deepEqual(gazeboRoofOff, [10, 20, 10]);

  // Slit wall sub-parts share parent-relative X & floor-anchored Y
  const slitLegOff = computeArenaPartUvOffset({ x: -7.5, y: 1.5, z: 0 }, { x: 5, y: 12, z: 5 }, 'Model', { x: 15, y: -5, z: 25.5 });
  assert.deepEqual(slitLegOff, [2.5, 9, 2.5]);
  const slitLintelOff = computeArenaPartUvOffset({ x: 0, y: 5, z: 0 }, { x: 10, y: 5, z: 5 }, 'Model', { x: 15, y: -5, z: 25.5 });
  assert.deepEqual(slitLintelOff, [10, 12.5, 2.5]);

  // Multi-quadrant sheets use 10 studsPerTile while 1x1 presets stay at default 5
  assert.equal(INITIAL_ARENA_TEXTURES.find((t) => t.id === 'roblox-grid')?.studsPerTile, 10);
  assert.equal(INITIAL_ARENA_TEXTURES.find((t) => t.id === 'scribble')?.studsPerTile, 10);
  assert.equal(INITIAL_ARENA_TEXTURES.find((t) => t.id === 'inverted')?.studsPerTile, undefined);

  const tile = generateVanillaRivalsArenaTile(64);
  assert.equal(tile.length, 64 * 64 * 4);
  assert.equal(tile[3], 255);
});

test('BOUNTY_CHARM_CREATORS includes all 38 creators with unique valid handles', () => {
  assert.equal(BOUNTY_CHARM_CREATORS.length, 38);
  const handles = new Set<string>();
  for (const entry of BOUNTY_CHARM_CREATORS) {
    assert.ok(entry.charmName.length > 0);
    assert.ok(isValidRobloxUsername(entry.username), `Invalid handle ${entry.username}`);
    handles.add(entry.username.toLowerCase());
  }
  assert.equal(handles.size, 38);
  for (const required of ['8sty', 'RealApplino', 'a2rix', 'TanqR', 'Nosniy', 'its_WE1RD']) {
    assert.ok(handles.has(required.toLowerCase()), `Missing creator ${required}`);
  }
  assert.equal(normalizeRobloxHandle('  @@TanqR '), 'TanqR');
  assert.equal(isValidRobloxUsername('bad handle!'), false);
});

test('classifyRobloxPresence separates In Game (RIVALS), In other game, Online, and Offline accurately', () => {
  const inRivalsPublic = classifyRobloxPresence({
    userPresenceType: 2,
    placeId: RIVALS_PLACE_ID_NUM,
    gameId: 'server-job-abc',
  });
  assert.equal(inRivalsPublic.status, 'in_rivals');
  assert.equal(inRivalsPublic.statusLabel, 'In Game (RIVALS)');
  assert.equal(inRivalsPublic.jobId, 'server-job-abc');
  assert.equal(inRivalsPublic.joinable, true);

  const inRivalsPrivateJoins = classifyRobloxPresence({
    userPresenceType: 2,
    placeId: RIVALS_PLACE_ID_NUM,
    gameId: null,
  });
  assert.equal(inRivalsPrivateJoins.status, 'in_rivals');
  assert.equal(inRivalsPrivateJoins.statusLabel, 'In Game (RIVALS)');
  assert.equal(inRivalsPrivateJoins.joinable, false);

  const inOther = classifyRobloxPresence({
    userPresenceType: 2,
    placeId: 286090429,
    lastLocation: 'Arsenal',
  });
  assert.equal(inOther.status, 'in_other_game');
  assert.equal(inOther.statusLabel, 'In other game');
  assert.equal(inOther.joinable, false);

  const online = classifyRobloxPresence({ userPresenceType: 1 });
  assert.equal(online.status, 'online');
  assert.equal(online.statusLabel, 'Online');

  const studio = classifyRobloxPresence({ userPresenceType: 3 });
  assert.equal(studio.status, 'online');
  assert.equal(studio.statusLabel, 'Online (Studio)');

  assert.equal(classifyRobloxPresence({ userPresenceType: 0 }).status, 'offline');
  assert.equal(classifyRobloxPresence(null).statusLabel, 'Offline');
});

test('sortBcsCreators and detectNewBcsAlerts prioritize RIVALS and suppress muted alerts', () => {
  const baseCreator = (overrides: Partial<BcsCreatorState>): BcsCreatorState => ({
    charmName: 'Test',
    username: 'TestUser',
    role: 'Content Creator',
    userId: 1,
    displayName: 'TestUser',
    avatarUrl: null,
    status: 'offline',
    statusLabel: 'Offline',
    gameName: null,
    placeId: null,
    jobId: null,
    joinable: false,
    lastUpdatedAt: '2026-12-02T00:00:00Z',
    ...overrides,
  });

  const sorted = sortBcsCreators([
    baseCreator({ charmName: 'Off', username: 'OffUser', status: 'offline', statusLabel: 'Offline' }),
    baseCreator({ charmName: 'Other', username: 'OtherUser', status: 'in_other_game', statusLabel: 'In other game' }),
    baseCreator({ charmName: 'PrivRivals', username: 'PrivUser', status: 'in_rivals', statusLabel: 'In Game (RIVALS)', joinable: false }),
    baseCreator({ charmName: 'OpenRivals', username: 'OpenUser', status: 'in_rivals', statusLabel: 'In Game (RIVALS)', jobId: 'job-1', joinable: true }),
    baseCreator({ charmName: 'Web', username: 'WebUser', status: 'online', statusLabel: 'Online' }),
  ]);

  assert.deepEqual(
    sorted.map((c) => c.username),
    ['OpenUser', 'PrivUser', 'OtherUser', 'WebUser', 'OffUser'],
  );

  const alerts = detectNewBcsAlerts(
    { openuser: 'online', privuser: 'in_rivals', muteduser: 'offline' },
    [
      ...sorted,
      baseCreator({ charmName: 'Muted', username: 'MutedUser', status: 'in_rivals', statusLabel: 'In Game (RIVALS)', jobId: 'job-2', joinable: true }),
    ],
    new Set(['muteduser']),
    '2026-12-02T00:05:00Z',
  );

  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].username, 'OpenUser');
  assert.equal(alerts[0].jobId, 'job-1');
});

test('INITIAL_ARENA_TEXTURES keeps NONE first and includes Roblox Grid, Blurry Default, Thin Grid, Scribble', () => {
  assert.equal(INITIAL_ARENA_TEXTURES[0]?.id, 'none');
  assert.equal(INITIAL_ARENA_TEXTURES[0]?.name, 'NONE');

  const expected: Array<{ id: string; name: string; imageUrl: string }> = [
    { id: 'roblox-grid', name: 'Roblox Grid', imageUrl: '/assets/tex-roblox-grid.png' },
    { id: 'blurry-default', name: 'Blurry Default', imageUrl: '/assets/tex-blurry-default.png' },
    { id: 'thin-grid', name: 'Thin Grid', imageUrl: '/assets/tex-thin-grid.png' },
    { id: 'scribble', name: 'Scribble', imageUrl: '/assets/tex-scribble.png' },
  ];

  for (const spec of expected) {
    const tex = INITIAL_ARENA_TEXTURES.find((t) => t.id === spec.id);
    assert.ok(tex, `Expected built-in texture ${spec.id}`);
    assert.equal(tex.name, spec.name);
    assert.equal(tex.sourceType, 'builtin-image');
    assert.equal(tex.imageUrl, spec.imageUrl);
    assert.equal(tex.rawPixels.length, tex.width * tex.height * 4);
  }
});

test('normalizeToRivalsRaw converts opaque black-on-white and mixed Scribble-style textures accurately', () => {
  // Opaque black ink on white paper
  const blackOnWhite = new Uint8ClampedArray([
    255, 255, 255, 255, // white background
    255, 255, 255, 255, // white background
    0, 0, 0, 255,       // black stroke
    128, 128, 128, 255, // gray stroke
  ]);
  const resOpaque = normalizeToRivalsRaw(blackOnWhite);
  assert.equal(resOpaque[3], 0);
  assert.equal(resOpaque[7], 0);
  assert.equal(resOpaque[8], 255);
  assert.equal(resOpaque[11], 255);
  assert.ok(resOpaque[15] > 110 && resOpaque[15] < 140);

  // Mixed transparent + opaque white fill + opaque black strokes (like tex-scribble.png)
  const mixedScribble = new Uint8ClampedArray([
    0, 0, 0, 0,         // transparent background
    255, 255, 255, 255, // opaque white region
    255, 255, 255, 255, // opaque white region
    0, 0, 0, 255,       // opaque black scribble ink
    0, 0, 0, 255,       // opaque black scribble ink
  ]);
  const resScribble = normalizeToRivalsRaw(mixedScribble);
  assert.equal(resScribble[3], 0);
  assert.equal(resScribble[7], 0);
  assert.equal(resScribble[11], 0);
  assert.equal(resScribble[15], 255);
  assert.equal(resScribble[19], 255);

  // Pure white pattern on transparent background stays intact
  const whiteOnTransparent = new Uint8ClampedArray([
    0, 0, 0, 0,
    255, 255, 255, 255,
    255, 255, 255, 180,
  ]);
  const resClean = normalizeToRivalsRaw(whiteOnTransparent);
  assert.equal(resClean[3], 0);
  assert.equal(resClean[7], 255);
  assert.equal(resClean[11], 180);
});

test('buildDeployPayload builds complete auto-apply payload, respects NONE states, and strips arms when toggled', () => {
  const nonePayload = buildDeployPayload({
    skybox: ANIMATED_SKY_PRESETS[0],
    activeTexture: INITIAL_ARENA_TEXTURES[0],
    sounds: INITIAL_SOUND_SLOTS,
    fflags: DEFAULT_ROBLOX_FFLAGS,
    customFflags: DEFAULT_CUSTOM_FFLAGS_CONFIG,
    backgroundService: DEFAULT_BACKGROUND_SERVICE,
    hands: 'default',
  });
  assert.equal(nonePayload.arenaTextureBase64, '');
  assert.equal(nonePayload.skyboxFramesBase64.length, 0);
  assert.equal(nonePayload.soundsBase64.length, 0);
  assert.equal(nonePayload.manifest.rules.length, 0);
  assert.equal(nonePayload.clearCache, true);
  assert.equal(nonePayload.patchPlatformContent, true);

  assert.deepEqual(REMOVE_ARMS_ASSET_IDS, ['12307734932', '12307583853']);

  const armsCaptured = captureProfileData({
    skybox: ANIMATED_SKY_PRESETS[0],
    activeTextureId: 'none',
    textures: INITIAL_ARENA_TEXTURES,
    sounds: INITIAL_SOUND_SLOTS,
    customSoundPresets: [],
    fflags: DEFAULT_ROBLOX_FFLAGS,
    customFflags: DEFAULT_CUSTOM_FFLAGS_CONFIG,
    backgroundService: DEFAULT_BACKGROUND_SERVICE,
    hands: 'remove',
    fov: 90,
  });
  const armsHydrated = hydrateProfileData(armsCaptured, INITIAL_ARENA_TEXTURES);
  assert.equal(armsHydrated.hands, 'remove');

  const armsPayload = buildDeployPayload({
    skybox: ANIMATED_SKY_PRESETS[0],
    activeTexture: INITIAL_ARENA_TEXTURES[0],
    sounds: INITIAL_SOUND_SLOTS,
    fflags: DEFAULT_ROBLOX_FFLAGS,
    customFflags: DEFAULT_CUSTOM_FFLAGS_CONFIG,
    backgroundService: DEFAULT_BACKGROUND_SERVICE,
    hands: 'remove',
  });
  const armsRule = armsPayload.manifest.rules.find((r) => r.category === 'arms');
  assert.ok(armsRule);
  assert.equal(armsRule.name, 'Remove First-Person Arms');
  assert.equal(armsRule.mode, 'strip_mesh');
  assert.deepEqual(armsRule.replace_ids, ['12307734932', '12307583853']);
  assert.deepEqual(armsRule.local_files, []);
  assert.equal(armsRule.enabled, true);
});

test('parseAssetSourceInput, GitHub raw conversion, and SSRF validators enforce safe asset imports', () => {
  assert.deepEqual(parseAssetSourceInput('rbxassetid://7658055825'), {
    kind: 'roblox',
    id: '7658055825',
  });
  assert.deepEqual(parseAssetSourceInput('  12307734932  '), {
    kind: 'roblox',
    id: '12307734932',
  });
  assert.deepEqual(
    parseAssetSourceInput('https://www.roblox.com/library/1837879082/Osu-Hitsound'),
    { kind: 'roblox', id: '1837879082' },
  );
  assert.deepEqual(
    parseAssetSourceInput('https://create.roblox.com/store/asset/99887766/Custom-SFX'),
    { kind: 'roblox', id: '99887766' },
  );

  const ghRaw = normalizeExternalFetchUrl(
    'https://github.com/user/rivals-pack/blob/main/audio/hitsound.wav',
  );
  assert.equal(
    ghRaw,
    'https://raw.githubusercontent.com/user/rivals-pack/main/audio/hitsound.wav',
  );
  assert.deepEqual(
    parseAssetSourceInput('https://github.com/user/rivals-pack/blob/main/textures/grid.png'),
    {
      kind: 'url',
      url: 'https://raw.githubusercontent.com/user/rivals-pack/main/textures/grid.png',
    },
  );

  // Security rejections: non-HTTP schemes, embedded credentials, localhost, internal & mapped IPs
  assert.equal(parseAssetSourceInput('').kind, 'invalid');
  assert.equal(parseAssetSourceInput('file:///C:/Windows/win.ini').kind, 'invalid');
  assert.equal(parseAssetSourceInput('https://user:pass@example.com/a.png').kind, 'invalid');
  assert.equal(parseAssetSourceInput('http://localhost:3000/test.wav').kind, 'invalid');
  assert.equal(parseAssetSourceInput('http://127.0.0.1/test.wav').kind, 'invalid');
  assert.equal(parseAssetSourceInput('http://169.254.169.254/latest/meta-data').kind, 'invalid');
  assert.equal(parseAssetSourceInput('http://192.168.1.50/test.png').kind, 'invalid');

  assert.equal(isBlockedHostname('metadata.google.internal'), true);
  assert.equal(isBlockedHostname('service.local'), true);
  assert.equal(isBlockedHostname('raw.githubusercontent.com'), false);

  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('100.64.0.5'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:192.168.1.1'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1'), true);
  assert.equal(isPrivateOrReservedIp('fc00::1'), true);
  assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
  assert.equal(isPrivateOrReservedIp('140.82.112.4'), false);
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);

  assert.equal(sanitizeImportedName('/path/to/my-grid.png', 'Fallback'), 'my-grid');
});

test('skybox shaders have smooth C0/C1 horizon transitions without brightness cutoff steps', () => {
  const brokenPatterns = [
    /hor\s*\*\s*0\.92/,
    /horizonCol\s*\*\s*0\.72/,
    /horSky\s*\*\s*0\.65/,
    /warmHorizon\s*\*\s*0\.70/,
    /horizonCol\s*\*\s*0\.65/,
    /horizonSky\s*\*\s*0\.88/,
    /n\.y\s*<\s*0\.02/,
  ];

  for (const pat of brokenPatterns) {
    assert.equal(pat.test(SKY_DOME_FRAGMENT_SHADER), false, `GLSL sky shader matches discontinuous pattern ${pat}`);
  }

  const hlslDir = path.resolve(process.cwd(), 'src-tauri/src/skies/hlsl');
  const hlslFiles = ['aurora_effect.hlsl', 'dusk_effect.hlsl', 'eclipse_effect.hlsl', 'crimson_effect.hlsl', 'daylight_effect.hlsl'];
  for (const fname of hlslFiles) {
    const src = fs.readFileSync(path.join(hlslDir, fname), 'utf8');
    for (const pat of brokenPatterns) {
      assert.equal(pat.test(src), false, `HLSL shader ${fname} matches discontinuous pattern ${pat}`);
    }
  }
});

test('assets folder cleanup and README branding requirements hold', () => {
  const root = process.cwd();
  assert.equal(fs.existsSync(path.join(root, 'public/assets/aistudio')), false);

  for (const asset of [
    'flint-logo.png',
    'flint-icon.png',
    'rivals-mark.png',
    'github-star-btn.png',
    'tex-inverted.png',
    'tex-roblox-grid.png',
    'tex-blurry-default.png',
    'tex-thin-grid.png',
    'tex-scribble.png',
    'sfx-osu-hitsound.wav',
    'sfx-minecraft-hitsound.wav',
    'showcase-nebula.png',
    'showcase-scribble.png',
  ]) {
    assert.equal(fs.existsSync(path.join(root, 'public/assets', asset)), true, `Missing asset public/assets/${asset}`);
  }

  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.equal(/img\.shields\.io\/github\/stars/i.test(readme), false);
  assert.equal(readme.includes('Status-In%20Development-2563eb') || readme.includes('Status-In_Development-2563eb'), true);
  assert.equal(readme.includes('Building on Windows'), false);
  assert.equal(readme.includes('Lightweight'), true);
  assert.equal(readme.includes('[Flint](https://github.com/vanishedpresence/Flint)'), true);
  assert.equal(readme.includes('[vanishedpresence/Flint]'), false);
  assert.equal(readme.includes('public/assets/showcase-nebula.png'), true);
  assert.equal(readme.includes('public/assets/showcase-scribble.png'), true);
  assert.equal(/RIVALS Studio/i.test(readme), false);
  assert.equal(readme.includes('aistudio'), false);
});

test('formatProxyListenerSummary handles online Env Proxy, legacy 443, starting, and offline errors', async () => {
  const { formatProxyListenerSummary } = await import('./desktopBridge.ts');
  assert.deepEqual(formatProxyListenerSummary(null, false), {
    online: false,
    label: 'Desktop Only',
    detail: null,
  });
  assert.deepEqual(formatProxyListenerSummary(null, true), {
    online: false,
    label: 'Starting Env Proxy...',
    detail: null,
  });
  assert.deepEqual(
    formatProxyListenerSummary({ proxyPort: 58443, proxyBindIp: '127.0.0.1', proxyError: null }, true),
    {
      online: true,
      label: 'Env Proxy 127.0.0.1:58443',
      detail: null,
    },
  );
  assert.deepEqual(
    formatProxyListenerSummary({ proxyPort: 443, proxyBindIp: '127.0.0.2', proxyError: null }, true),
    {
      online: true,
      label: 'HTTPS 127.0.0.2:443',
      detail: null,
    },
  );
  assert.deepEqual(
    formatProxyListenerSummary(
      { proxyPort: 0, proxyBindIp: '127.0.0.1', proxyError: 'Local loopback bind failed' },
      true,
    ),
    {
      online: false,
      label: 'Proxy Offline',
      detail: 'Local loopback bind failed',
    },
  );
});

test('3D asset integrity guards and low-load build script settings remain enforced', () => {
  const root = process.cwd();
  const proxyRs = fs.readFileSync(path.join(root, 'src-tauri/src/proxy.rs'), 'utf8');
  const cacheRs = fs.readFileSync(path.join(root, 'src-tauri/src/cache.rs'), 'utf8');
  const resolveRs = fs.readFileSync(path.join(root, 'src-tauri/src/rbx_cache/resolve.rs'), 'utf8');
  const cacheModRs = fs.readFileSync(path.join(root, 'src-tauri/src/rbx_cache/mod.rs'), 'utf8');
  const buildBat = fs.readFileSync(path.join(root, 'build.bat'), 'utf8');

  // 1:1 Fleasion asset + CDN interception (assetdelivery + fts + contentdelivery, never clientsettings/gamejoin)
  const proxyHostsBlock = proxyRs.match(/pub const PROXY_UPSTREAM_HOSTS[\s\S]*?\];/)?.[0] ?? '';
  assert.ok(proxyHostsBlock.length > 0);
  assert.equal(proxyHostsBlock.includes('assetdelivery.roblox.com'), true);
  assert.equal(proxyHostsBlock.includes('fts.rbxcdn.com'), true);
  assert.equal(proxyHostsBlock.includes('contentdelivery.roblox.com'), true);
  assert.equal(proxyRs.includes('resolve_os_public_endpoints'), true);
  assert.equal(proxyRs.includes('dns_query_udp'), true);
  assert.equal(proxyRs.includes('is_routable_public_ip'), true);
  assert.equal(proxyRs.includes('SYNTHETIC_PATH_PREFIX'), true);
  assert.equal(proxyRs.includes('is_synthetic_cdn_request'), true);
  assert.equal(proxyRs.includes('trusted_cdn_host'), true);
  assert.equal(proxyRs.includes('validate_v3_batch_request'), true);
  assert.equal(proxyRs.includes('"content-md5"'), true);
  assert.equal(proxyRs.includes('"x-signature-ed25519"'), true);
  assert.equal(proxyRs.includes('let out_status = status;'), true);
  assert.equal(proxyRs.includes('resp.bytes().await.unwrap_or_default()'), false);
  assert.equal(proxyRs.includes('invalidate_doh'), false);
  assert.equal(proxyRs.includes('pinned_hosts.write().await.clear()'), false);
  assert.equal(proxyRs.includes('refresh_doh_after_connect_error'), true);
  assert.equal(proxyRs.includes('fwd_headers.append(rname, rval)'), true);
  assert.equal(proxyRs.includes('Accept-Encoding", "gzip, zstd"'), false);
  assert.equal(proxyRs.includes('HeaderValue::from_static("gzip")'), true);
  assert.equal(proxyRs.includes('let force_json_encoding = patch_fflags || has_batch_matches;'), true);
  assert.equal(proxyRs.includes('StatusCode::NOT_MODIFIED'), true);
  assert.equal(proxyRs.includes('Err(_) => Bytes::new()'), false);
  assert.equal(proxyRs.includes('"expect"'), true);
  assert.equal(proxyRs.includes('if force_json_encoding && lower == "accept-encoding"'), true);
  assert.equal(cacheRs.includes('{ip_safe} fts.rbxcdn.com'), true);
  assert.equal(cacheRs.includes('{ip_safe} contentdelivery.roblox.com'), true);
  assert.equal(cacheRs.includes('DnsFlushResolverCache'), true);
  assert.equal(cacheRs.includes('!content.contains("clientsettingscdn.roblox.com")'), true);
  assert.equal(cacheRs.includes('!content.contains("gamejoin.roblox.com")'), true);

  // Never delete vanilla rbx-storage.db entries in proxy mode (1:1 Fleasion non-destructive mechanics)
  assert.equal(cacheModRs.includes('matches_locator_target'), false);
  assert.equal(cacheModRs.includes('if proxy_armed {'), true);
  assert.equal(cacheModRs.includes('let restored = restore_all_cached(data_dir, shared_rules).unwrap_or(0);'), true);
  assert.equal(resolveRs.includes('pub(crate) fn collect_target_locator_urls'), true);
  assert.equal(resolveRs.includes('pub(crate) fn url_matches_any_location'), true);
  assert.equal(resolveRs.includes('36a43104124049d68586aaa998f04750'), true);
  assert.equal(resolveRs.includes('46e6a02493d027a62cc5e9b8b387fe34'), true);

  // Full POST /v3/assets/batch schema support (preserving {"assets": [...]} without bogus locations)
  assert.equal(proxyRs.includes('fn is_asset_batch_path('), true);
  assert.equal(proxyRs.includes('fn is_v3_batch_path('), true);
  assert.equal(proxyRs.includes('serde_json::json!({ "assets": assets })'), true);
  assert.equal(proxyRs.includes('has_singular && has_plural'), true);

  // Versioned IdMap v3 reset + strict TargetMediaKind isolation + /v1/content?hash= cdn_base_key guard
  assert.equal(resolveRs.includes('const IDMAP_SCHEMA_VERSION: u32 = 3;'), true);
  assert.equal(resolveRs.includes('pub enum TargetMediaKind'), true);
  assert.equal(resolveRs.includes('"hash="'), true);
  assert.equal(resolveRs.includes('entry_compatible_for_id'), true);
  assert.equal(cacheModRs.includes('TargetMediaKind::Image'), true);
  assert.equal(cacheModRs.includes('TargetMediaKind::Audio'), true);
  assert.equal(cacheModRs.includes('TargetMediaKind::Mesh'), true);

  // Atomic backups, safe restore, Windows rename retry, v3/assets/batch fallback, locator backfill, and 416 ranges
  const originalsRs = fs.readFileSync(path.join(root, 'src-tauri/src/rbx_cache/originals.rs'), 'utf8');
  const storeRs = fs.readFileSync(path.join(root, 'src-tauri/src/rbx_cache/store.rs'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  assert.equal(originalsRs.includes('backup_valid'), true);
  assert.equal(originalsRs.includes('backup.with_extension("tmp")'), true);
  assert.equal(originalsRs.includes('let _ = store.replace_body(id, &orig);'), false);
  assert.equal(originalsRs.includes('store.replace_body(id, &orig)?;'), true);
  assert.equal(storeRs.includes('fn rename_with_retry'), true);
  assert.equal(storeRs.includes('fn remove_file_with_retry'), true);
  assert.equal(resolveRs.includes('https://assetdelivery.roblox.com/v3/assets/batch'), true);
  assert.equal(resolveRs.includes('fn extract_batch_location_v3'), true);
  assert.equal(resolveRs.includes('if !host.contains(\'.\')'), true);
  assert.equal(cacheModRs.includes('last_locator_backfill: Option<Instant>'), true);
  assert.equal(cacheModRs.includes('if need_full_locator_backfill && allow_locator_backfill'), true);
  assert.equal(libRs.includes('pre_resolve_upstreams().await'), true);
  assert.equal(proxyRs.includes('StatusCode::RANGE_NOT_SATISFIABLE'), true);
  assert.equal(proxyRs.includes('fn is_roblox_host('), true);
  assert.equal(proxyRs.includes('fn is_prewarm_request('), true);
  assert.equal(proxyRs.includes('fn filter_prewarm_stream('), true);
  assert.equal(proxyRs.includes('eq_ignore_ascii_case("bytes=")'), true);
  assert.equal(proxyRs.includes('req_headers.contains_key("if-range")'), true);
  assert.equal(proxyRs.includes('let patch_fflags = is_settings_req && ff_state.enabled;'), true);
  assert.equal(proxyRs.includes('!allow_roblox_auth && (lower == "cookie" || lower == "authorization")'), true);

  // BCS Quick Join never launches a random RIVALS server without a jobId and preserves sub-place IDs
  const bcsRs = fs.readFileSync(path.join(root, 'src-tauri/src/bcs.rs'), 'utf8');
  const serversRs = fs.readFileSync(path.join(root, 'src-tauri/src/servers.rs'), 'utf8');
  assert.equal(serversRs.includes('pub fn build_rivals_uri_for_place('), true);
  assert.equal(bcsRs.includes('let Some(job) = clean_job else {'), true);
  assert.equal(bcsRs.includes('fn parse_protocol_param('), true);
  assert.equal(
    classifyRobloxPresence({
      userPresenceType: 2,
      placeId: 9988776655,
      rootPlaceId: RIVALS_PLACE_ID_NUM,
      gameId: 'subplace-job-123',
    }).placeId,
    '9988776655',
  );

  // build.bat runs single-pass release compilation at below-normal priority with bounded jobs
  assert.equal(buildBat.includes('CARGO_BUILD_JOBS'), true);
  assert.equal(buildBat.includes('/belownormal'), true);
});

test('CA-less Env Proxy (127.0.0.1:58443) and TLS splice replace hosts/cacert MITM on Windows', () => {
  const root = process.cwd();
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const envProxyRs = fs.readFileSync(path.join(root, 'src-tauri/src/env_proxy.rs'), 'utf8');
  const spliceModRs = fs.readFileSync(path.join(root, 'src-tauri/src/tls_splice/mod.rs'), 'utf8');
  const keyscanRs = fs.readFileSync(path.join(root, 'src-tauri/src/tls_splice/keyscan.rs'), 'utf8');
  const relayRs = fs.readFileSync(path.join(root, 'src-tauri/src/tls_splice/relay.rs'), 'utf8');
  const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');

  // Dependencies for clean-room TLS splice + Windows memory/TCP scanning
  assert.equal(cargoToml.includes('ring = "0.17"'), true);
  assert.equal(cargoToml.includes('windows-sys = { version = "0.59"'), true);

  // lib.rs starts CA-less Env Proxy and NEVER enables hosts redirect or patches cacert.pem
  assert.equal(libRs.includes('mod env_proxy;'), true);
  assert.equal(libRs.includes('mod tls_splice;'), true);
  assert.equal(libRs.includes('bind_and_run_env_proxy('), true);
  assert.equal(libRs.includes('cache::enable_hosts_redirect_for_ip('), false);
  assert.equal(libRs.includes('cache::patch_roblox_cacert('), false);
  assert.equal(libRs.includes('cache::restore_roblox_cacert('), true);
  assert.equal(libRs.includes('cache::disable_hosts_redirect_direct_only();'), true);

  // Env Proxy listens on 58443, sets proxy env vars, and falls back to copy_bidirectional
  assert.equal(envProxyRs.includes('DEFAULT_ENV_PROXY_PORT: u16 = 58443'), true);
  assert.equal(envProxyRs.includes('HTTP_PROXY'), true);
  assert.equal(envProxyRs.includes('HTTPS_PROXY'), true);
  assert.equal(envProxyRs.includes('ALL_PROXY'), true);
  assert.equal(envProxyRs.includes('FLINT_PROXY_RELAUNCHED'), true);
  assert.equal(envProxyRs.includes('copy_bidirectional'), true);
  assert.equal(envProxyRs.includes('PRI * HTTP/2.0'), true);
  assert.equal(envProxyRs.includes('Waker::noop()'), false);

  // TLS 1.3 + 1.2 crypto, OpenSSL 3.5 Windows x64 offsets, and graceful passthrough fallback
  assert.equal(spliceModRs.includes('pub struct Tls13Cipher'), true);
  assert.equal(spliceModRs.includes('pub struct Tls12Cipher'), true);
  assert.equal(spliceModRs.includes('hkdf_expand_label'), true);
  assert.equal(spliceModRs.includes('tls12_prf'), true);
  assert.equal(keyscanRs.includes('client_random: 0x184'), true);
  assert.equal(keyscanRs.includes('client_traffic: 0x774'), true);
  assert.equal(keyscanRs.includes('server_traffic: 0x7B4'), true);
  assert.equal(keyscanRs.includes('sessions: [0x8F8, 0x900]'), true);
  assert.equal(keyscanRs.includes('ReadProcessMemory'), true);
  assert.equal(keyscanRs.includes('GetExtendedTcpTable'), true);
  assert.equal(keyscanRs.includes('STILL_ACTIVE as u32'), true);
  assert.equal(relayRs.includes('passthrough_bidirectional'), true);
  assert.equal(relayRs.includes('KeyUpdate'), true);

  // Hybrid reliability: Env Proxy bind NEVER disables rbx-storage.db patching
  const proxyRs = fs.readFileSync(path.join(root, 'src-tauri/src/proxy.rs'), 'utf8');
  const formatRs = fs.readFileSync(path.join(root, 'src-tauri/src/rbx_cache/format.rs'), 'utf8');
  assert.equal(proxyRs.includes('pub splice_verified: AtomicBool'), true);
  assert.equal(proxyRs.includes('pub logged_connect: AtomicBool'), true);
  assert.equal(envProxyRs.includes('!should_splice || !initial_tail.is_empty()'), true);
  assert.equal(envProxyRs.includes('state.splice_verified.swap(true, Ordering::AcqRel)'), true);
  assert.equal(envProxyRs.includes('state.logged_connect.swap(true, Ordering::AcqRel)'), true);
  assert.equal(envProxyRs.includes('leaving running untouched'), true);
  assert.equal(libRs.includes('let proxy_armed = proxy_port > 0 && state.proxy_state.splice_verified.load(Ordering::Acquire);'), true);
  assert.equal(libRs.includes('let proxy_armed = proxy_port > 0;'), false);
  assert.equal(keyscanRs.includes('OpenProcess/EnumProcessModules failed'), true);
  assert.equal(formatRs.includes('b"fLaC"'), true);
  assert.equal(formatRs.includes('"flac"'), true);
});
