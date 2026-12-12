#!/usr/bin/python3
"""
dhcp-probe.py <interface> [own-address] [seconds]

Is there a DHCP server on the network this interface is plugged into?

Sends one DHCPDISCOVER and listens for offers. An offer from own-address
(the tool's own dnsmasq, default 192.168.44.1) does not count. It never
requests or takes a lease.

Exit status:
  0  another DHCP server answered  -> this is a real network, not a direct cable
  1  nothing answered
  2  the probe itself could not run (treat as "unknown")

Used by network-monitor.sh (FabMo-Updater patch 006) so the tool never hands
out addresses on a network that has its own DHCP server, including one whose
server was slow to come up after a power cut.
"""
import os
import select
import socket
import struct
import sys
import time

MAGIC = b'\x63\x82\x53\x63'


def mac_of(interface):
    with open('/sys/class/net/%s/address' % interface) as f:
        return bytes.fromhex(f.read().strip().replace(':', ''))


def build_discover(mac, xid):
    packet = struct.pack('!BBBBIHH', 1, 1, 6, 0, xid, 0, 0x8000)  # broadcast flag: reply to everyone
    packet += b'\x00' * 16                   # ciaddr, yiaddr, siaddr, giaddr
    packet += mac + b'\x00' * 10             # chaddr
    packet += b'\x00' * 192                  # sname, file
    packet += MAGIC
    packet += b'\x35\x01\x01'                # message type: DISCOVER
    packet += b'\x3d\x07\x01' + mac          # client identifier
    packet += b'\x37\x02\x01\x03'            # ask for subnet mask, router
    packet += b'\xff'
    return packet.ljust(300, b'\x00')


def parse_offer(data, xid):
    """Return the offering server's address, or None if this is not an offer to us."""
    if len(data) < 240 or data[0] != 2 or data[236:240] != MAGIC:
        return None
    if struct.unpack('!I', data[4:8])[0] != xid:
        return None
    server = None
    message_type = None
    i = 240
    while i < len(data):
        code = data[i]
        if code == 255:
            break
        if code == 0:
            i += 1
            continue
        if i + 1 >= len(data):
            break
        length = data[i + 1]
        value = data[i + 2:i + 2 + length]
        if code == 53 and length == 1:
            message_type = value[0]
        elif code == 54 and length == 4:
            server = socket.inet_ntoa(value)
        i += 2 + length
    if message_type != 2:                    # OFFER
        return None
    return server or socket.inet_ntoa(data[20:24]) or 'unknown'


def probe(interface, own_address, seconds):
    mac = mac_of(interface)
    xid = struct.unpack('!I', os.urandom(4))[0]
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, interface.encode() + b'\x00')
        sock.bind(('0.0.0.0', 68))
        discover = build_discover(mac, xid)
        deadline = time.monotonic() + seconds
        next_send = 0.0
        while True:
            now = time.monotonic()
            if now >= deadline:
                return None
            if now >= next_send:             # send twice: the first can be lost as a link settles
                sock.sendto(discover, ('255.255.255.255', 67))
                next_send = now + seconds / 2.0
            ready, _, _ = select.select([sock], [], [], min(0.5, deadline - now))
            if not ready:
                continue
            data, _ = sock.recvfrom(2048)
            server = parse_offer(data, xid)
            if server and server != own_address:
                return server
    finally:
        sock.close()


def main(argv):
    if len(argv) < 2:
        print(__doc__.strip())
        return 2
    interface = argv[1]
    own_address = argv[2] if len(argv) > 2 else '192.168.44.1'
    seconds = float(argv[3]) if len(argv) > 3 else 3.0
    try:
        server = probe(interface, own_address, seconds)
    except Exception as e:                   # no permission, no such interface, port refused...
        print('probe failed: %s' % e)
        return 2
    if server:
        print('DHCP server found: %s' % server)
        return 0
    print('no DHCP server answered')
    return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
