import { expect, it } from "vitest";
import { authorizeTool, clientAccess } from "../access";

it("separates mirror authentication from read and write grants", () => {
  const token = "a-separate-client-key";
  expect(clientAccess("extension-key")).toBe("off");
  expect(() => clientAccess(token, token)).toThrow("separate");
  expect(clientAccess("extension-key", token)).toBe("read");
  expect(() => authorizeTool("list_tags", "off")).toThrow();
  expect(() => authorizeTool("list_tags", "read")).not.toThrow();
  expect(() => authorizeTool("restore_trash_item", "read")).toThrow();
  expect(() => authorizeTool("restore_trash_item", "write")).not.toThrow();
});
