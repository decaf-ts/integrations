import { describe, expect } from "@jest/globals";
import Axios from "axios";
import { loadAxios } from "../../../../src/shared/http/axios";

describe("lazy axios loader", () => {
  it("resolves the axios default export and caches the pending load", async () => {
    const first = loadAxios();
    const second = loadAxios();
    expect(first).toBe(second);

    const loaded = await first;
    expect(typeof loaded.create).toBe("function");
    expect(typeof loaded.post).toBe("function");
    expect(loaded).toBe(Axios);
  });
});
