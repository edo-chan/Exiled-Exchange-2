import { shallowRef, watch, readonly, computed } from "vue";
import { createGlobalState } from "@vueuse/core";
import { Host } from "@/web/background/IPC";
import { useLeagues } from "./Leagues";
import { AppConfig } from "../Config";
import { PriceCheckWidget } from "../overlay/widgets";
import { DropEntry, ITEM_BY_REF } from "@/assets/data";

interface NinjaPrice {
  primaryValue: number;
  url: string;
  history?: Array<number | null>;
  volume?: { primaryValue: number; currency: string };
}

const RETRY_INTERVAL_MS = 4 * 60 * 1000;
const UPDATE_INTERVAL_MS = 31 * 60 * 1000;
const INTEREST_SPAN_MS = 20 * 60 * 1000;

interface DbQuery {
  ns: string;
  name: string;
  variant?: string;
}

export interface CurrencyValue {
  min: number;
  max: number;
  currency: "chaos" | "exalted" | "div";
}

export interface CoreCurrency {
  id: "exalted" | "chaos" | "div";
  abbrev: string;
  ref: string;
  text: string;
  icon: string;
}

function getAvailableCoreCurrencies(): CoreCurrency[] {
  return [
    {
      id: "exalted",
      abbrev: "ex",
      ref: "Exalted Orb",
      text: "Exalted Orb",
      icon: "/images/exa.png",
    },
    {
      id: "chaos",
      abbrev: "c",
      ref: "Chaos Orb",
      text: "Chaos Orb",
      icon: "/images/chaos.png",
    },
  ];
}
export const DivCurrency: CoreCurrency = {
  id: "div",
  abbrev: "div",
  ref: "Divine Orb",
  text: "Divine Orb",
  icon: "/images/div.png",
};

export const usePoeninja = createGlobalState(() => {
  const leagues = useLeagues();

  // TODO: move out of here
  const ITEM_DROP = shallowRef<DropEntry[]>([]);

  const availableCoreCurrencies = shallowRef<CoreCurrency[]>([]);
  const selectedCoreCurrencyId = computed<"exalted" | "chaos">({
    get() {
      return availableCoreCurrencies.value.length
        ? AppConfig<PriceCheckWidget>("price-check")!.coreCurrency
        : "exalted";
    },
    set(id) {
      AppConfig<PriceCheckWidget>("price-check")!.coreCurrency = id;
    },
  });

  const selectedCoreCurrency = computed(() => {
    const { coreCurrency } = AppConfig<PriceCheckWidget>("price-check")!;
    if (!availableCoreCurrencies.value || !coreCurrency) return undefined;
    const listed = availableCoreCurrencies.value.find(
      (currency) => currency.id === coreCurrency,
    );
    return listed;
  });

  /**
   * core/div
   */
  const xchgRate = shallowRef<number | undefined>(undefined);
  const prices = shallowRef(new Map<string, NinjaPrice>());
  const isLoading = shallowRef(false);
  let lastUpdateTime = 0;
  let downloadController: AbortController | undefined;
  let lastInterestTime = 0;

  const priceCache = new Map<string, CurrencyValue>();

  async function load(force: boolean = false) {
    const league = leagues.selected.value;
    if (!league || !league.isPopular || league.realm !== "pc-ggg") return;
    if (
      !force &&
      (Date.now() - lastUpdateTime < UPDATE_INTERVAL_MS ||
        Date.now() - lastInterestTime > INTEREST_SPAN_MS)
    )
      return;
    downloadController?.abort();
    downloadController = new AbortController();
    const { signal } = downloadController;
    isLoading.value = true;
    try {
      ITEM_DROP.value = JSON.parse(
        await Host.proxy("api.exiledexchange2.dev/proxy/data/item-drop.json", {
          signal,
        }).then((r) => r.text()),
      );

      availableCoreCurrencies.value = getAvailableCoreCurrencies().map(
        (currency) => ({
          ...currency,
          text: ITEM_BY_REF("ITEM", currency.ref)![0].name,
        }),
      );
      const haveCurrency = availableCoreCurrencies.value.some(
        (currency) => currency.id === selectedCoreCurrencyId.value,
      );
      if (!haveCurrency) {
        selectedCoreCurrencyId.value = "exalted";
      }

      const schemaResponse = await Host.proxy(
        "api.exiledexchange2.dev/proxy/data/namespaceMap.json",
        { signal },
      );
      if (!schemaResponse.ok) throw new Error("Price schema unavailable");
      const schema: unknown = await schemaResponse.json();
      const response = await Host.proxy(
        `api.exiledexchange2.dev/proxy/${selectedLeagueToUrl(true)}/overviewData.json`,
        { signal },
      );
      if (!response.ok) throw new Error("Price overview unavailable");
      const overview: unknown = await response.json();
      if (signal.aborted) return;
      const { index, rates } = parseOverview(
        overview,
        schema,
        selectedLeagueToUrl(false),
      );
      const rate = rates[selectedCoreCurrencyId.value];
      prices.value = index;
      xchgRate.value =
        typeof rate === "number" &&
        Number.isFinite(rate) &&
        rate >= 5 &&
        Object.values(rates).some(
          (v) => typeof v === "number" && Number.isFinite(v) && v >= 10,
        )
          ? rate
          : undefined;
      priceCache.clear();
      lastUpdateTime = Date.now();
    } catch {
      if (!signal.aborted)
        console.warn("Failed to load poe.ninja pricing data");
    } finally {
      if (!signal.aborted) isLoading.value = false;
    }
  }

  function queuePricesFetch() {
    lastInterestTime = Date.now();
    load();
  }

  function selectedLeagueToUrl(proxy: boolean): string {
    const league = leagues.selectedId.value!;
    switch (league) {
      case "Standard":
        return "standard";
      case "Hardcore":
        return "hardcore";
    }
    if (proxy) {
      return league;
    }

    const ninjaLeague = league.toLowerCase().replaceAll(" ", "");
    if (ninjaLeague.startsWith("hc")) {
      return ninjaLeague.slice(2) + "hc";
    }
    return ninjaLeague;
  }

  function findPriceByQuery(query: DbQuery) {
    return prices.value.get(priceKey(query)) ?? null;
  }

  /**
   * Converts item value from divines to current core currency
   * @param value item value in divines
   * @returns Value in core currency or div
   */
  function autoCurrency(
    value: number | [number, number],
    coreOnly: boolean = false,
  ): CurrencyValue {
    const rate = xchgRate.value;
    const currency = selectedCoreCurrencyId.value;
    if (!rate) {
      const [min, max] = Array.isArray(value) ? value : [value, value];
      return { min, max, currency: "div" };
    }
    if (Array.isArray(value)) {
      if (value[0] > 1 && !coreOnly) {
        return { min: value[0], max: value[1], currency: "div" };
      }
      return { min: value[0] * rate, max: value[1] * rate, currency };
    }
    if (value > 0.94 && !coreOnly) {
      const divines = value < 1.06 ? 1 : value;
      return { min: divines, max: divines, currency: "div" };
    }
    return { min: value * rate, max: value * rate, currency };
  }

  function cachedCurrencyByQuery(query: DbQuery, count: number) {
    if (!xchgRate.value) return;
    const id = priceKey(query);
    const key = `${id}:${count}`;
    if (priceCache.has(key)) {
      return priceCache.get(key)!;
    }

    const price = prices.value.get(id);
    if (!price) {
      return;
    }
    const currency = autoCurrency(price.primaryValue * count);
    priceCache.set(key, currency);
    return currency;
  }

  function toDivine(value: CurrencyValue): CurrencyValue {
    if (value.currency === "div") return value;
    if (xchgRate.value) {
      if (selectedCoreCurrencyId.value !== value.currency) {
        throw new Error(
          `Cannot convert ${value.currency} to div, current core currency is ${selectedCoreCurrencyId.value}`,
        );
      }

      return {
        min: value.min / xchgRate.value,
        max: value.max / xchgRate.value,
        currency: "div",
      };
    }
    return value;
  }

  function addPrice(
    addend1: CurrencyValue,
    addend2: CurrencyValue,
  ): CurrencyValue {
    const addend1Div = toDivine(addend1);
    const addend2Div = toDivine(addend2);

    return autoCurrency([
      addend1Div.min + addend2Div.min,
      addend1Div.max + addend2Div.max,
    ]);
  }

  function subtractPrice(
    minuend: CurrencyValue,
    subtrahend: CurrencyValue,
  ): CurrencyValue {
    const minuendDiv = toDivine(minuend);
    const subtrahendDiv = toDivine(subtrahend);

    return autoCurrency([
      minuendDiv.min - subtrahendDiv.max,
      minuendDiv.max - subtrahendDiv.min,
    ]);
  }

  function comparePrice(
    left: CurrencyValue,
    op: ">" | ">=" | "==" | "===" | "<=" | "<",
    right: CurrencyValue,
  ): boolean {
    const leftDiv = toDivine(left);
    const rightDiv = toDivine(right);

    switch (op) {
      case ">":
        return leftDiv.min > rightDiv.max;
      case ">=":
        return leftDiv.min >= rightDiv.max;
      case "==":
        return leftDiv.min === rightDiv.max && leftDiv.max === rightDiv.min;
      case "===":
        return (
          left.currency === right.currency &&
          leftDiv.min === rightDiv.max &&
          leftDiv.max === rightDiv.min
        );
      case "<=":
        return leftDiv.max <= rightDiv.min;
      case "<":
        return leftDiv.max < rightDiv.min;
    }
  }

  setInterval(() => {
    load();
  }, RETRY_INTERVAL_MS);

  watch([leagues.selectedId, selectedCoreCurrencyId], () => {
    downloadController?.abort();
    isLoading.value = false;
    xchgRate.value = undefined;
    prices.value = new Map();
    priceCache.clear();
    lastUpdateTime = 0;
    load(true);
  });

  return {
    xchgRate: readonly(xchgRate),
    xchgRateCurrency: readonly(selectedCoreCurrency),
    findPriceByQuery,
    autoCurrency,
    queuePricesFetch,
    cachedCurrencyByQuery,
    initialLoading: () => isLoading.value && !prices.value.size,
    availableCoreCurrencies: readonly(availableCoreCurrencies),
    ITEM_DROP,
    // math
    addPrice,
    subtractPrice,
    comparePrice,
  };
});

function priceKey({ ns, name, variant }: DbQuery) {
  return JSON.stringify([ns, name, variant]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOverview(overview: unknown, schema: unknown, league: string) {
  if (
    !isRecord(schema) ||
    schema.schemaVersion !== 1 ||
    !Array.isArray(schema.map) ||
    !isRecord(overview) ||
    !Array.isArray(overview.itemOverviews)
  ) {
    throw new Error("Unsupported price overview");
  }

  const index = new Map<string, NinjaPrice>();
  for (const section of overview.itemOverviews) {
    if (!isRecord(section) || !Array.isArray(section.lines)) continue;
    const mapping: unknown = schema.map.find(
      (entry) => isRecord(entry) && entry.type === section.type,
    );
    if (
      !isRecord(mapping) ||
      typeof mapping.ns !== "string" ||
      typeof mapping.url !== "string"
    )
      continue;

    for (const line of section.lines) {
      if (!isRecord(line)) continue;
      const {
        name,
        variant,
        primaryValue,
        detailsId,
        sparkline,
        volumePrimaryValue,
        maxVolumeCurrency,
      } = line;
      if (
        typeof name !== "string" ||
        typeof detailsId !== "string" ||
        (variant !== undefined && typeof variant !== "string") ||
        typeof primaryValue !== "number" ||
        !Number.isFinite(primaryValue) ||
        primaryValue <= 0
      )
        continue;

      const key = priceKey({ ns: mapping.ns, name, variant });
      if (index.has(key)) continue;
      const price: NinjaPrice = {
        primaryValue,
        url: `https://poe.ninja/poe2/economy/${league}/${mapping.url}/${detailsId}`,
      };
      if (
        isRecord(sparkline) &&
        Array.isArray(sparkline.data) &&
        sparkline.data.every((v) => v === null || Number.isFinite(v))
      ) {
        price.history = sparkline.data;
      }
      if (
        typeof volumePrimaryValue === "number" &&
        Number.isFinite(volumePrimaryValue) &&
        typeof maxVolumeCurrency === "string"
      ) {
        price.volume = {
          primaryValue: volumePrimaryValue,
          currency: maxVolumeCurrency,
        };
      }
      index.set(key, price);
    }
  }
  const rates =
    isRecord(overview.core) && isRecord(overview.core.rates)
      ? overview.core.rates
      : {};
  return { index, rates };
}

export function displayRounding(
  value: number,
  fraction: boolean = false,
  truncateLargeNumbers: boolean = false,
): string {
  if (fraction && Math.abs(value) < 1) {
    if (value === 0) return "0";
    const r = `1\u200A/\u200A${displayRounding(1 / value)}`;
    return r === "1\u200A/\u200A1" ? "1" : r;
  }
  if (Math.abs(value) < 10) {
    return Number(value.toFixed(1)).toString().replace(".", "\u200A.\u200A");
  }
  if (truncateLargeNumbers && Math.abs(value) > 2250) {
    if (Math.abs(value) < 1_050_000) {
      // keep 1 decimal 12324 -> 12.3k
      return (
        Number((value / 1000).toFixed(1))
          .toString()
          .replace(".", "\u200A.\u200A") + "k"
      );
    }
    if (Math.abs(value) < 1_050_000_000) {
      return (
        Number((value / 1_000_000).toFixed(1))
          .toString()
          .replace(".", "\u200A.\u200A") + "m"
      );
    }
    if (Math.abs(value) < 1_050_000_000_000) {
      return (
        Number((value / 1_000_000_000).toFixed(1))
          .toString()
          .replace(".", "\u200A.\u200A") + "b"
      );
    }
    return (
      Number((value / 1_000_000_000_000).toFixed(1))
        .toString()
        .replace(".", "\u200A.\u200A") + "t"
    );
  }
  return Math.round(value).toString();
}
