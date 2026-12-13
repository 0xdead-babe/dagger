import { describe, expect, it } from "vitest";
import { mirrorChecksum, type MirrorData } from "../snapshot";

describe("mirror checksum", () => {
  it("is stable across record and object key order", async () => {
    const first: MirrorData = {
      bookmarks: [
        { id: "b", url: "https://b.example", title: "B", tagIds: [], createdAt: 2, updatedAt: 2 },
        { id: "a", url: "https://a.example", title: "A", tagIds: [], createdAt: 1, updatedAt: 1 },
      ], tags: [], trash: [],
    };
    const reordered: MirrorData = {
      trash: [], tags: [], bookmarks: [
        { updatedAt: 1, createdAt: 1, tagIds: [], title: "A", url: "https://a.example", id: "a" },
        { updatedAt: 2, createdAt: 2, tagIds: [], title: "B", url: "https://b.example", id: "b" },
      ],
    };
    expect(await mirrorChecksum(first)).toBe(await mirrorChecksum(reordered));
  });
});
