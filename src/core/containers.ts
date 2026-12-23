// Path: src/core/containers.ts
// Opening chests and barrels and moving exact item stacks in and out, checked
// (Phase 3): opening has a time limit, every transfer is paced (servers like
// Paper kick players who click windows too fast) and recounted afterwards, so
// "stored 12 coal" means 12 coal really left the inventory.

import type { Block } from "prismarine-block";
import type { Item } from "prismarine-item";
import type { Furnace } from "mineflayer";
import { bot } from "./body";
import { guarded } from "./guard";
import { paceClicks } from "./pace";
import { beginUse, waitTurn } from "./leases";
import { currentSignal } from "./commandContext";
import { syncInventory, withinReach } from "./primitives";
import { fail, ok, wasStopped, type ActionResult } from "./result";

/** An open chest or barrel. */
export type OpenContainer = {
  /** What's inside the container (not the bot's own inventory). */
  containerItems(): Item[];
  /** Container slots (27 for a chest, 54 for a double chest). */
  inventoryStart: number;
  close(): Promise<void> | void;
  /** Moves `count` of this exact item (same NBT: durability, enchantments) into the container. */
  deposit(itemType: number, metadata: number | null, count: number | null, nbt?: unknown): Promise<void>;
  /** Moves `count` of this exact item from the container to the bot. */
  withdraw(itemType: number, metadata: number | null, count: number | null, nbt?: unknown): Promise<void>;
  /** The bot's own items as this window shows them (mineflayer's bot.inventory catches up only when it closes). */
  items?(): Item[];
};

/**
 * How many of `name` the bot carries while `open` is open. mineflayer moves
 * items in the window's copy of the inventory and copies it back to
 * bot.inventory on close: counting bot.inventory said every deposit "didn't
 * go in" when it had.
 */
function carriedWhileOpen(open: Pick<OpenContainer, "items">, name: string): number {
  const items = typeof open.items === "function" ? open.items() : bot.inventory.items();
  return items.filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
}

/** Blocks the bot uses for storage. */
export const STORAGE_BLOCKS = new Set(["chest", "trapped_chest", "barrel"]);

const OPEN_TIMEOUT_MS = 5_000;
const TRANSFER_TIMEOUT_MS = 5_000;
const CONFIRM_MS = 1_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));


async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/**
 * A window's opening, with a time limit. One that comes after the wait was
 * given up (its task stopped) is closed as it comes: left open, the next
 * thing done found it (an iron pickaxe crafted "at" a double chest).
 */
function openedOrClosed<W>(label: string, open: () => Promise<W>): Promise<ActionResult<W>> {
  let givenUp = false;
  return guarded(
    label,
    async () => {
      const window = await open();
      if (givenUp) closeWindow(window as { id?: number });
      return window;
    },
    {
      timeoutMs: OPEN_TIMEOUT_MS,
      onStop: () => {
        givenUp = true;
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
      },
    }
  );
}

/** Opens a chest or barrel within reach, with a time limit. */
async function openStorageNow(block: Block): Promise<ActionResult<OpenContainer>> {
  if (!STORAGE_BLOCKS.has(block.name)) return fail("not_found", `${block.name} is not a chest or barrel`);
  if (!withinReach(block.position)) return fail("out_of_reach", `${block.name} at ${block.position}`);
  await paceClicks();
  return openedOrClosed(`opening the ${block.name}`, async () => (await bot.openContainer(block)) as unknown as OpenContainer);
}

/** Closes an open container (never throws). */
export async function closeStorage(open: OpenContainer): Promise<void> {
  // Closing twice copies the old window's bag over any changes since the fight.
  if (!Object.is(bot.currentWindow, open)) return;
  try {
    await open.close();
  } catch (error) {
    console.log(`Closing the container failed: ${(error as Error).message}`);
  }
}

/** Free container slots (empty ones; partly filled stacks are extra room). */
export function freeContainerSlots(open: OpenContainer): number {
  return open.inventoryStart - open.containerItems().length;
}

/** How many of `item` still fit in the container (empty slots plus room in matching stacks). */
export function roomInContainer(open: OpenContainer, item: { type: number; stackSize: number }): number {
  const inStacks = open
    .containerItems()
    .filter((i) => i.type === item.type)
    .reduce((n, i) => n + Math.max(0, i.stackSize - i.count), 0);
  return freeContainerSlots(open) * item.stackSize + inStacks;
}

/** Mineflayer sends clicks to the current window, or to the bag if a reflex closed the chest. */
async function transferStack(open: OpenContainer, label: string, move: () => Promise<void>): Promise<ActionResult> {
  await paceClicks();
  if (!Object.is(bot.currentWindow, open)) return fail("interrupted", "the container closed before the transfer");
  const done = await guarded(label, move, { timeoutMs: TRANSFER_TIMEOUT_MS });
  if (wasStopped(done)) return done;
  if (!Object.is(bot.currentWindow, open)) return fail("interrupted", "the container closed during the transfer");
  if (!done.ok) return done;
  await syncInventory(open);
  return Object.is(bot.currentWindow, open) ? ok() : fail("interrupted", "the container closed before the recount");
}

/** Puts `count` of the exact stack `item` (from the bot's inventory) in the container, and recounts. */
async function depositIntoNow(open: OpenContainer, item: Item, count: number): Promise<ActionResult<number>> {
  const n = Math.min(count, item.count);
  if (roomInContainer(open, item) < n) return fail("full", "the chest is full");
  const before = carriedWhileOpen(open, item.name);
  const done = await transferStack(open, `storing ${item.name}`, () => open.deposit(item.type, null, n, item.nbt ?? undefined));
  if (!done.ok) return done;
  if (!(await until(() => carriedWhileOpen(open, item.name) <= before - n, CONFIRM_MS))) {
    const moved = before - carriedWhileOpen(open, item.name);
    return moved > 0 ? ok(moved) : fail("refused", `the ${item.name} didn't go in`);
  }
  return ok(n);
}

/** Takes `count` of the exact stack `item` (from the container) into the bot's inventory, and recounts. */
async function withdrawFromNow(open: OpenContainer, item: Item, count: number): Promise<ActionResult<number>> {
  const n = Math.min(count, item.count);
  // Mineflayer requires a free slot even for a stack it could top up.
  const slots = bot.inventory.emptySlotCount();
  if (slots === 0) return fail("full", "my inventory is full");
  const room =
    slots * item.stackSize +
    bot.inventory.items().filter((i) => i.type === item.type).reduce((r, i) => r + Math.max(0, i.stackSize - i.count), 0);
  const take = Math.min(n, room);
  const before = carriedWhileOpen(open, item.name);
  const done = await transferStack(open, `taking ${item.name}`, () => open.withdraw(item.type, null, take, item.nbt ?? undefined));
  if (!done.ok) return done;
  if (!(await until(() => carriedWhileOpen(open, item.name) >= before + take, CONFIRM_MS))) {
    const moved = carriedWhileOpen(open, item.name) - before;
    return moved > 0 ? ok(moved) : fail("refused", `the ${item.name} didn't come out`);
  }
  return ok(take);
}

// --- Furnaces and other windows ------------------------------------------------

/** An open furnace window (mineflayer's Furnace). */
export type OpenFurnace = Furnace;

/** Opens a furnace (or smoker, blast furnace) within reach, with a time limit. */
async function openFurnaceAtNow(block: Block): Promise<ActionResult<OpenFurnace>> {
  if (!withinReach(block.position)) return fail("out_of_reach", `${block.name} at ${block.position}`);
  await paceClicks();
  return openedOrClosed(`opening the ${block.name}`, () => bot.openFurnace(block));
}

/**
 * Enchants `item` at the enchanting table `block`, with lapis from its bag:
 * the strongest of the table's three offers its experience level pays for
 * (`least`: none weaker than that). What the table offered and what it took,
 * or a failure; the item and the lapis come back to its bag either way.
 */
export async function enchantAt(block: Block, item: Item, least: number): Promise<ActionResult<{ level: number }>> {
  const signal = currentSignal();
  for (const r of ["window", "hands"] as const) {
    if (!(await waitTurn(r, () => Boolean(signal?.aborted), undefined, signal))) return fail("aborted", "stopped while waiting for my turn");
  }
  const ends = [beginUse("window"), beginUse("hands")];
  try {
    if (!withinReach(block.position)) return fail("out_of_reach", `${block.name} at ${block.position}`);
    const lapis = bot.inventory.items().find((i) => i.name === "lapis_lazuli" && i.count >= 3);
    if (!lapis) return fail("missing_items", "not 3 lapis lazuli in one stack", "lapis_lazuli");
    await paceClicks();
    const opened = await openedOrClosed("opening the enchanting table", () => bot.openEnchantmentTable(block));
    if (!opened.ok) return opened;
    const table = opened.value;
    try {
      // Mineflayer clicks the supplied slot in the open window. The bag
      // starts after the table's two inputs there, including for hotbar items.
      const offset = table.inventoryStart - bot.inventory.inventoryStart;
      const target = table.slots[item.slot + offset];
      const stack = table.slots[lapis.slot + offset];
      if (target?.type !== item.type || target.enchants.length || stack?.type !== lapis.type || stack.count < 3) {
        return fail("refused", "my gear or lapis moved before I could put it on the table");
      }
      const put = await windowStep("putting it on the table", () => table.putTargetItem(target));
      if (!put.ok) return put;
      const lapisIn = await windowStep("putting the lapis in", () => table.putLapis(stack));
      if (!lapisIn.ok) return lapisIn;
      await syncInventory(table);
      const tableLapis = table.slots[1];
      if (table.slots[0]?.type !== item.type || tableLapis?.type !== lapis.type || tableLapis.count < 3) {
        return fail("refused", "the table didn't take the gear and lapis");
      }
      // The offers come a moment after: all three known (or none at all for an item that can't be)
      const known = (): boolean => table.enchantments.length === 3 && table.enchantments.every((e) => e.level >= 0);
      const ready = known() ? ok(undefined) : await guarded("waiting for the table's offers", () => new Promise<void>((resolve) => table.once("ready", resolve)), { timeoutMs: TRANSFER_TIMEOUT_MS });
      const level = bot.experience?.level ?? 0;
      const offers = table.enchantments.map((e, i) => ({ i, level: e.level })).filter((o) => o.level > 0 && o.level <= level && o.level >= least);
      const best = offers.sort((a, b) => b.level - a.level)[0];
      if (!ready.ok || !best) {
        await windowStep("taking it back", () => table.takeTargetItem());
        return fail("refused", ready.ok ? `the table offers ${table.enchantments.map((e) => e.level).join(", ")} and I'm at level ${level}` : "the table made no offers");
      }
      const done = await windowStep("enchanting it", () => table.enchant(best.i));
      const taken = await windowStep("taking it back", () => table.takeTargetItem());
      if (!done.ok) return done;
      if (!taken.ok) return taken;
      if (taken.value.type !== item.type || !taken.value.enchants.length) return fail("refused", "the piece came back without its enchantment");
      return ok({ level: best.level });
    } finally {
      closeWindow(opened.value);
      await syncInventory();
    }
  } finally {
    for (const end of ends) end();
  }
}

/**
 * One click-step in an open window (put fuel in, take the output...), paced
 * and with a time limit, so a server that never answers can't hang the bot.
 */
export async function windowStep<T>(label: string, step: () => Promise<T>): Promise<ActionResult<T>> {
  await paceClicks();
  return guarded(label, step, { timeoutMs: TRANSFER_TIMEOUT_MS });
}

/** Shift clicking can change the source stack's count as it fills other stacks.
 * Count what reached the bag in the open window, even when only part fit. */
export async function takeFromFurnace(window: Furnace, slot: "input" | "fuel" | "output", label: string) {
  const read = () => window[`${slot}Item` as const]();
  const expected = read()?.type;
  if (expected === undefined) return null;
  const result = await windowStep(label, async () => {
    if (!Object.is(bot.currentWindow, window)) return null;
    const stack = read();
    if (stack?.type !== expected) return null;
    const { name, type, count, metadata, nbt } = stack;
    const { inventoryStart: start, inventoryEnd: end } = window;
    // With no room at all, putAway would drop the stack on the ground.
    if (window.firstEmptySlotRange(start, end) === null && !window.findItemRange(start, end, type, metadata, true, nbt)) return null;
    const before = carriedWhileOpen(window, name);
    if (slot === "output") await window.takeOutput();
    else if (slot === "input") await window.takeInput();
    else await window.takeFuel();
    if (!Object.is(bot.currentWindow, window)) return null;
    const moved = Math.min(count, carriedWhileOpen(window, name) - before);
    return moved > 0 ? { name, type, count: moved } : null;
  });
  return result.ok ? result.value : null;
}

/** Closes any open window (never throws). By its own `close`, when it has one: that also takes down what a furnace's window listens with. */
export function closeWindow(window: { id?: number } | null | undefined): void {
  try {
    const close = (window as { close?: () => unknown } | null | undefined)?.close;
    if (typeof close === "function") close();
    else if (window) bot.closeWindow(window as never);
  } catch (error) {
    console.log(`Closing the window failed: ${(error as Error).message}`);
  }
}

/** openStorage, waiting its turn while a reflex or a borrower has the body (core/leases). */
export async function openStorage(block: Block): Promise<ActionResult<OpenContainer>> {
  const signal = currentSignal();
  for (const r of ["window", "hands"] as const) {
    if (!(await waitTurn(r, () => Boolean(signal?.aborted), undefined, signal))) return fail("aborted", "stopped while waiting for my turn");
  }
  const ends = [beginUse("window"), beginUse("hands")];
  try {
    return await openStorageNow(block);
  } finally {
    for (const end of ends) end();
  }
}

/** depositInto, waiting its turn while a reflex or a borrower has the body (core/leases). */
export async function depositInto(open: OpenContainer, item: Item, count: number): Promise<ActionResult<number>> {
  const signal = currentSignal();
  for (const r of ["window", "hands"] as const) {
    if (!(await waitTurn(r, () => Boolean(signal?.aborted), undefined, signal))) return fail("aborted", "stopped while waiting for my turn");
  }
  const ends = [beginUse("window"), beginUse("hands")];
  try {
    return await depositIntoNow(open, item, count);
  } finally {
    for (const end of ends) end();
  }
}

/** withdrawFrom, waiting its turn while a reflex or a borrower has the body (core/leases). */
export async function withdrawFrom(open: OpenContainer, item: Item, count: number): Promise<ActionResult<number>> {
  const signal = currentSignal();
  for (const r of ["window", "hands"] as const) {
    if (!(await waitTurn(r, () => Boolean(signal?.aborted), undefined, signal))) return fail("aborted", "stopped while waiting for my turn");
  }
  const ends = [beginUse("window"), beginUse("hands")];
  try {
    return await withdrawFromNow(open, item, count);
  } finally {
    for (const end of ends) end();
  }
}

/** openFurnaceAt, waiting its turn while a reflex or a borrower has the body (core/leases). */
export async function openFurnaceAt(block: Block): Promise<ActionResult<OpenFurnace>> {
  const signal = currentSignal();
  for (const r of ["window", "hands"] as const) {
    if (!(await waitTurn(r, () => Boolean(signal?.aborted), undefined, signal))) return fail("aborted", "stopped while waiting for my turn");
  }
  const ends = [beginUse("window"), beginUse("hands")];
  try {
    return await openFurnaceAtNow(block);
  } finally {
    for (const end of ends) end();
  }
}
