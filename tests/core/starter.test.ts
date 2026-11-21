/** The starter check behind `watch` and `wait`: only a positively exited or re-parented starter counts. */
import { expect, test } from "bun:test";
import { starterWatch } from "../../src/core/starter.js";

const scripted = (...ppids: number[]) => { let i = 0; return () => ppids[Math.min(i++, ppids.length - 1)]!; };

test("a live parent is not gone; its exit is named", () => {
  let dead = false;
  const gone = starterWatch(() => 4242, (pid) => pid === 4242 && dead);
  expect(gone()).toBeNull();
  dead = true;
  expect(gone()).toBe("the process that started it (PID 4242) exited");
});

test("being re-parented counts as the parent having exited", () => {
  const gone = starterWatch(scripted(4242, 4242, 1), () => false);
  expect(gone()).toBeNull();
  expect(gone()).toBe("the process that started it (PID 4242) exited");
});

test("an unreadable or reused parent keeps the command running", () => {
  // isPositivelyDead answers false for EPERM, other errors and a PID now held by another process.
  const gone = starterWatch(() => 4242, () => false);
  for (let i = 0; i < 3; i++) expect(gone()).toBeNull();
});

test("a parent already gone when the CLI loads is gone at the first check", () => {
  expect(starterWatch(() => 4242, () => true)()).toBe("the process that started it (PID 4242) exited");
});

test("a command started by init, or with no known parent, is never stopped this way", () => {
  expect(starterWatch(() => 1, () => true)()).toBeNull();
  expect(starterWatch(scripted(1, 7), () => true)()).toBeNull();
  expect(starterWatch(() => 0, () => true)()).toBeNull();
});
