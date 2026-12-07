/*
 * download.js
 *
 * Downloads an update package to a fixed place on disk, safely.
 *
 * The package always lands at the same path, and a download on a shop
 * connection can run for many minutes -- longer than the request that asked
 * for it is kept open. Someone then asks again. So:
 *
 *  - One download at a time. A second request for the same url joins the one
 *    that is running; it never starts a second writer on the same file. A
 *    request for a different url while one is running is refused.
 *  - The data goes to "<file>.part" and is moved into place only once it is
 *    complete and (when the registry gives an md5) verified. The final path
 *    never holds a partial or damaged package.
 *  - A package that is already in place and verifies is not fetched again.
 *  - A connection that goes quiet is given up on, so one dead download cannot
 *    block every later attempt.
 */
var fs = require('fs');
var crypto = require('crypto');
var axios = require('axios');

// Give up when no data has arrived for this long
var STALL_TIMEOUT_MS = 90 * 1000;

// The download that is running now: { url, promise } (null when idle)
var inflight = null;

// How far the running (or last) download has got, for whoever is waiting on it
var progress = { url: null, received: 0, total: null };

function md5OfFile(filename) {
    return new Promise(function (resolve, reject) {
        var hash = crypto.createHash('md5');
        fs.createReadStream(filename)
            .on('error', reject)
            .on('data', function (d) { hash.update(d); })
            .on('end', function () { resolve(hash.digest('hex')); });
    });
}

function normalizeMd5(md5) {
    return typeof md5 === 'string' && /^[0-9a-f]{32}$/i.test(md5.trim()) ? md5.trim().toLowerCase() : null;
}

function removeQuietly(filename) {
    try { fs.unlinkSync(filename); } catch (e) { /* not there */ }
}

// True if `filename` exists and has the expected md5. Without an md5 to check
// against, a file on disk proves nothing.
function alreadyHave(filename, md5) {
    if (!md5 || !fs.existsSync(filename)) { return Promise.resolve(false); }
    return md5OfFile(filename).then(
        function (actual) { return actual === md5; },
        function () { return false; }
    );
}

function fetchToFile(url, md5, filename, options) {
    var partname = filename + '.part';
    var stallMs = options.stallTimeoutMs || STALL_TIMEOUT_MS;
    var log = options.log;

    return new Promise(function (resolve, reject) {
        var controller = new AbortController();
        var stallTimer = null;
        var settled = false;
        var file = null;

        function fail(err) {
            if (settled) { return; }
            settled = true;
            clearTimeout(stallTimer);
            controller.abort();
            if (file) { file.destroy(); }
            removeQuietly(partname);
            reject(err);
        }

        function touch() {
            clearTimeout(stallTimer);
            stallTimer = setTimeout(function () {
                fail(new Error('Download stalled: no data for ' + Math.round(stallMs / 1000) + ' seconds'));
            }, stallMs);
        }

        touch();
        axios({ method: 'get', url: url, responseType: 'stream', signal: controller.signal })
            .then(function (response) {
                if (settled) { return; }
                if (response.status !== 200) {
                    return fail(new Error(response.status + ' ' + response.statusText));
                }
                var hash = crypto.createHash('md5');
                var total = parseInt(response.headers && response.headers['content-length'], 10);
                progress = { url: url, received: 0, total: isFinite(total) ? total : null };
                file = fs.createWriteStream(partname);
                file.on('error', fail);
                response.data.on('error', fail);
                response.data.on('data', function (chunk) {
                    hash.update(chunk);
                    progress.received += chunk.length;
                    touch();
                });
                response.data.pipe(file);
                file.on('finish', function () {
                    if (settled) { return; }
                    clearTimeout(stallTimer);
                    var actual = hash.digest('hex');
                    if (md5 && actual !== md5) {
                        return fail(new Error('Downloaded package is damaged (md5 ' + actual + ', expected ' + md5 + ')'));
                    }
                    if (!md5 && log) {
                        log.warn('No md5 given for ' + url + '; the download cannot be verified.');
                    }
                    fs.rename(partname, filename, function (err) {
                        if (err) { return fail(err); }
                        settled = true;
                        resolve({ filename: filename, md5: actual, downloaded: true });
                    });
                });
            })
            .catch(fail);
    });
}

// Download `url` to `filename`. Resolves with { filename, md5, downloaded }
// (downloaded is false when a verified copy was already in place).
//   md5     - expected md5 (hex) from the package registry, if it gives one
//   options - { log, stallTimeoutMs }
function download(url, md5, filename, options) {
    options = options || {};
    md5 = normalizeMd5(md5);

    if (inflight) {
        if (inflight.url === url && inflight.filename === filename) {
            if (options.log) { options.log.info('Download of ' + url + ' is already running; waiting for it.'); }
            return inflight.promise;
        }
        return Promise.reject(new Error('Another package download is in progress. Try again when it has finished.'));
    }

    var promise = alreadyHave(filename, md5).then(function (have) {
        if (have) {
            if (options.log) { options.log.info('Package already downloaded and verified: ' + filename); }
            return { filename: filename, md5: md5, downloaded: false };
        }
        return fetchToFile(url, md5, filename, options);
    });

    inflight = { url: url, filename: filename, promise: promise };
    var clear = function () { if (inflight && inflight.promise === promise) { inflight = null; } };
    promise.then(clear, clear);
    return promise;
}

exports.download = download;
exports.progress = function () { return { url: progress.url, received: progress.received, total: progress.total }; };
exports.busy = function () { return !!inflight; };
exports.md5OfFile = md5OfFile;
