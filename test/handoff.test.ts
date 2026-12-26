import { expect, test } from "vitest";
import { Handoff } from "../server/handoff.ts";

test("最初の一言は1度だけ渡す", () => {
  const h = new Handoff();
  expect(h.take()).toBeNull();
  h.leave(" 恵比寿で8000万円まで ");
  expect(h.take()).toBe("恵比寿で8000万円まで");
  expect(h.take()).toBeNull();
});

test("条件なしの起動は空文字で伝える", () => {
  const h = new Handoff();
  h.leave("");
  expect(h.take()).toBe("");
});

test("期限を過ぎた一言は渡さない", () => {
  const h = new Handoff(1000);
  h.leave("恵比寿", 0);
  expect(h.take(1001)).toBeNull();
});
