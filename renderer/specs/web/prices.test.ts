import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { init } from "@/assets/data";
import { AppConfig } from "@/web/Config";
import { Host } from "@/web/background/IPC";
import { useLeagues } from "@/web/background/Leagues";
import { usePoeninja } from "@/web/background/Prices";
import type { PriceCheckWidget } from "@/web/overlay/widgets";
import { requestResults } from "@/web/price-check/trade/pathofexile-trade";
import { setupTests } from "@specs/vitest.setup";

const exalted = { ns: "ITEM", name: "Exalted Orb" };
const schema = {
  schemaVersion: 1,
  map: [
    { type: "Currency", ns: "ITEM", cx: true, url: "currency" },
    { type: "UniqueWeapons", ns: "UNIQUE", cx: false, url: "weapons" },
  ],
};

async function loadPrices(leagueId: string, overview: unknown) {
  const prices = usePoeninja();
  AppConfig().leagueId = leagueId;
  vi.mocked(Host.proxy)
    .mockResolvedValueOnce(
      Response.json({ result: [{ id: leagueId, text: leagueId }] }),
    )
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json(schema))
    .mockResolvedValueOnce(
      overview instanceof Response ? overview : Response.json(overview),
    );
  await useLeagues().load();
  await vi.waitFor(() => expect(prices.initialLoading()).toBe(false));
  expect(Host.proxy).toHaveBeenLastCalledWith(
    expect.stringContaining("/overviewData.json"),
    expect.anything(),
  );
  return prices;
}

describe("league prices", () => {
  beforeAll(async () => {
    setupTests();
    AppConfig<PriceCheckWidget>("price-check")!.coreCurrency = "exalted";
    await init("en");
  });

  it("keeps the seller's price when Standard has no Exalted Orb estimate", async () => {
    const prices = await loadPrices("Standard", {
      core: {
        rates: { chaos: null, exalted: null },
        primary: "divine",
        secondary: "exalted",
      },
      itemOverviews: [
        {
          type: "Currency",
          lines: [
            {
              name: "Exalted Orb",
              primaryValue: null,
              detailsId: "exalted-orb",
              id: "exalted",
              volumePrimaryValue: null,
            },
            {
              name: "Orb of Alchemy",
              primaryValue: 0.01,
              detailsId: "orb-of-alchemy",
              sparkline: { data: [1, 2] },
            },
          ],
        },
      ],
    });
    const fixture = readFileSync(
      new URL("../docs/fetchResponses.json", import.meta.url),
      "utf8",
    );
    vi.mocked(Host.proxy).mockResolvedValueOnce(new Response(fixture));
    const results = await requestResults("q", ["4ec60fea"], {
      accountName: "",
    });
    const listing = results.find((row) => row.id.startsWith("4ec60fea"));
    expect(listing).toMatchObject({
      priceAmount: 1,
      priceCurrency: "exalted",
      normalizedPrice: undefined,
    });
    expect(prices.findPriceByQuery(exalted)).toBeNull();
    const alchemy = { ns: "ITEM", name: "Orb of Alchemy" };
    expect(prices.findPriceByQuery(alchemy)).toMatchObject({
      primaryValue: 0.01,
      history: [1, 2],
    });
    expect(prices.cachedCurrencyByQuery(alchemy, 1)).toBeUndefined();
    expect(prices.autoCurrency(0.01)).toEqual({
      min: 0.01,
      max: 0.01,
      currency: "div",
    });
  });

  it("keeps prices without history, matches variants and clears conversions on a league switch", async () => {
    const prices = await loadPrices("Challenge", {
      core: {
        primary: "divine",
        secondary: "chaos",
        rates: { exalted: 100, chaos: 20 },
      },
      itemOverviews: [
        {
          type: "Currency",
          lines: [
            {
              detailsId: "exalted-orb",
              primaryValue: 0.01,
              name: "Exalted Orb",
              volumePrimaryValue: 30,
              maxVolumeCurrency: "chaos",
            },
            { name: "Chaos Orb", detailsId: "chaos-orb", primaryValue: null },
          ],
        },
        {
          type: "UniqueWeapons",
          lines: [
            {
              name: "Blade",
              variant: "foil",
              primaryValue: 3,
              detailsId: "blade-foil",
            },
            { name: "Blade", primaryValue: 1, detailsId: "blade" },
          ],
        },
      ],
    });
    expect(prices.cachedCurrencyByQuery(exalted, 3)).toEqual({
      min: 3,
      max: 3,
      currency: "exalted",
    });
    expect(prices.findPriceByQuery(exalted)?.volume).toEqual({
      primaryValue: 30,
      currency: "chaos",
    });
    expect(prices.findPriceByQuery(exalted)?.history).toBeUndefined();
    expect(
      prices.cachedCurrencyByQuery({ ns: "ITEM", name: "Chaos Orb" }, 2),
    ).toBeUndefined();
    const blade = { ns: "UNIQUE", name: "Blade" };
    expect(prices.findPriceByQuery(blade)?.primaryValue).toBe(1);
    expect(
      prices.findPriceByQuery({ ...blade, variant: "foil" }),
    ).toMatchObject({
      primaryValue: 3,
      url: "https://poe.ninja/poe2/economy/challenge/weapons/blade-foil",
    });
    expect(prices.findPriceByQuery({ ...blade, ns: "ITEM" })).toBeNull();

    AppConfig().leagueId = "Private (PL123)";
    vi.mocked(Host.proxy).mockResolvedValueOnce(
      Response.json({ result: [{ id: "Standard", text: "Standard" }] }),
    );
    await useLeagues().load();
    expect(prices.cachedCurrencyByQuery(exalted, 3)).toBeUndefined();
    expect(prices.findPriceByQuery(blade)).toBeNull();
  });

  it("leaves conversions unavailable if the league feed fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prices = await loadPrices(
        "Hardcore",
        new Response(null, { status: 503 }),
      );
      expect(warn).toHaveBeenCalledOnce();
      expect(prices.xchgRate.value).toBeUndefined();
      expect(prices.cachedCurrencyByQuery(exalted, 3)).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});
