/*
 * Package download (fmp/download.js): one download at a time, verified
 * against the registry md5, and never a partial file at the final path.
 * Run with: node --test test/
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { download } = require('../fmp/download');

const BODY = crypto.randomBytes(256 * 1024);
const MD5 = crypto.createHash('md5').update(BODY).digest('hex');

// A server that sends BODY in two halves with a pause between, so a test can
// act while a download is under way. mode "stall" never sends the second half.
function serve(mode) {
    let hits = 0;
    const server = http.createServer(function (req, res) {
        hits += 1;
        res.writeHead(200, { 'Content-Length': BODY.length });
        res.write(BODY.subarray(0, BODY.length / 2));
        if (mode === 'stall') { return; }
        setTimeout(function () { res.end(BODY.subarray(BODY.length / 2)); }, 150);
    });
    return new Promise(function (resolve) {
        server.listen(0, '127.0.0.1', function () {
            resolve({
                url: 'http://127.0.0.1:' + server.address().port + '/pkg.fmp',
                hits: function () { return hits; },
                close: function () { server.closeAllConnections(); server.close(); },
            });
        });
    });
}

function tmpFile() {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fmp-dl-')), 'update.fmp');
}

test('downloads, verifies and leaves no .part file', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        const r = await download(s.url, MD5, f);
        assert.strictEqual(r.downloaded, true);
        assert.ok(fs.readFileSync(f).equals(BODY));
        assert.strictEqual(fs.existsSync(f + '.part'), false);
    } finally { s.close(); }
});

test('a second request for the same package joins the running download', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        const first = download(s.url, MD5, f);
        await new Promise(function (r) { setTimeout(r, 50); }); // first is mid-download
        const second = download(s.url, MD5, f);
        await Promise.all([first, second]);
        assert.strictEqual(s.hits(), 1, 'only one request reached the server');
        assert.ok(fs.readFileSync(f).equals(BODY));
    } finally { s.close(); }
});

test('a request for a different package while one is running is refused', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        const first = download(s.url, MD5, f);
        await assert.rejects(download(s.url + '?other', MD5, f), /in progress/);
        await first;
    } finally { s.close(); }
});

test('a package already in place and verified is not fetched again', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        await download(s.url, MD5, f);
        const r = await download(s.url, MD5, f);
        assert.strictEqual(r.downloaded, false);
        assert.strictEqual(s.hits(), 1);
    } finally { s.close(); }
});

test('a wrong md5 is rejected and nothing is left at the final path', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        await assert.rejects(download(s.url, '0'.repeat(32), f), /damaged/);
        assert.strictEqual(fs.existsSync(f), false);
        assert.strictEqual(fs.existsSync(f + '.part'), false);
    } finally { s.close(); }
});

test('a bad download does not replace a good package already in place', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        fs.writeFileSync(f, 'previous good package');
        await assert.rejects(download(s.url, '0'.repeat(32), f), /damaged/);
        assert.strictEqual(fs.readFileSync(f, 'utf8'), 'previous good package');
    } finally { s.close(); }
});

test('a stalled connection is given up on, and the next attempt can run', async function () {
    const stalled = await serve('stall');
    const good = await serve();
    const f = tmpFile();
    try {
        await assert.rejects(download(stalled.url, MD5, f, { stallTimeoutMs: 200 }), /stalled/);
        assert.strictEqual(fs.existsSync(f + '.part'), false);
        const r = await download(good.url, MD5, f);
        assert.strictEqual(r.downloaded, true);
    } finally { stalled.close(); good.close(); }
});

test('without an md5 the package is still downloaded', async function () {
    const s = await serve();
    const f = tmpFile();
    try {
        const r = await download(s.url, undefined, f);
        assert.strictEqual(r.downloaded, true);
        assert.ok(fs.readFileSync(f).equals(BODY));
    } finally { s.close(); }
});
