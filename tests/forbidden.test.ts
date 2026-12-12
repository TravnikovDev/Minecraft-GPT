// A guessed keep-out runs out, so a house waits for it instead of doing without the pieces in it
import "./setup";
import { expect, test } from "bun:test";
import { clearForbiddenAt, guessedKeepOutIn, markForbidden } from "../src/core/forbidden";
import { useFakeBot } from "./fakeBody";

test("a guessed keep-out reaching into a house's box holds it; the owner's own doesn't", async () => {
  useFakeBot({ game: { dimension: "overworld" } });
  const min = { x: 176, y: 95, z: -19 };
  const max = { x: 186, y: 101, z: -7 };
  await markForbidden({ x: 180, y: 95, z: -22 }, 4, "guess", "server", 60_000);
  expect(guessedKeepOutIn(min, max)).toBe(true);
  expect(guessedKeepOutIn({ x: 300, y: 95, z: -19 }, { x: 310, y: 101, z: -7 })).toBe(false);
  await clearForbiddenAt({ x: 180, y: 95, z: -22 });
  await markForbidden({ x: 180, y: 95, z: -19 }, 4, "keep out of here");
  expect(guessedKeepOutIn(min, max)).toBe(false);
  await clearForbiddenAt({ x: 180, y: 95, z: -19 });
});
