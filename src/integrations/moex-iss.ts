import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { getCACertificates, rootCertificates } from "node:tls";
import { DateTime } from "luxon";

import type { AppConfig } from "../config";
import type { QuoteSnapshot } from "../domain/market";

interface MoexBlock {
  columns?: string[];
  data?: unknown[][];
}

interface MoexFuturesResponse {
  securities?: MoexBlock;
  marketdata?: MoexBlock;
}

interface MoexContractDescriptor {
  symbol: string;
  displaySymbol: string;
  assetCode: string;
  expiresAt: DateTime;
}

export class MoexIssService {
  private customCaPromise?: Promise<string>;

  constructor(private readonly config: AppConfig) {}

  async resolveLocalCocoaContract(symbolOverride?: string): Promise<QuoteSnapshot> {
    const contract = symbolOverride?.trim()
      ? await this.getContractBySymbol(symbolOverride)
      : await this.getActiveContractByAssetCode(this.config.ruCocoaAssetCode);

    return {
      symbol: contract.symbol,
      displaySymbol: contract.displaySymbol,
      price: 0,
      observedAt: contract.expiresAt.startOf("day"),
      sourceLabel: "MOEX ISS",
      expiresAt: contract.expiresAt
    };
  }

  async getLocalCocoaSnapshot(symbolOverride?: string): Promise<QuoteSnapshot> {
    const contract = await this.resolveLocalCocoaContract(symbolOverride);
    const snapshot = await this.getFuturesSnapshotBySymbol(contract.symbol);

    return {
      symbol: contract.symbol,
      displaySymbol: contract.displaySymbol,
      price: snapshot.price,
      observedAt: snapshot.observedAt,
      sourceLabel: snapshot.sourceLabel,
      expiresAt: contract.expiresAt
    };
  }

  private async getActiveContractByAssetCode(
    assetCode: string
  ): Promise<MoexContractDescriptor> {
    const url = new URL(
      "/iss/engines/futures/markets/forts/securities.json",
      this.config.moexIssBaseUrl
    );

    url.searchParams.set("iss.meta", "off");
    url.searchParams.set("iss.only", "securities");
    url.searchParams.set(
      "securities.columns",
      "SECID,SHORTNAME,ASSETCODE,LASTTRADEDATE,LASTDELDATE"
    );
    url.searchParams.set("limit", "1000");

    const payload = await this.fetchMoex(url);
    const rows = this.getRows(payload.securities);
    const now = DateTime.now().setZone(this.config.marketTimeZone);

    const candidates = rows
      .map((row) => this.toContractDescriptor(row))
      .filter(
        (contract): contract is MoexContractDescriptor =>
          contract !== null &&
          contract.assetCode === assetCode.toUpperCase() &&
          contract.expiresAt.endOf("day") >= now
      )
      .sort((left, right) => left.expiresAt.toMillis() - right.expiresAt.toMillis());

    const contract = candidates[0];
    if (!contract) {
      throw new Error(
        `MOEX ISS did not return an active futures contract for asset code ${assetCode}.`
      );
    }

    return contract;
  }

  private async getContractBySymbol(symbol: string): Promise<MoexContractDescriptor> {
    const normalizedSymbol = symbol.trim().toUpperCase();
    const url = new URL(
      `/iss/engines/futures/markets/forts/securities/${encodeURIComponent(normalizedSymbol)}.json`,
      this.config.moexIssBaseUrl
    );

    url.searchParams.set("iss.meta", "off");
    url.searchParams.set("iss.only", "securities");
    url.searchParams.set(
      "securities.columns",
      "SECID,SHORTNAME,ASSETCODE,LASTTRADEDATE,LASTDELDATE"
    );

    const payload = await this.fetchMoex(url);
    const row = this.getFirstRow(payload.securities, normalizedSymbol);
    const contract = this.toContractDescriptor(row);

    if (!contract) {
      throw new Error(`MOEX ISS did not return contract metadata for ${normalizedSymbol}.`);
    }

    return contract;
  }

  private resolveObservedAt(row: Record<string, unknown>): DateTime {
    const tradeDate =
      this.getString(row, "TRADEDATE") ?? this.getString(row, "TRADE_SESSION_DATE");
    const updateTime = this.getString(row, "UPDATETIME");

    if (tradeDate && updateTime) {
      const observedAt = DateTime.fromFormat(
        `${tradeDate} ${updateTime}`,
        "yyyy-MM-dd HH:mm:ss",
        {
          zone: this.config.marketTimeZone
        }
      );

      if (observedAt.isValid) {
        return observedAt;
      }
    }

    const systemTime = this.getString(row, "SYSTIME");
    if (systemTime) {
      const observedAt = DateTime.fromFormat(systemTime, "yyyy-MM-dd HH:mm:ss", {
        zone: this.config.marketTimeZone
      });

      if (observedAt.isValid) {
        return observedAt;
      }
    }

    return DateTime.now().setZone(this.config.marketTimeZone);
  }

  private getFirstRow(block: MoexBlock | undefined, symbol: string): Record<string, unknown> {
    const row = this.getRows(block)[0];

    if (!row) {
      throw new Error(`MOEX ISS returned no data for ${symbol}.`);
    }

    return row;
  }

  private getRows(block: MoexBlock | undefined): Record<string, unknown>[] {
    const columns = block?.columns;
    const data = block?.data;

    if (!columns || !data) {
      return [];
    }

    return data.map((row) =>
      Object.fromEntries(columns.map((column, index) => [column, row[index]]))
    );
  }

  private toContractDescriptor(
    row: Record<string, unknown>
  ): MoexContractDescriptor | null {
    const symbol = this.getString(row, "SECID");
    const displaySymbol = this.getString(row, "SHORTNAME");
    const assetCode = this.getString(row, "ASSETCODE");
    const expiryRaw =
      this.getString(row, "LASTTRADEDATE") ?? this.getString(row, "LASTDELDATE");

    if (!symbol || !displaySymbol || !assetCode || !expiryRaw) {
      return null;
    }

    const expiresAt = DateTime.fromFormat(expiryRaw, "yyyy-MM-dd", {
      zone: this.config.marketTimeZone
    });

    if (!expiresAt.isValid) {
      return null;
    }

    return {
      symbol,
      displaySymbol,
      assetCode,
      expiresAt
    };
  }

  private getString(row: Record<string, unknown>, field: string): string | null {
    const value = row[field];
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  private pickFirstNumber(
    row: Record<string, unknown>,
    fields: string[]
  ): number | null {
    for (const field of fields) {
      const value = row[field];
      if (typeof value === "number" && Number.isFinite(value)) {
        return value;
      }
    }

    return null;
  }

  private async getFuturesSnapshotBySymbol(symbol: string): Promise<QuoteSnapshot> {
    const normalizedSymbol = symbol.trim().toUpperCase();
    const url = new URL(
      `/iss/engines/futures/markets/forts/securities/${encodeURIComponent(normalizedSymbol)}.json`,
      this.config.moexIssBaseUrl
    );

    url.searchParams.set("iss.meta", "off");
    url.searchParams.set("iss.only", "securities,marketdata");
    url.searchParams.set("securities.columns", "SECID,SHORTNAME");
    url.searchParams.set(
      "marketdata.columns",
      "SECID,LAST,MARKETPRICE,SETTLEPRICE,UPDATETIME,SYSTIME,TRADEDATE,TRADE_SESSION_DATE"
    );

    const payload = await this.fetchMoex(url);
    const securityRow = this.getFirstRow(payload.securities, normalizedSymbol);
    const marketRow = this.getFirstRow(payload.marketdata, normalizedSymbol);
    const displaySymbol = this.getString(securityRow, "SHORTNAME") ?? normalizedSymbol;
    const price = this.pickFirstNumber(marketRow, [
      "LAST",
      "MARKETPRICE",
      "SETTLEPRICE"
    ]);

    if (price === null) {
      throw new Error(`MOEX ISS did not return a price for ${normalizedSymbol}.`);
    }

    return {
      symbol: normalizedSymbol,
      displaySymbol,
      price,
      observedAt: this.resolveObservedAt(marketRow),
      sourceLabel: "MOEX ISS"
    };
  }

  private async fetchMoex(url: URL): Promise<MoexFuturesResponse> {
    try {
      if (url.protocol === "https:" && this.config.moexCaCertPath) {
        const ca = await this.getCustomCa(this.config.moexCaCertPath);
        return await this.fetchWithCustomCa(url, ca);
      }

      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        throw new Error(`MOEX ISS request failed with status ${response.status}.`);
      }

      return (await response.json()) as MoexFuturesResponse;
    } catch (error) {
      throw new Error(
        `Не удалось получить данные MOEX ISS с ${url.host}. ${this.describeFetchError(error)}. При ошибке цепочки сертификатов обновите приложение со встроенным CA или укажите MOEX_CA_CERT_PATH.`,
        { cause: error }
      );
    }
  }

  private async getCustomCa(configuredPath: string): Promise<string> {
    if (!this.customCaPromise) {
      this.customCaPromise = readFile(configuredPath, "utf8")
        .then((pem) => {
          if (!new X509Certificate(pem).ca) {
            throw new Error("The certificate is not a CA certificate.");
          }
          return pem;
        })
        .catch((error: unknown) => {
          this.customCaPromise = undefined;
          throw new Error(`Не удалось загрузить CA-сертификат MOEX из ${configuredPath}`, {
            cause: error
          });
        });
    }

    return this.customCaPromise;
  }

  private fetchWithCustomCa(url: URL, customCa: string): Promise<MoexFuturesResponse> {
    // Node 20 does not expose getCACertificates; keep its bundled public roots.
    const defaultCa = typeof getCACertificates === "function"
      ? getCACertificates("default")
      : rootCertificates;

    return new Promise((resolvePromise, rejectPromise) => {
      const req = httpsRequest(url, {
        headers: { Accept: "application/json" },
        ca: [...defaultCa, customCa],
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(15_000)
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("error", rejectPromise);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            rejectPromise(new Error(`MOEX ISS request failed with status ${status}.`));
            return;
          }

          try {
            resolvePromise(JSON.parse(body) as MoexFuturesResponse);
          } catch (error) {
            rejectPromise(error);
          }
        });
      });

      req.on("error", rejectPromise);
      req.end();
    });
  }

  private describeFetchError(error: unknown): string {
    if (!(error instanceof Error)) {
      return "Неизвестная ошибка сети";
    }

    const causeMessage =
      error.cause instanceof Error
        ? error.cause.message
        : typeof error.cause === "string"
          ? error.cause
          : null;

    return causeMessage ? `${error.message} (${causeMessage})` : error.message;
  }
}
