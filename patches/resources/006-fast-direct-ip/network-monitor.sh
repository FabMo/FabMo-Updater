#!/bin/bash
#
# network-monitor.sh  (lease-based, always-on 192.168.44.1)
#
# Installed by FabMo-Updater patch 006-fast-direct-ip.
#
# The eth0 profile (lan-connection) carries a STATIC 192.168.44.1/24 as well
# as DHCP, so the direct-cable address is there as soon as eth0 comes up.
# This script's only job is to decide whether the tool may hand out
# addresses on eth0:
#
#   ap-only : no DHCP on eth0. The default, and the answer whenever in doubt.
#   direct  : DHCP on eth0, for a PC cabled straight to the tool.
#
# THE RULE: never hand out addresses on a network that has its own DHCP
# server. Doing so takes PCs on that network off the internet (it has
# happened: after a power cut the tools came up before the office router,
# decided they were on a direct cable, and stayed that way).
#
#   * eth0 has no address / is down                     -> ap-only
#   * eth0 has an address other than 192.168.44.1       -> ap-only (it got a lease)
#   * eth0 has only 192.168.44.1 for CONFIRM checks
#       and a DHCP probe finds no other server          -> direct
#   * while in direct mode a probe runs every PROBE_SECONDS; the moment
#     another server answers                            -> ap-only, and
#     NetworkManager is told to try for a lease again
#
# So a router that was slow to start is noticed within PROBE_SECONDS, and
# the short lease in direct-mode.conf (2 minutes, no gateway, no DNS) means
# any PC that took an address from the tool in that window recovers by
# itself.
#
# HOW IT IS ENFORCED: dnsmasq loads every file in /etc/dnsmasq.d, so the
# active-mode.conf symlink alone does not stop the 192.168.44.x range being
# offered. This script owns /etc/dnsmasq.d/fabmo-eth0-dhcp.conf, which holds
# "no-dhcp-interface=eth0" in ap-only mode and only a comment in direct mode.
# If that file cannot be written in its blocking form, dnsmasq is stopped
# rather than left running unprotected.

INTERFACE="eth0"
DIRECT_IP="192.168.44.1"
LAN_PROFILE="lan-connection"
LOGFILE="/var/log/network_monitor.log"
ETH0_DHCP_CONF="/etc/dnsmasq.d/fabmo-eth0-dhcp.conf"
PROBE="/etc/fabmo/dhcp-probe.py"

POLL_SECONDS=2
# Consecutive "only 44.1, no lease" checks before a direct cable is considered.
# CONFIRM*POLL (=8s) must exceed NetworkManager's ipv4.dhcp-timeout (5s).
NO_LEASE_CONFIRM=4
PROBE_SECONDS=30        # how often to look for another DHCP server
SERVER_HOLD_SECONDS=600 # after one is seen, stay out of direct mode this long
KICK_SECONDS=300        # at most this often, ask NetworkManager to retry DHCP

LAST_MODE=""
NO_LEASE_COUNT=0
LAST_PROBE=0
SERVER_SEEN_UNTIL=0
LAST_KICK=-1000000  # so the first sighting always asks NetworkManager to retry
PROBE_BROKEN_LOGGED=0

log() { /bin/echo "$(/bin/date) - $1" >> "$LOGFILE"; }
now() { /bin/date +%s; }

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

# Look for another DHCP server on eth0.
# Returns 0 = found, 1 = none, 2 = the probe could not run.
probe_for_server() {
    LAST_PROBE=$(now)
    /usr/bin/python3 "$PROBE" "$INTERFACE" "$DIRECT_IP" 3 >/dev/null 2>&1
    RC=$?
    if [ "$RC" -ge 2 ] && [ "$PROBE_BROKEN_LOGGED" -eq 0 ]; then
        log "WARNING: DHCP probe could not run (exit $RC); deciding on the lease test alone"
        PROBE_BROKEN_LOGGED=1
    fi
    return "$RC"
}

# Another DHCP server is on this cable: stop serving, and get a lease from it.
server_seen() {
    T=$(now)
    if [ "$T" -ge "$SERVER_SEEN_UNTIL" ]; then
        log "Another DHCP server answered on $INTERFACE: this is a network, not a direct cable"
    fi
    SERVER_SEEN_UNTIL=$((T + SERVER_HOLD_SECONDS))
    NO_LEASE_COUNT=0
    set_mode "ap-only"
    if [ $((T - LAST_KICK)) -ge "$KICK_SECONDS" ]; then
        LAST_KICK=$T
        log "Asking NetworkManager to retry DHCP on $INTERFACE"
        /usr/bin/nmcli -w 20 connection up "$LAN_PROFILE" ifname "$INTERFACE" >/dev/null 2>&1 &
    fi
}

log "Starting network monitor (lease-based, always-on ${DIRECT_IP})."

# Fail safe: begin in ap-only so eth0 is never served DHCP until a direct cable
# (only-44.1, no lease, no other server) has been positively confirmed.
set_mode "ap-only"

while true; do
    ADDRS="$(eth0_addrs)"
    T=$(now)

    if [ -z "$ADDRS" ]; then
        # eth0 down / no address / transitioning. A new cable may be a new
        # network, so forget what was seen on the old one.
        NO_LEASE_COUNT=0
        SERVER_SEEN_UNTIL=0
        set_mode "ap-only"
    elif /bin/echo "$ADDRS" | /bin/grep -qv "^${DIRECT_IP}$"; then
        # An address other than 44.1 = DHCP lease = real network
        NO_LEASE_COUNT=0
        set_mode "ap-only"
    elif [ "$T" -lt "$SERVER_SEEN_UNTIL" ]; then
        # Only 44.1, but a DHCP server was seen here recently. Stay out of
        # direct mode; keep looking so the hold is renewed while it is there.
        set_mode "ap-only"
        if [ $((T - LAST_PROBE)) -ge "$PROBE_SECONDS" ]; then
            if probe_for_server; then
                server_seen
            fi
        fi
    else
        # Only 44.1 and no server seen: likely a direct PC cable.
        NO_LEASE_COUNT=$((NO_LEASE_COUNT + 1))
        if [ "$NO_LEASE_COUNT" -ge "$NO_LEASE_CONFIRM" ]; then
            if [ "$LAST_MODE" != "direct" ] || [ $((T - LAST_PROBE)) -ge "$PROBE_SECONDS" ]; then
                if probe_for_server; then
                    server_seen
                else
                    set_mode "direct"
                fi
            fi
        fi
    fi

    sleep "$POLL_SECONDS"
done
