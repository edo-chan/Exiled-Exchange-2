import { reactive } from "vue";
import { describe, expect, it, vi } from "vitest";
import { Host } from "@/web/background/IPC";
import { useLeagues } from "@/web/background/Leagues";

const config = reactive<{ leagueId?: string }>({});
vi.mock("@/web/Config", () => ({
  AppConfig: () => config,
  poeWebApi: () => "www.pathofexile.com",
}));

const current = "Conquerors of Wraeclast";
const leagues = [current, `HC ${current}`, "Standard", "Hardcore"];

async function loadLeagues(ids: string[], saved?: string) {
  config.leagueId = saved;
  vi.mocked(Host.proxy).mockResolvedValueOnce(
    Response.json({
      result: ids.map((id) => ({ id, text: id })),
    }),
  );
  const state = useLeagues();
  await state.load();
  return state;
}

describe("trade league selection", () => {
  it("defaults to the current softcore league on first launch", async () => {
    const state = await loadLeagues(leagues);
    expect(state.error.value).toBeNull();
    expect(state.selectedId.value).toBe(current);
    expect(state.list.value.map((league) => league.id)).toEqual(leagues);
  });

  it("replaces an expired choice even when the API lists hardcore first", async () => {
    const state = await loadLeagues(
      ["HC Next", "Hardcore", "Standard", "Next"],
      "Ended",
    );
    expect(state.selectedId.value).toBe("Next");
  });

  it.each(["Standard", "Hardcore", `HC ${current}`, "Private (PL123)"])(
    "preserves the saved league %s",
    async (saved) => {
      const state = await loadLeagues(leagues, saved);
      expect(state.selectedId.value).toBe(saved);
    },
  );

  it("uses the Garena softcore league ID", async () => {
    const state = await loadLeagues([
      "專家模式 瓦爾克拉斯征服者",
      "標準模式",
      "專家模式",
      "瓦爾克拉斯征服者",
    ]);
    expect(state.selectedId.value).toBe("瓦爾克拉斯征服者");
  });

  it("falls back to Standard between challenge leagues", async () => {
    const state = await loadLeagues(["Hardcore", "Standard"]);
    expect(state.selectedId.value).toBe("Standard");
  });

  it("reports an empty league list without overwriting the saved choice", async () => {
    const state = await loadLeagues([], "Standard");
    expect(state.error.value).toBe("No trade leagues available");
    expect(config.leagueId).toBe("Standard");
  });
});
