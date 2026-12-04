const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const script = path.join(__dirname, "..", "downloads", "download-AMT29-test.sh");
const filename = "AMT29_02.R1.fastq.gz";
const enaUrl = "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR324/039/SRR32418739/SRR32418739_1.fastq.gz";
const payload = Buffer.from("Small deterministic download fixture\n");
const md5 = crypto.createHash("md5").update(payload).digest("hex");

function fixture(t, contents = payload, { url = "https://example.test/read.fastq.gz", responses = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unicon-download-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const output = path.join(root, "raw data");
  fs.mkdirSync(bin);
  fs.mkdirSync(output);
  const manifest = path.join(root, "manifest.tsv");
  const data = path.join(root, "payload");
  const log = path.join(root, "curl.log");
  const responseFile = path.join(root, "responses.json");
  const sleepLog = path.join(root, "sleep.log");
  fs.writeFileSync(data, contents);
  fs.writeFileSync(responseFile, JSON.stringify(responses));
  fs.writeFileSync(manifest, `filename\turl\tmd5\tbytes\tsra_run\n${filename}\t${url}\t${md5}\t${payload.length}\tSRR32418739\n`);
  // Model complete curl invocations, not curl's internal retry implementation.
  // All responses and bytes are local fixtures; no network connection is made.
  fs.writeFileSync(path.join(bin, "curl"), [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const url = args[args.length - 1];',
    'const output = args[args.indexOf("--output") + 1];',
    'const previous = fs.existsSync(process.env.FAKE_CURL_LOG) ? fs.readFileSync(process.env.FAKE_CURL_LOG, "utf8").trim().split("\\n") : [];',
    'const responses = JSON.parse(fs.readFileSync(process.env.FAKE_CURL_RESPONSES, "utf8"));',
    'const response = responses[Math.min(previous.length, responses.length - 1)] || {};',
    'const http = String(response.http ?? "200");',
    'const status = response.status ?? (Number(http) >= 400 ? 22 : 0);',
    'const before = fs.existsSync(output) ? fs.readFileSync(output) : Buffer.alloc(0);',
    'fs.appendFileSync(process.env.FAKE_CURL_LOG, JSON.stringify({ args, url, http, status, existingBytes: before.length }) + "\\n");',
    'const input = url === process.env.FAKE_MANIFEST_URL ? process.env.FAKE_CURL_MANIFEST : process.env.FAKE_CURL_PAYLOAD;',
    'const contents = fs.readFileSync(input);',
    'if (status === 0) {',
    '  if (args.includes("--continue-at") && before.length) {',
    '    fs.appendFileSync(output, contents.subarray(before.length));',
    '  } else {',
    '    fs.writeFileSync(output, contents);',
    '  }',
    '}',
    'if (args.includes("--write-out")) process.stdout.write(http);',
    'process.exit(status);',
    ""
  ].join("\n"), { mode: 0o755 });
  // Capture the deliberate 403 pause without slowing the test suite.
  fs.writeFileSync(path.join(bin, "sleep"), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$FAKE_SLEEP_LOG"\n', { mode: 0o755 });
  return {
    output, log, manifest,
    requests() { return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : []; },
    sleeps() { return fs.existsSync(sleepLog) ? fs.readFileSync(sleepLog, "utf8").trim().split("\n") : []; },
    run(manifestSource = manifest) {
      return spawnSync("bash", [script, output, manifestSource], {
        encoding: "utf8",
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`,
          FAKE_CURL_LOG: log, FAKE_CURL_PAYLOAD: data,
          FAKE_CURL_RESPONSES: responseFile, FAKE_CURL_MANIFEST: manifest,
          FAKE_MANIFEST_URL: manifestSource, FAKE_SLEEP_LOG: sleepLog
        }
      });
    }
  };
}

function option(request, flag) {
  const index = request.args.indexOf(flag);
  assert.notEqual(index, -1, `Missing curl option: ${flag}`);
  return request.args[index + 1];
}

test("downloader verifies a new file, reuses it, and handles paths containing spaces", t => {
  const f = fixture(t);
  let result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(f.output, filename)), payload);
  assert.equal(fs.existsSync(path.join(f.output, filename + ".part")), false);
  result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reusing verified file/);
  assert.equal(fs.readFileSync(f.log, "utf8").trim().split("\n").length, 1);
});

test("downloader refuses to overwrite a conflicting final file", t => {
  const f = fixture(t);
  const output = path.join(f.output, filename);
  fs.writeFileSync(output, "User's existing data");
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to overwrite/);
  assert.equal(fs.readFileSync(output, "utf8"), "User's existing data");
  assert.equal(fs.existsSync(f.log), false);
});

test("failed checksum never exposes an unverified final file", t => {
  const f = fixture(t, Buffer.from("corrupt response"));
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Checksum failed/);
  assert.equal(fs.existsSync(path.join(f.output, filename)), false);
  assert.equal(fs.existsSync(path.join(f.output, filename + ".part")), true);
});

test("a complete verified partial is saved without repeating the download", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.output, filename + ".part"), payload);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(f.output, filename)), payload);
  assert.equal(fs.existsSync(f.log), false);
});

test("manifest traversal attempts are rejected before accessing destinations", t => {
  const f = fixture(t);
  fs.writeFileSync(f.manifest, `filename\turl\tmd5\tbytes\tsra_run\n../outside\thttps://example.test/reads\t${md5}\t1\tSRR32418739\n`);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid manifest record/);
  assert.equal(fs.existsSync(f.log), false);
});

test("HTTPS FASTQ downloads retain native retries and explicit safety limits", t => {
  const f = fixture(t, payload, { url: enaUrl });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const [request] = f.requests();
  assert.equal(request.url, enaUrl);
  assert.equal(option(request, "--proto"), "=https");
  assert.equal(option(request, "--proto-redir"), "=https");
  assert.equal(option(request, "--retry"), "5");
  assert.equal(request.args.includes("--retry-connrefused"), true);
  assert.equal(option(request, "--retry-max-time"), "60");
  assert.equal(option(request, "--connect-timeout"), "15");
  assert.equal(option(request, "--speed-limit"), "1024");
  assert.equal(option(request, "--speed-time"), "60");
  assert.equal(option(request, "--continue-at"), "-");
  assert.equal(request.args.includes("--insecure"), false);
});

test("an HTTP 403 gets one paused HTTPS retry before any fallback", t => {
  const f = fixture(t, payload, { url: enaUrl, responses: [{ http: 403 }, { http: 200 }] });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.requests().map(request => request.url), [enaUrl, enaUrl]);
  assert.deepEqual(f.sleeps(), ["5"]);
  assert.match(result.stderr, /HTTP 403: retrying once over HTTPS/);
  assert.doesNotMatch(result.stderr, /unencrypted/);
});

test("persistent ENA HTTPS 403 uses the same public file over HTTP and verifies it", t => {
  const f = fixture(t, payload, { url: enaUrl, responses: [{ http: 403 }, { http: 403 }, { http: 200 }] });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const requests = f.requests();
  assert.deepEqual(requests.map(request => request.url), [enaUrl, enaUrl, enaUrl.replace("https:", "http:")]);
  assert.equal(option(requests[2], "--proto"), "=http,https");
  assert.equal(requests.every(request => option(request, "--proto-redir") === "=https"), true);
  assert.deepEqual(f.sleeps(), ["5"]);
  assert.match(result.stderr, /unencrypted.*MD5 verification remains required/);
  assert.deepEqual(fs.readFileSync(path.join(f.output, filename)), payload);
});

for (const status of [7, 28]) {
  test(`public ENA fallback follows curl's final connection failure ${status}`, t => {
    const f = fixture(t, payload, { url: enaUrl, responses: [{ status, http: "000" }, { http: 200 }] });
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.requests().map(request => request.url), [enaUrl, enaUrl.replace("https:", "http:")]);
    assert.deepEqual(f.sleeps(), []);
  });
}

for (const manifestUrl of [
  "https://www.nathanlrwilliams.com/UniCon-IGS/data/AMT29-test-downloads.tsv",
  "https://ftp.sra.ebi.ac.uk/vol1/fastq/manifest.tsv"
]) {
  test(`a refused manifest remains HTTPS-only: ${manifestUrl}`, t => {
    const f = fixture(t, payload, { url: enaUrl, responses: [{ http: 403 }] });
    const result = f.run(manifestUrl);
    assert.equal(result.status, 22);
    assert.deepEqual(f.requests().map(request => request.url), [manifestUrl, manifestUrl]);
    for (const request of f.requests()) {
      assert.equal(option(request, "--proto"), "=https");
      assert.equal(request.args.includes("--continue-at"), false);
    }
    assert.doesNotMatch(result.stderr, /unencrypted/);
    assert.equal(fs.existsSync(path.join(f.output, filename)), false);
  });
}

for (const url of [
  "https://example.test/read.fastq.gz",
  "https://ftp.sra.ebi.ac.uk.evil.invalid/vol1/fastq/read.fastq.gz",
  "https://ftp.sra.ebi.ac.uk/vol1/fastq-extra/read.fastq.gz"
]) {
  test(`HTTP fallback is not permitted for another host or path: ${url}`, t => {
    const f = fixture(t, payload, { url, responses: [{ http: 403 }] });
    const result = f.run();
    assert.equal(result.status, 22);
    assert.deepEqual(f.requests().map(request => request.url), [url, url]);
    assert.equal(f.requests().every(request => option(request, "--proto") === "=https"), true);
    assert.doesNotMatch(result.stderr, /unencrypted/);
  });
}

test("certificate failures never trigger a retry wrapper or HTTP downgrade", t => {
  const f = fixture(t, payload, { url: enaUrl, responses: [{ status: 60, http: "000" }] });
  const result = f.run();
  assert.equal(result.status, 60);
  assert.equal(f.requests().length, 1);
  assert.deepEqual(f.sleeps(), []);
  assert.match(result.stderr, /Download failed: curl=60, HTTP=000/);
  assert.match(result.stderr, /AMT29_02\.R1\.fastq\.gz\.part/);
  assert.ok(result.stderr.includes(enaUrl));
  assert.doesNotMatch(result.stderr, /unencrypted/);
});

for (const http of [429, 503]) {
  test(`HTTP ${http} is left to native curl retries and never causes a downgrade`, t => {
    const f = fixture(t, payload, { url: enaUrl, responses: [{ http }] });
    const result = f.run();
    assert.equal(result.status, 22);
    assert.equal(f.requests().length, 1);
    assert.equal(option(f.requests()[0], "--retry"), "5");
    assert.deepEqual(f.sleeps(), []);
    assert.doesNotMatch(result.stderr, /unencrypted/);
  });
}

test("an incomplete partial is resumed rather than replaced or accepted prematurely", t => {
  const f = fixture(t, payload, { url: enaUrl });
  const partial = path.join(f.output, filename + ".part");
  fs.writeFileSync(partial, payload.subarray(0, 8));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.requests()[0].existingBytes, 8);
  assert.equal(option(f.requests()[0], "--continue-at"), "-");
  assert.deepEqual(fs.readFileSync(path.join(f.output, filename)), payload);
  assert.equal(fs.existsSync(partial), false);
});

test("failed HTTPS and HTTP attempts preserve a partial and give actionable errors", t => {
  const f = fixture(t, payload, { url: enaUrl, responses: [{ status: 7, http: "000" }] });
  const partial = path.join(f.output, filename + ".part");
  const prefix = payload.subarray(0, 8);
  fs.writeFileSync(partial, prefix);
  const result = f.run();
  assert.equal(result.status, 7);
  assert.equal(f.requests().length, 2);
  assert.deepEqual(fs.readFileSync(partial), prefix);
  assert.equal(fs.existsSync(path.join(f.output, filename)), false);
  assert.match(result.stderr, /Download failed: curl=7, HTTP=000/);
  assert.ok(result.stderr.includes(partial));
  assert.ok(result.stderr.includes(enaUrl.replace("https:", "http:")));
});

test("HTTP fallback never bypasses checksum rejection", t => {
  const corrupt = Buffer.from("Corrupt fallback response\n");
  const f = fixture(t, corrupt, { url: enaUrl, responses: [{ http: 403 }, { http: 403 }, { http: 200 }] });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Checksum failed/);
  assert.equal(fs.existsSync(path.join(f.output, filename)), false);
  assert.deepEqual(fs.readFileSync(path.join(f.output, filename + ".part")), corrupt);
});

test("local write failures are not mistaken for a server's HTTP 403 refusal", t => {
  const f = fixture(t, payload, { url: enaUrl, responses: [{ status: 23, http: 403 }] });
  const result = f.run();
  assert.equal(result.status, 23);
  assert.equal(f.requests().length, 1);
  assert.deepEqual(f.sleeps(), []);
  assert.doesNotMatch(result.stderr, /unencrypted/);
});

test("unsupported range resumption stops without deleting the partial", t => {
  const f = fixture(t, payload, { url: enaUrl, responses: [{ status: 33, http: 200 }] });
  const partial = path.join(f.output, filename + ".part");
  const prefix = payload.subarray(0, 8);
  fs.writeFileSync(partial, prefix);
  const result = f.run();
  assert.equal(result.status, 33);
  assert.equal(f.requests().length, 1);
  assert.deepEqual(fs.readFileSync(partial), prefix);
  assert.doesNotMatch(result.stderr, /unencrypted/);
});

test("remote manifest success does not use FASTQ resume options", t => {
  const f = fixture(t, payload, { url: enaUrl });
  const manifestUrl = "https://www.nathanlrwilliams.com/UniCon-IGS/data/AMT29-test-downloads.tsv";
  const result = f.run(manifestUrl);
  assert.equal(result.status, 0, result.stderr);
  const [manifestRequest, fastqRequest] = f.requests();
  assert.equal(manifestRequest.url, manifestUrl);
  assert.equal(manifestRequest.args.includes("--continue-at"), false);
  assert.equal(option(manifestRequest, "--proto"), "=https");
  assert.equal(fastqRequest.url, enaUrl);
  assert.equal(option(fastqRequest, "--continue-at"), "-");
});
