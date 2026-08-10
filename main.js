import {
    world,
    system,
    BlockVolume,
    CommandPermissionLevel,
    CustomCommandParamType,
    CustomCommandStatus,
} from "@minecraft/server";

/**
 * Simple World Edit
 * Stable @minecraft/server API (v2.8.0)
 *
 * Commands:
 *   /swe:copy <from: Location> <to: Location>
 *   /swe:paste [at: Location]
 *   /swe:set <from: Location> <to: Location> <block: BlockType>
 *   /swe:replace <from: Location> <to: Location> <find: BlockType> <replace: BlockType>
 */

const CHUNK_SIZE = 16;
const BLOCKS_PER_ACTIONBAR_UPDATE = 400;

// dimension.fillBlocks() (used by /swe:set and /swe:replace) enforces a hard
// engine cap of 32768 blocks per call - "Too many blocks in the specified
// area". A full-height 16x16 chunk column can easily contain 90k+ blocks
// (16 * 16 * world height), so fills additionally need to be sliced along Y
// to stay under that cap. The 0.75 factor leaves headroom below the exact
// theoretical max in case the engine counts slightly differently.
const MAX_FILL_VOLUME = 32768;
const FILL_SLICE_HEIGHT = Math.floor((MAX_FILL_VOLUME / (CHUNK_SIZE * CHUNK_SIZE)) * 0.75); // 96

/** playerId -> { sizeX, sizeY, sizeZ, blocks: [{dx, dy, dz, permutation}] } */
const clipboards = new Map();

let tickingAreaCounter = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setActionbar(player, text) {
    try {
        player.onScreenDisplay.setActionBar(text);
    } catch {
        // player may have left, ignore
    }
}

function floorVec(v) {
    return { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) };
}

function orderMinMax(a, b) {
    return {
        min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
        max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
    };
}

/**
 * Splits a min/max block region into 16x16 chunk-column sub-regions (full Y
 * range of the given bounds). Processing one column at a time means we only
 * ever need a small ticking area loaded, so arbitrarily large regions can be
 * copied/pasted/filled without hitting the ticking-area chunk cap or reading
 * garbage data from unloaded chunks.
 */
function getChunkColumns(min, max) {
    const columns = [];
    const startCx = Math.floor(min.x / CHUNK_SIZE);
    const endCx = Math.floor(max.x / CHUNK_SIZE);
    const startCz = Math.floor(min.z / CHUNK_SIZE);
    const endCz = Math.floor(max.z / CHUNK_SIZE);

    for (let cx = startCx; cx <= endCx; cx++) {
        for (let cz = startCz; cz <= endCz; cz++) {
            columns.push({
                min: {
                    x: Math.max(min.x, cx * CHUNK_SIZE),
                    y: min.y,
                    z: Math.max(min.z, cz * CHUNK_SIZE),
                },
                max: {
                    x: Math.min(max.x, cx * CHUNK_SIZE + CHUNK_SIZE - 1),
                    y: max.y,
                    z: Math.min(max.z, cz * CHUNK_SIZE + CHUNK_SIZE - 1),
                },
            });
        }
    }
    return columns;
}

/**
 * Splits a min/max Y range into slices no taller than FILL_SLICE_HEIGHT.
 * Combined with a 16x16 chunk column (see getChunkColumns), this keeps every
 * individual fillBlocks() call under the engine's 32768-block fill limit, so
 * /swe:set and /swe:replace no longer error out ("too much to handle") on
 * tall regions or ones that add up to more than ~32k blocks.
 */
function getFillSlices(minY, maxY) {
    const slices = [];
    for (let y = minY; y <= maxY; y += FILL_SLICE_HEIGHT) {
        slices.push({ minY: y, maxY: Math.min(maxY, y + FILL_SLICE_HEIGHT - 1) });
    }
    return slices;
}

/**
 * Forces the given block region to load & tick for the duration of `fn`,
 * then releases it again. This is what lets us safely touch blocks that
 * aren't currently loaded around any player.
 */
async function withLoadedArea(dimension, min, max, fn) {
    const id = `swe_${tickingAreaCounter++}`;
    if (world.tickingAreaManager.hasTickingArea(id)) {
        world.tickingAreaManager.removeTickingArea(id);
    }
    await world.tickingAreaManager.createTickingArea(id, { dimension, from: min, to: max });
    try {
        await fn();
    } finally {
        world.tickingAreaManager.removeTickingArea(id);
    }
}

/** Runs a generator through system.runJob and resolves once it's fully drained. */
function runJob(generatorFn) {
    return new Promise((resolve) => {
        system.runJob(
            (function* () {
                yield* generatorFn();
                resolve();
            })()
        );
    });
}

// ---------------------------------------------------------------------------
// /swe:copy
// ---------------------------------------------------------------------------

function copyCommand(origin, from, to) {
    const player = origin.sourceEntity;
    if (!player) return { status: CustomCommandStatus.Failure, message: "This command must be run by a player." };

    const dimension = player.dimension;
    const originPos = floorVec(from);
    const { min, max } = orderMinMax(originPos, floorVec(to));
    const sizeX = max.x - min.x + 1;
    const sizeY = max.y - min.y + 1;
    const sizeZ = max.z - min.z + 1;
    const totalBlocks = sizeX * sizeY * sizeZ;
    const columns = getChunkColumns(min, max);

    system.run(async () => {
        try {
            const blocks = [];
            let processed = 0;
            setActionbar(player, "§eCopy: 0%");

            for (const col of columns) {
                await withLoadedArea(dimension, col.min, col.max, async () => {
                    await runJob(function* () {
                        for (let x = col.min.x; x <= col.max.x; x++) {
                            for (let z = col.min.z; z <= col.max.z; z++) {
                                for (let y = col.min.y; y <= col.max.y; y++) {
                                    const block = dimension.getBlock({ x, y, z });
                                    if (block) {
                                        blocks.push({
                                            // Offsets are relative to the exact position typed as
                                            // <from>, so pasting later reproduces the same
                                            // relative layout anchored on that corner - not
                                            // whichever corner happens to be the numeric min.
                                            dx: x - originPos.x,
                                            dy: y - originPos.y,
                                            dz: z - originPos.z,
                                            permutation: block.permutation,
                                        });
                                    }
                                    processed++;
                                    if (processed % BLOCKS_PER_ACTIONBAR_UPDATE === 0) {
                                        const pct = Math.floor((processed / totalBlocks) * 100);
                                        setActionbar(player, `§eCopy: ${pct}%`);
                                    }
                                    yield;
                                }
                            }
                        }
                    });
                });
            }

            clipboards.set(player.id, {
                minOffset: { x: min.x - originPos.x, y: min.y - originPos.y, z: min.z - originPos.z },
                maxOffset: { x: max.x - originPos.x, y: max.y - originPos.y, z: max.z - originPos.z },
                blocks,
            });
            setActionbar(player, "§aCompleted");
            player.sendMessage(`§aCopied §f${blocks.length}§a blocks §7(${sizeX}x${sizeY}x${sizeZ})§a.`);
        } catch (e) {
            setActionbar(player, "§cFailed");
            player.sendMessage(`§cCopy failed: ${e}`);
        }
    });

    return { status: CustomCommandStatus.Success, message: `Copying ${totalBlocks} blocks...` };
}

// ---------------------------------------------------------------------------
// /swe:paste
// ---------------------------------------------------------------------------

function pasteCommand(origin, at) {
    const player = origin.sourceEntity;
    if (!player) return { status: CustomCommandStatus.Failure, message: "This command must be run by a player." };

    const clip = clipboards.get(player.id);
    if (!clip) return { status: CustomCommandStatus.Failure, message: "Nothing copied yet. Use /swe:copy first." };

    const dimension = player.dimension;
    const base = floorVec(at ?? player.location);
    const min = { x: base.x + clip.minOffset.x, y: base.y + clip.minOffset.y, z: base.z + clip.minOffset.z };
    const max = { x: base.x + clip.maxOffset.x, y: base.y + clip.maxOffset.y, z: base.z + clip.maxOffset.z };
    const total = clip.blocks.length;

    // Bucket the clipboard blocks by which chunk column they'll land in so
    // each column is only scanned once.
    const buckets = new Map();
    for (const b of clip.blocks) {
        const cx = Math.floor((base.x + b.dx) / CHUNK_SIZE);
        const cz = Math.floor((base.z + b.dz) / CHUNK_SIZE);
        const key = `${cx},${cz}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(b);
    }
    const columns = getChunkColumns(min, max);

    system.run(async () => {
        try {
            let processed = 0;
            setActionbar(player, "§ePaste: 0%");

            for (const col of columns) {
                const cx = Math.floor(col.min.x / CHUNK_SIZE);
                const cz = Math.floor(col.min.z / CHUNK_SIZE);
                const bucket = buckets.get(`${cx},${cz}`);
                if (!bucket || bucket.length === 0) continue;

                await withLoadedArea(dimension, col.min, col.max, async () => {
                    await runJob(function* () {
                        for (const b of bucket) {
                            const loc = { x: base.x + b.dx, y: base.y + b.dy, z: base.z + b.dz };
                            dimension.setBlockPermutation(loc, b.permutation);
                            processed++;
                            if (processed % BLOCKS_PER_ACTIONBAR_UPDATE === 0) {
                                const pct = Math.floor((processed / total) * 100);
                                setActionbar(player, `§ePaste: ${pct}%`);
                            }
                            yield;
                        }
                    });
                });
            }

            setActionbar(player, "§aCompleted");
            player.sendMessage(`§aPasted §f${total}§a blocks.`);
        } catch (e) {
            setActionbar(player, "§cFailed");
            player.sendMessage(`§cPaste failed: ${e}`);
        }
    });

    return { status: CustomCommandStatus.Success, message: `Pasting ${total} blocks...` };
}

// ---------------------------------------------------------------------------
// /swe:set
// ---------------------------------------------------------------------------

function setBlockCommand(origin, from, to, block) {
    const player = origin.sourceEntity;
    if (!player) return { status: CustomCommandStatus.Failure, message: "This command must be run by a player." };

    const dimension = player.dimension;
    const { min, max } = orderMinMax(floorVec(from), floorVec(to));
    const columns = getChunkColumns(min, max);
    const totalCols = columns.length;

    system.run(async () => {
        try {
            let done = 0;
            setActionbar(player, "§eSet: 0%");

            for (const col of columns) {
                await withLoadedArea(dimension, col.min, col.max, async () => {
                    for (const slice of getFillSlices(col.min.y, col.max.y)) {
                        const volume = new BlockVolume(
                            { x: col.min.x, y: slice.minY, z: col.min.z },
                            { x: col.max.x, y: slice.maxY, z: col.max.z }
                        );
                        dimension.fillBlocks(volume, block);
                    }
                });
                done++;
                const pct = Math.floor((done / totalCols) * 100);
                setActionbar(player, `§eSet: ${pct}%`);
            }

            setActionbar(player, "§aCompleted");
            player.sendMessage(`§aFilled the area with §f${block.id}§a.`);
        } catch (e) {
            setActionbar(player, "§cFailed");
            player.sendMessage(`§cSet failed: ${e}`);
        }
    });

    return { status: CustomCommandStatus.Success, message: "Filling area..." };
}

// ---------------------------------------------------------------------------
// /swe:replace
// ---------------------------------------------------------------------------

function replaceCommand(origin, from, to, find, replace) {
    const player = origin.sourceEntity;
    if (!player) return { status: CustomCommandStatus.Failure, message: "This command must be run by a player." };

    const dimension = player.dimension;
    const { min, max } = orderMinMax(floorVec(from), floorVec(to));
    const columns = getChunkColumns(min, max);
    const totalCols = columns.length;

    system.run(async () => {
        try {
            let done = 0;
            setActionbar(player, "§eReplace: 0%");

            for (const col of columns) {
                await withLoadedArea(dimension, col.min, col.max, async () => {
                    for (const slice of getFillSlices(col.min.y, col.max.y)) {
                        const volume = new BlockVolume(
                            { x: col.min.x, y: slice.minY, z: col.min.z },
                            { x: col.max.x, y: slice.maxY, z: col.max.z }
                        );
                        dimension.fillBlocks(volume, replace, { blockFilter: { includeTypes: [find.id] } });
                    }
                });
                done++;
                const pct = Math.floor((done / totalCols) * 100);
                setActionbar(player, `§eReplace: ${pct}%`);
            }

            setActionbar(player, "§aCompleted");
            player.sendMessage(`§aReplaced §f${find.id}§a with §f${replace.id}§a.`);
        } catch (e) {
            setActionbar(player, "§cFailed");
            player.sendMessage(`§cReplace failed: ${e}`);
        }
    });

    return { status: CustomCommandStatus.Success, message: "Replacing blocks..." };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

system.beforeEvents.startup.subscribe((init) => {
    const registry = init.customCommandRegistry;

    registry.registerCommand(
        {
            name: "swe:copy",
            description: "Copies every block in the given area into the clipboard.",
            permissionLevel: CommandPermissionLevel.GameDirectors,
            mandatoryParameters: [
                { type: CustomCommandParamType.Location, name: "from" },
                { type: CustomCommandParamType.Location, name: "to" },
            ],
        },
        copyCommand
    );

    registry.registerCommand(
        {
            name: "swe:paste",
            description: "Pastes the last copied area at your current position, or at a given location.",
            permissionLevel: CommandPermissionLevel.GameDirectors,
            optionalParameters: [{ type: CustomCommandParamType.Location, name: "at" }],
        },
        pasteCommand
    );

    registry.registerCommand(
        {
            name: "swe:set",
            description: "Fills the given area with a block type.",
            permissionLevel: CommandPermissionLevel.GameDirectors,
            mandatoryParameters: [
                { type: CustomCommandParamType.Location, name: "from" },
                { type: CustomCommandParamType.Location, name: "to" },
                { type: CustomCommandParamType.BlockType, name: "block" },
            ],
        },
        setBlockCommand
    );

    registry.registerCommand(
        {
            name: "swe:replace",
            description: "Replaces one block type with another within the given area.",
            permissionLevel: CommandPermissionLevel.GameDirectors,
            mandatoryParameters: [
                { type: CustomCommandParamType.Location, name: "from" },
                { type: CustomCommandParamType.Location, name: "to" },
                { type: CustomCommandParamType.BlockType, name: "find" },
                { type: CustomCommandParamType.BlockType, name: "replace" },
            ],
        },
        replaceCommand
    );
});
