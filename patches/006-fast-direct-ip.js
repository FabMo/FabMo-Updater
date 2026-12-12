/*
 * Patch 006: Fast direct-connect IP (always-present 192.168.44.1)
 *
 * PROBLEM: On a direct PC cable the tool is not reachable at 192.168.44.1
 * until ~24s after power-on, because `direct-connection` (the static-IP
 * profile) is autoconnect-gated behind a failed DHCP attempt. By then the
 * engine has already bound port 80, so the boot splash is never visible on
 * the direct connection and the user sits there re-pinging.
 *
 * FIX (two coordinated parts):
 *   1. Add a STATIC 192.168.44.1/24 to `lan-connection` (keeps ipv4.method
 *      auto + may-fail yes), so 44.1 is present the instant eth0 activates
 *      (~13s) while DHCP still takes over on a real LAN.
 *   2. Replace network-monitor.sh with a LEASE-BASED monitor.
 *      Today nothing but the absence of a 192.168.44.x address on eth0 keeps
 *      dnsmasq from handing out 192.168.44.x leases: every file in
 *      /etc/dnsmasq.d is loaded whatever active-mode.conf points at, so the
 *      44.x range is always configured. With 44.1 always present that
 *      protection is gone and the tool would answer DHCP on a customer LAN.
 *      The new monitor therefore owns one more file,
 *      /etc/dnsmasq.d/fabmo-eth0-dhcp.conf, which holds
 *      "no-dhcp-interface=eth0" except while a direct cable has been
 *      positively confirmed (eth0 has only 44.1, no lease, for 8 s). This
 *      patch writes that file in its blocking form before anything else.
 *      The monitor is installed to /etc/fabmo and run via a systemd drop-in
 *      so it survives engine deploys that wipe /fabmo.
 *
 * NOT YET BENCH TESTED. See the test plan in the pull request; the gate is
 * a packet capture showing no DHCP offers from the tool on a real LAN.
 *
 * requiresReboot:true — apply() swaps the monitor in live (dnsmasq restarts,
 * eth0 is untouched) but does NOT reactivate eth0 (that risks dropping an
 * in-use direct link); the new profile takes effect at the next reboot or
 * cable replug.
 *
 * Coordinates with patch 002 (which only CREATES missing profiles, never
 * rewrites existing ones) and respects the chattr +i immutable protection on
 * lan-connection (unlock -> modify -> re-lock).
 */

var fs = require('fs-extra');
var log = require('../log').logger('patch-006');
var exec = require('child_process').execSync;
var path = require('path');

var PATCH_ID = '006-fast-direct-ip';
var PATCH_DESCRIPTION = 'Always-present 192.168.44.1 on eth0 + lease-based dnsmasq monitor (fast direct-connect / visible boot splash)';
var PATCH_VERSION = '2026-12-12';

var DIRECT_IP = '192.168.44.1';
var LAN_CONN = 'lan-connection';
var NM_CONNECTIONS_DIR = '/etc/NetworkManager/system-connections';
var LAN_CONN_FILE = path.join(NM_CONNECTIONS_DIR, LAN_CONN);

var RESOURCE_DIR = path.join(__dirname, 'resources', '006-fast-direct-ip');
var MONITOR_SRC = path.join(RESOURCE_DIR, 'network-monitor.sh');
var MONITOR_DEST = '/etc/fabmo/network-monitor.sh';
var SERVICE_DROPIN_DIR = '/etc/systemd/system/network-monitor.service.d';
var SERVICE_DROPIN = path.join(SERVICE_DROPIN_DIR, 'fabmo-fast-direct-ip.conf');

// Sentinel in the installed monitor so check() can tell our version apart.
var MONITOR_SENTINEL = 'lease-based, always-on';

// The explicit "no DHCP on eth0" switch the monitor owns. Blocking form here.
var ETH0_DHCP_CONF = '/etc/dnsmasq.d/fabmo-eth0-dhcp.conf';
var ETH0_DHCP_BLOCK = '# Written by network-monitor.sh (FabMo-Updater patch 006). Do not edit.\n' +
    '# eth0 may be on a real network: never hand out addresses there.\n' +
    'no-dhcp-interface=eth0\n';

var DROPIN_CONTENT = [
    '[Service]',
    // Clear the image/engine ExecStart, then point at our lease-based copy.
    'ExecStart=',
    'ExecStart=' + MONITOR_DEST,
    ''
].join('\n');

function lanConnHas44() {
    // True if lan-connection's profile already carries the static 44.1.
    try {
        var out = exec('nmcli -g ipv4.addresses connection show "' + LAN_CONN + '" 2>/dev/null').toString();
        return out.indexOf(DIRECT_IP + '/') !== -1;
    } catch (e) {
        // Fall back to reading the file (nmcli may be unavailable in check context)
        try {
            return fs.readFileSync(LAN_CONN_FILE, 'utf8').indexOf(DIRECT_IP + '/24') !== -1;
        } catch (e2) {
            return false;
        }
    }
}

function monitorInstalled() {
    try {
        if (fs.readFileSync(MONITOR_DEST, 'utf8').indexOf(MONITOR_SENTINEL) === -1) {
            return false;
        }
        return fs.readFileSync(SERVICE_DROPIN, 'utf8').indexOf(MONITOR_DEST) !== -1;
    } catch (e) {
        return false;
    }
}

function connectionExists(name) {
    try {
        exec('nmcli connection show "' + name + '" >/dev/null 2>&1');
        return true;
    } catch (e) {
        return false;
    }
}

function isImmutable(filePath) {
    try {
        return exec('lsattr "' + filePath + '" 2>/dev/null', { stdio: 'pipe' }).toString().indexOf('----i-') !== -1;
    } catch (e) {
        return false;
    }
}

function check() {
    try {
        // Only applicable where lan-connection exists (patch 002 ensures it,
        // and runs before us). If it's somehow absent, let 002 create it first.
        if (!connectionExists(LAN_CONN)) {
            log.info('  lan-connection not present yet — deferring (patch 002 creates it)');
            return false;
        }
        if (!lanConnHas44()) {
            log.info('  lan-connection is missing the static ' + DIRECT_IP);
            return true;
        }
        if (!monitorInstalled()) {
            log.info('  lease-based network-monitor not installed');
            return true;
        }
        return false;
    } catch (err) {
        log.warn('  Error during check: ' + err.message);
        return true; // safer to attempt apply
    }
}

function apply() {
    var errors = [];

    // --- Part 0: block DHCP on eth0 before the address can ever be present ---
    // If this cannot be written, do not go on: 44.1 without it is unsafe.
    try {
        if (!fs.existsSync(ETH0_DHCP_CONF)) {
            fs.writeFileSync(ETH0_DHCP_CONF, ETH0_DHCP_BLOCK, 'utf8');
            log.info('  ✓ Wrote ' + ETH0_DHCP_CONF + ' (DHCP on eth0 blocked)');
        }
    } catch (e) {
        return Promise.reject(new Error('Patch 006: could not write ' + ETH0_DHCP_CONF + ': ' + e.message));
    }

    // --- Part 1: install the lease-based monitor + service drop-in ---
    if (!monitorInstalled()) {
        try {
            fs.ensureDirSync(path.dirname(MONITOR_DEST));
            fs.copySync(MONITOR_SRC, MONITOR_DEST);
            fs.chmodSync(MONITOR_DEST, 0o755);
            log.info('  ✓ Installed lease-based monitor to ' + MONITOR_DEST);

            fs.ensureDirSync(SERVICE_DROPIN_DIR);
            fs.writeFileSync(SERVICE_DROPIN, DROPIN_CONTENT, 'utf8');
            log.info('  ✓ Installed network-monitor.service drop-in');

            // Switch to the new monitor now. It only rewrites dnsmasq files
            // and restarts dnsmasq; it never reactivates eth0, so a live
            // direct link is not dropped. It must be the one running before
            // the profile below can take effect (a cable replug is enough
            // to activate it, well before any reboot).
            exec('systemctl daemon-reload', { stdio: 'pipe' });
            exec('systemctl restart network-monitor.service', { stdio: 'pipe' });
        } catch (e) {
            log.error('  Failed to install lease-based monitor: ' + e.message);
            errors.push('monitor: ' + e.message);
        }
    }

    // --- Part 2: add static 44.1 to lan-connection (unlock -> modify -> relock) ---
    // Only once the new monitor is in place.
    if (monitorInstalled() && connectionExists(LAN_CONN) && !lanConnHas44()) {
        var wasImmutable = isImmutable(LAN_CONN_FILE);
        try {
            if (fs.existsSync(LAN_CONN_FILE)) {
                var backup = LAN_CONN_FILE + '.backup-' + PATCH_ID + '-' + Date.now();
                fs.copySync(LAN_CONN_FILE, backup);
                log.info('  Backed up lan-connection to ' + path.basename(backup));
            }
            if (wasImmutable) {
                exec('chattr -i "' + LAN_CONN_FILE + '"', { stdio: 'pipe' });
            }
            // Profile edit only — does NOT reactivate eth0. Takes effect on the
            // reboot this patch requests, bringing 44.1 up at carrier time.
            exec('nmcli connection modify "' + LAN_CONN + '"' +
                ' ipv4.method auto' +
                ' ipv4.may-fail yes' +
                ' +ipv4.addresses ' + DIRECT_IP + '/24' +
                ' connection.autoconnect yes' +
                ' connection.autoconnect-priority 10',
                { stdio: 'pipe' });
            log.info('  ✓ Added static ' + DIRECT_IP + ' to lan-connection');
        } catch (e) {
            log.error('  Failed to update lan-connection: ' + e.message);
            errors.push('lan-connection: ' + e.message);
        } finally {
            // Re-lock (nmcli rewrote the file as a new inode without the flag).
            try {
                exec('chattr +i "' + LAN_CONN_FILE + '"', { stdio: 'pipe' });
            } catch (e) {
                log.warn('  Could not re-apply immutable flag to lan-connection: ' + e.message);
            }
        }
    }

    if (errors.length > 0) {
        return Promise.reject(new Error('Patch 006 partial failure: ' + errors.join('; ')));
    }

    // Config written; let the updater's reboot bring eth0 up with 44.1 and
    // start the new monitor — avoids thrashing a live direct link.
    return Promise.resolve({ requiresReboot: true });
}

module.exports = {
    id: PATCH_ID,
    description: PATCH_DESCRIPTION,
    version: PATCH_VERSION,
    requiresReboot: true,
    check: check,
    apply: apply
};
