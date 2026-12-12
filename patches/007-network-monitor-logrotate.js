/*
 * Patch 007: Rotate the network monitor's log
 *
 * network-monitor.sh appends several lines to /var/log/network_monitor.log
 * every five seconds, for as long as the tool is on, and nothing ever trims
 * the file. A bench unit reached 476 MB (8 million lines) in seven months.
 * On a tool that runs for years this is a slow way to fill the SD card.
 *
 * This installs a logrotate rule: when the file passes 2 MB it is rotated,
 * the last four are kept, compressed. The monitor reopens the file for every
 * line it writes, so a plain rename-and-recreate rotation is safe.
 *
 * The existing oversized file is left to logrotate's own nightly run, which
 * compresses it in the background; nothing heavy happens during updater
 * start.
 *
 * (Numbered 007 because 006 is taken by the fast-direct-ip patch, open as a
 * separate pull request.)
 */

var fs = require('fs-extra');
var log = require('../log').logger('patch-007');
var execSync = require('child_process').execSync;

var PATCH_ID = '007-network-monitor-logrotate';
var PATCH_DESCRIPTION = 'Rotate /var/log/network_monitor.log (2 MB, keep 4, compressed)';
var PATCH_VERSION = '2026-12-12';

var RULE_FILE = '/etc/logrotate.d/fabmo-network-monitor';
var RULE = [
    '# Installed by FabMo-Updater patch 007. Do not edit: it is rewritten if changed.',
    '/var/log/network_monitor.log {',
    '    size 2M',
    '    rotate 4',
    '    compress',
    '    missingok',
    '    notifempty',
    '    create 0644 root root',
    '}',
    ''
].join('\n');

function logrotateInstalled() {
    try {
        execSync('command -v logrotate', { stdio: 'pipe', shell: '/bin/sh' });
        return true;
    } catch (e) {
        return false;
    }
}

function check() {
    if (!logrotateInstalled()) {
        log.info('  logrotate is not installed on this system; nothing to do');
        return false;
    }
    try {
        return fs.readFileSync(RULE_FILE, 'utf8') !== RULE;
    } catch (e) {
        return true; // no rule yet
    }
}

function apply() {
    try {
        fs.writeFileSync(RULE_FILE, RULE, { encoding: 'utf8', mode: 0o644 });
        // logrotate ignores rule files that are group- or world-writable
        fs.chmodSync(RULE_FILE, 0o644);
        // Ask logrotate to parse it; a rule it rejects would also stop it
        // rotating everything else in /etc/logrotate.d.
        try {
            execSync('logrotate -d ' + RULE_FILE, { stdio: 'pipe' });
        } catch (e) {
            fs.removeSync(RULE_FILE);
            return Promise.reject(new Error('logrotate rejected the rule; removed it: ' + e.message));
        }
        log.info('  ✓ Installed ' + RULE_FILE);
        return Promise.resolve({ requiresReboot: false });
    } catch (e) {
        return Promise.reject(new Error('Could not install ' + RULE_FILE + ': ' + e.message));
    }
}

module.exports = {
    id: PATCH_ID,
    description: PATCH_DESCRIPTION,
    version: PATCH_VERSION,
    requiresReboot: false,
    check: check,
    apply: apply
};
