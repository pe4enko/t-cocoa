import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import type { AppConfig } from "../src/config";
import { MoexIssService } from "../src/integrations/moex-iss";

const bundledCaPath = resolve(__dirname, "..", "certs", "russian_trusted_root_ca.crt");

function service(baseUrl: string, caPath?: string): MoexIssService {
  return new MoexIssService({
    moexIssBaseUrl: baseUrl,
    moexCaCertPath: caPath,
    ruCocoaAssetCode: "COCOA",
    marketTimeZone: "Europe/Moscow"
  } as AppConfig);
}

test("bundled MOEX CA is the official Russian Trusted Root CA", async () => {
  const certificate = new X509Certificate(await readFile(bundledCaPath));
  assert.equal(certificate.ca, true);
  assert.equal(certificate.subject, certificate.issuer);
  assert.equal(certificate.verify(certificate.publicKey), true);
  assert.equal(certificate.fingerprint256,
    "D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31");
});

test("MOEX custom CA verifies TLS without accepting unrelated certificates or hostnames", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cocoa-moex-tls-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = join(directory, "ca.crt");
  const openssl = (...args: string[]) => execFileSync("openssl", args, {
    cwd: directory, stdio: "ignore"
  });
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=MOEX Test CA", "-addext", "basicConstraints=critical,CA:TRUE",
    "-keyout", "ca.key", "-out", "ca.crt");
  openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
    "-keyout", "server.key", "-out", "server.csr");
  await writeFile(join(directory, "server.ext"),
    "subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n");
  openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key",
    "-CAcreateserial", "-days", "1", "-extfile", "server.ext", "-out", "server.crt");

  let status = 200;
  let malformed = false;
  const requests: URL[] = [];
  const server = createServer({
    key: await readFile(join(directory, "server.key")),
    cert: await readFile(join(directory, "server.crt"))
  }, (req, res) => {
    const url = new URL(req.url!, "https://localhost");
    requests.push(url);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(malformed ? "invalid JSON" : JSON.stringify({
      securities: {
        columns: ["SECID", "SHORTNAME", "ASSETCODE", "LASTTRADEDATE"],
        data: [["CCZ9", "Cocoa", "COCOA", "2099-12-15"]]
      },
      marketdata: {
        columns: ["LAST", "TRADEDATE", "UPDATETIME"],
        data: [[450, "2026-11-27", "23:50:00"]]
      }
    }));
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => new Promise<void>((resolvePromise) => {
    server.closeAllConnections();
    server.close(() => resolvePromise());
  }));
  const address = server.address();
  assert(address && typeof address !== "string");
  const baseUrl = `https://localhost:${address.port}`;

  await t.test("untrusted server is rejected with the bundled CA", async () => {
    await assert.rejects(service(baseUrl, bundledCaPath).resolveLocalCocoaContract(),
      /certificate|issuer/i);
    assert.equal(requests.length, 0);
  });

  await t.test("default fetch also rejects an untrusted server", async () => {
    await assert.rejects(service(baseUrl).resolveLocalCocoaContract(), /fetch failed/);
    assert.equal(requests.length, 0);
  });

  await t.test("trusted CA supports automatic selection, metadata and quotes", async () => {
    const moex = service(baseUrl, caPath);
    assert.equal((await moex.resolveLocalCocoaContract()).symbol, "CCZ9");
    const snapshot = await moex.getLocalCocoaSnapshot("ccz9");
    assert.equal(snapshot.price, 450);
    assert.equal(snapshot.symbol, "CCZ9");
    assert.equal(snapshot.sourceLabel, "MOEX ISS");
    assert.equal(snapshot.observedAt.toISO(), "2026-11-27T23:50:00.000+03:00");
    assert.equal(requests.length, 3);
    assert.equal(requests[0].pathname, "/iss/engines/futures/markets/forts/securities.json");
    assert.equal(requests[1].pathname, "/iss/engines/futures/markets/forts/securities/CCZ9.json");
    assert.equal(requests[2].searchParams.get("iss.only"), "securities,marketdata");
  });

  await t.test("hostname verification remains enabled", async () => {
    await assert.rejects(service(`https://127.0.0.1:${address.port}`, caPath)
      .resolveLocalCocoaContract(), (error: unknown) => {
        assert(error instanceof Error);
        assert.equal((error.cause as NodeJS.ErrnoException).code, "ERR_TLS_CERT_ALTNAME_INVALID");
        return true;
      });
  });

  await t.test("invalid CA configuration fails before sending a request", async () => {
    const before = requests.length;
    const invalidPath = join(directory, "invalid.crt");
    await writeFile(invalidPath, "invalid certificate");
    await assert.rejects(service(baseUrl, invalidPath).resolveLocalCocoaContract(),
      /Не удалось загрузить CA-сертификат MOEX/);
    await assert.rejects(service(baseUrl, join(directory, "server.crt")).resolveLocalCocoaContract(),
      /not a CA certificate/);
    assert.equal(requests.length, before);
  });

  await t.test("HTTP and JSON errors are reported", async () => {
    status = 503;
    await assert.rejects(service(baseUrl, caPath).resolveLocalCocoaContract(), /status 503/);
    status = 200;
    malformed = true;
    await assert.rejects(service(baseUrl, caPath).resolveLocalCocoaContract(), /JSON/);
  });

  await t.test("missing CA has a useful error and can be restored", async () => {
    const missingPath = join(directory, "restored.crt");
    const moex = service(baseUrl, missingPath);
    await assert.rejects(moex.resolveLocalCocoaContract(), /Не удалось загрузить CA-сертификат MOEX/);
    await writeFile(missingPath, await readFile(caPath));
    malformed = false;
    assert.equal((await moex.resolveLocalCocoaContract()).symbol, "CCZ9");
  });
});
