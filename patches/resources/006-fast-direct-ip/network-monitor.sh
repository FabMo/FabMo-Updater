#!/bin/bash
#
# network-monitor.sh  (lease-based dnsmasq mode selector — fast-direct-IP)
#
# Installed by FabMo-Updater patch 006-fast-direct-ip.
#
# The eth0 profile (lan-connection) now carries a STATIC 192.168.44.1/24 in
# addition to DHCP (ipv4.method=auto + may-fail=yes), so the direct-connect IP
# is present the instant eth0 activates — the tool is reachable at
# 192.168.44.1 (and the boot splash is visible) in ~13s instead of ~24s on a
# direct PC cable, with DHCP still taking over when plugged into a real LAN.
#
# Because 192.168.44.1 is now ALWAYS present, we can no longer decide "direct
# vs LAN" by "does eth0 have 44.1". This monitor's ONLY job is to choose the
# dnsmasq mode safely, keyed on whether eth0 obtained a DHCP LEASE:
#
#   - ap-only  : serve DHCP ONLY on the AP (wlan0_ap). eth0 is left alone.
#   - direct   : also serve DHCP on eth0 — for a PC cabled directly in.
#
# ROGUE-DHCP SAFETY (the cardinal rule): never serve DHCP onto a real/customer
# LAN. The monitor is fail-safe toward ap-only:
#   * no IPv4 address yet / interface down / transitioning  -> ap-only
#   * an address OTHER than 44.1 present (a DHCP lease)      -> ap-only
#   * ONLY 44.1 present, for CONFIRM consecutive checks      -> direct
# The confirm window (CONFIRM * POLL seconds) is longer than NetworkManager's
# DHCP timeout, so a real LAN's lease always lands before we would ever switch
# to direct-mode — eth0 is never served DHCP during the DHCP-acquisition gap.
#
# HOW THE MODE IS ENFORCED: dnsmasq loads every file in /etc/dnsmasq.d, so the
# active-mode.conf symlink alone does not stop the 192.168.44.x range being
# offered. This monitor owns /etc/dnsmasq.d/fabmo-eth0-dhcp.conf, which holds
# "no-dhcp-interface=eth0" in ap-only mode and only a comment in direct mode.
# If that file cannot be written in its blocking form, dnsmasq is stopped
# rather than left running unprotected.

INTERFACE="eth0"
DIRECT_IP="192.168.44.1"
LOGFILE="/var/log/network_monitor.log"

POLL_SECONDS=2
# Consecutive "only 44.1, no lease" checks required before serving DHCP on
# eth0. CONFIRM*POLL (=8s) must exceed NetworkManager's ipv4.dhcp-timeout (5s).
NO_LEASE_CONFIRM=4

ETH0_DHCP_CONF="/etc/dnsmasq.d/fabmo-eth0-dhcp.conf"

LAST_MODE=""
NO_LEASE_COUNT=0

log() { /bin/echo "$(/bin/date) - $1" >> "$LOGFILE"; }

# Echo all IPv4 addresses on eth0 (one per line), empty if none.
eth0_addrs() {
    /usr/sbin/ip -4 addr show "$INTERFACE" 2>/dev/null \
        | /bin/grep 'inet ' | /usr/bin/awk '{print $2}' | /usr/bin/cut -d/ -f1
}

set_mode() {
    MODE="$1"
    if [ "$MODE" = "$LAST_MODE" ]; then
        return
    fi
    if [ "$MODE" = "direct" ]; then
        log "Switching dnsmasq to DIRECT mode (serve DHCP on eth0 + AP)"
        /usr/bin/printf '%s\n' \
            "# Written by network-monitor.sh (FabMo-Updater patch 006). Do not edit." \
            "# Direct cable confirmed: DHCP on eth0 allowed." > "$ETH0_DHCP_CONF"
        /bin/ln -sf /etc/dnsmasq.d/direct-mode.conf /etc/dnsmasq.d/active-mode.conf
    else
        log "Switching dnsmasq to AP-ONLY mode (no DHCP on eth0)"
        /usr/bin/printf '%s\n' \
            "# Written by network-monitor.sh (FabMo-Updater patch 006). Do not edit." \
            "# eth0 may be on a real network: never hand out addresses there." \
            "no-dhcp-interface=eth0" > "$ETH0_DHCP_CONF"
        if ! /bin/grep -q '^no-dhcp-interface=eth0$' "$ETH0_DHCP_CONF" 2>/dev/null; then
            log "ERROR: could not block DHCP on eth0; stopping dnsmasq"
            /usr/bin/systemctl stop dnsmasq
            return
        fi
        /bin/ln -sf /etc/dnsmasq.d/ap-only.conf /etc/dnsmasq.d/active-mode.conf
    fi
    /usr/bin/systemctl restart dnsmasq
    LAST_MODE="$MODE"
}

log "Starting network monitor (lease-based, always-on ${DIRECT_IP})."

# Fail safe: begin in ap-only so eth0 is never served DHCP until a direct cable
# (only-44.1, no lease) has been positively confirmed.
set_mode "ap-only"

while true; do
    ADDRS="$(eth0_addrs)"

    if [ -z "$ADDRS" ]; then
        # eth0 down / no address / transitioning -> fail-safe
        NO_LEASE_COUNT=0
        set_mode "ap-only"
    elif /bin/echo "$ADDRS" | /bin/grep -qv "^${DIRECT_IP}$"; then
        # An address other than 44.1 = DHCP lease = real network -> never serve eth0
        NO_LEASE_COUNT=0
        set_mode "ap-only"
    else
        # Only 44.1 present: likely a direct PC cable. Confirm before serving.
        NO_LEASE_COUNT=$((NO_LEASE_COUNT + 1))
        if [ "$NO_LEASE_COUNT" -ge "$NO_LEASE_CONFIRM" ]; then
            set_mode "direct"
        fi
    fi

    sleep "$POLL_SECONDS"
done
