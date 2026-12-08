"""The deny-all observer: runs a command in a network namespace where nothing can leave, and records every attempt.

usage (as an unprivileged user; `unshare -rn` makes us root of a fresh user + network namespace):

    unshare -rn python3 -I observe.py <run-dir> --selftest <cmd...> -- <scenario cmd...>

What it sets up inside the namespace, with no tool but Python's standard library (the CI runner has no `ip`,
`iptables`, `tcpdump` or `strace`, and no root):

- `lo` up, plus a `local 0.0.0.0/0` and `local ::/0` route on it (AnyIP): every address is this host, so a connection
  to ANY address, by name or by number, lands on loopback instead of failing unseen with ENETUNREACH.
- A packet log: an AF_PACKET socket on `lo` sees every TCP SYN, UDP datagram and ICMP message that leaves a process.
- A DNS sink on port 53 (UDP and TCP, every address): logs each query name and answers A with a fake 10.99.x.y per
  name (AAAA: no address), so a resolved host goes on to connect and shows what it would have sent.
- TCP sinks on 80 and 443 (every address): log the HTTP request line and Host, or the TLS SNI, then hang up.
- Listening sockets, polled from /proc/net: impactd never listens on a TCP port.

Allowed are only connections to 127.0.0.1 on the ports the scenario lists in `<run-dir>/allowed.json` (the mocked
Impact /v1, the mocked API and the mocked relay). The self-test runs first and must be seen (a name lookup, TCP to an
IPv4 and an IPv6 literal on odd ports, UDP), or the observer is blind and the run fails. Then the scenario runs; its
phases (`<run-dir>/phases.jsonl`) label the records. Exit status: 0 only when the self-test was seen, the scenario
passed, and nothing outside the allowlist was attempted. Every record is in `<run-dir>/records.jsonl`.
"""

import fcntl
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time

run_dir = sys.argv[1]
rest = sys.argv[2:]
if not rest or rest[0] != "--selftest" or "--" not in rest:
    sys.exit("usage: observe.py <run-dir> --selftest <cmd...> -- <scenario cmd...>")
selftest_cmd = rest[1 : rest.index("--")]
scenario_cmd = rest[rest.index("--") + 1 :]
os.makedirs(run_dir, exist_ok=True)
RECORDS = os.path.join(run_dir, "records.jsonl")
open(RECORDS, "w").close()
lock = threading.Lock()
records: list[dict] = []


def record(kind: str, **fields) -> None:
    entry = {"t": time.time(), "kind": kind, **fields}
    with lock:
        records.append(entry)
        with open(RECORDS, "a") as f:
            f.write(json.dumps(entry) + "\n")


# --- the namespace's network: lo up, every address local --------------------------------------------------------

SIOCGIFFLAGS, SIOCSIFFLAGS, IFF_UP = 0x8913, 0x8914, 0x1


def lo_up() -> None:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    ifr = fcntl.ioctl(s, SIOCGIFFLAGS, struct.pack("16sh14x", b"lo", 0))
    flags = struct.unpack("16sh14x", ifr)[1]
    fcntl.ioctl(s, SIOCSIFFLAGS, struct.pack("16sh14x", b"lo", flags | IFF_UP))
    s.close()


def anyip_route(family: int) -> None:
    """`ip route add local <0.0.0.0/0|::/0> dev lo table local`, over rtnetlink."""
    RTM_NEWROUTE, NLM_F_REQUEST, NLM_F_ACK, NLM_F_EXCL, NLM_F_CREATE = 24, 1, 4, 0x200, 0x400
    RT_TABLE_LOCAL, RTPROT_BOOT, RT_SCOPE_HOST, RTN_LOCAL, RTA_OIF = 255, 3, 254, 2, 4
    rtmsg = struct.pack("BBBBBBBBI", family, 0, 0, 0, RT_TABLE_LOCAL, RTPROT_BOOT, RT_SCOPE_HOST, RTN_LOCAL, 0)
    oif = struct.pack("HHI", 8, RTA_OIF, socket.if_nametoindex("lo"))
    body = rtmsg + oif
    header = struct.pack("IHHII", 16 + len(body), RTM_NEWROUTE, NLM_F_REQUEST | NLM_F_ACK | NLM_F_EXCL | NLM_F_CREATE, 1, 0)
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
    s.send(header + body)
    reply = s.recv(4096)
    s.close()
    error = struct.unpack("i", reply[16:20])[0]
    if error != 0:
        raise OSError(-error, f"adding the AnyIP route for family {family}: {os.strerror(-error)}")


# --- the packet log ------------------------------------------------------------------------------------------------

ETH_P_ALL, PACKET_OUTGOING = 0x0003, 4


def addr6(raw: bytes) -> str:
    return socket.inet_ntop(socket.AF_INET6, raw)


def packet_log(ready: threading.Event) -> None:
    s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
    s.bind(("lo", 0))
    ready.set()
    while True:
        frame, address = s.recvfrom(65535)
        if address[2] != PACKET_OUTGOING:  # loopback shows each packet twice: count it once, as it leaves
            continue
        ethertype = struct.unpack("!H", frame[12:14])[0]
        if ethertype == 0x0800:
            ip = frame[14:]
            ihl = (ip[0] & 0x0F) * 4
            proto, src, dst = ip[9], socket.inet_ntoa(ip[12:16]), socket.inet_ntoa(ip[16:20])
            l4 = ip[ihl:]
            family = 4
        elif ethertype == 0x86DD:
            ip = frame[14:]
            proto, src, dst = ip[6], addr6(ip[8:24]), addr6(ip[24:40])
            l4 = ip[40:]
            family = 6
        else:
            record("packet", proto=f"ethertype-{ethertype:#06x}")
            continue
        if proto == 6:  # TCP: a connection attempt is a SYN without ACK
            sport, dport = struct.unpack("!HH", l4[0:4])
            flags = l4[13]
            if flags & 0x02 and not flags & 0x10:
                record("syn", family=family, src=src, dst=dst, dport=dport, sport=sport)
        elif proto == 17:  # UDP: every datagram but the DNS sink's own answers
            sport, dport = struct.unpack("!HH", l4[0:4])
            if sport != 53:
                record("udp", family=family, src=src, dst=dst, dport=dport, sport=sport)
        elif proto in (1, 58):  # ICMP: not the kernel's port-unreachable answers
            kind = l4[0]
            if not ((proto == 1 and kind == 3) or (proto == 58 and kind == 1)):
                record("icmp", family=family, src=src, dst=dst, type=kind)
        else:
            record("packet", family=family, src=src, dst=dst, proto=proto)


# --- the DNS sink --------------------------------------------------------------------------------------------------

names: dict[str, str] = {}


def fake_ip(name: str) -> str:
    with lock:
        if name not in names:
            n = len(names) + 2
            names[name] = f"10.99.{n // 250}.{n % 250 + 1}"
        return names[name]


def dns_name(data: bytes) -> tuple[str, int, int]:
    i, labels = 12, []
    while data[i]:
        length = data[i]
        labels.append(data[i + 1 : i + 1 + length].decode("ascii", "replace"))
        i += 1 + length
    qtype = struct.unpack("!H", data[i + 1 : i + 3])[0]
    return ".".join(labels).lower(), qtype, i + 5


def dns_answer(data: bytes, via: str, dst: str) -> bytes:
    name, qtype, end = dns_name(data)
    record("dns", via=via, name=name, qtype={1: "A", 28: "AAAA"}.get(qtype, qtype), dst=dst)
    question = data[12:end]
    if qtype == 1:
        answer = b"\xc0\x0c" + struct.pack("!HHIH", 1, 1, 5, 4) + socket.inet_aton(fake_ip(name))
        return data[:2] + b"\x81\x80" + struct.pack("!HHHH", 1, 1, 0, 0) + question + answer
    return data[:2] + b"\x81\x80" + struct.pack("!HHHH", 1, 0, 0, 0) + question


def dns_udp(family: int) -> None:
    """Answers from the address the query went to (IP_PKTINFO), as a resolver checks."""
    s = socket.socket(family, socket.SOCK_DGRAM)
    if family == socket.AF_INET6:
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_RECVPKTINFO, 1)
        s.bind(("::", 53))
    else:
        s.setsockopt(socket.IPPROTO_IP, socket.IP_PKTINFO, 1)
        s.bind(("0.0.0.0", 53))
    while True:
        data, ancillary, _, peer = s.recvmsg(4096, socket.CMSG_SPACE(64))
        reply_info, dst = [], "?"
        for level, kind, value in ancillary:
            if level == socket.IPPROTO_IP and kind == socket.IP_PKTINFO:
                to = value[8:12]
                dst = socket.inet_ntoa(to)
                reply_info = [(socket.IPPROTO_IP, socket.IP_PKTINFO, struct.pack("i4s4s", 0, to, b"\0" * 4))]
            elif level == socket.IPPROTO_IPV6 and kind == socket.IPV6_PKTINFO:
                dst = addr6(value[0:16])
                reply_info = [(socket.IPPROTO_IPV6, socket.IPV6_PKTINFO, value[0:16] + struct.pack("i", 0))]
        try:
            s.sendmsg([dns_answer(data, "udp", dst)], reply_info, 0, peer)
        except Exception as error:  # a malformed query is still logged by the packet log
            record("sink-error", sink="dns-udp", error=str(error))


# --- TCP sinks (53, 80, 443) ---------------------------------------------------------------------------------------


def tls_sni(hello: bytes) -> str | None:
    try:
        if hello[0] != 0x16 or hello[5] != 0x01:
            return None
        i = 9 + 2 + 32  # record header, handshake header, version, random
        i += 1 + hello[i]  # session id
        i += 2 + struct.unpack("!H", hello[i : i + 2])[0]  # cipher suites
        i += 1 + hello[i]  # compression methods
        end = i + 2 + struct.unpack("!H", hello[i : i + 2])[0]
        i += 2
        while i < end:
            kind, length = struct.unpack("!HH", hello[i : i + 4])
            if kind == 0:
                name_length = struct.unpack("!H", hello[i + 7 : i + 9])[0]
                return hello[i + 9 : i + 9 + name_length].decode("ascii", "replace")
            i += 4 + length
    except (IndexError, struct.error):
        pass
    return None


def tcp_client(conn: socket.socket, port: int) -> None:
    try:
        conn.settimeout(3)
        local = conn.getsockname()
        head = b""
        try:
            while len(head) < 4096:
                piece = conn.recv(4096)
                if not piece:
                    break
                head += piece
                if port == 53 and len(head) >= 2 + struct.unpack("!H", head[:2])[0]:
                    break
                if port != 53 and (b"\r\n\r\n" in head or (head[:1] == b"\x16" and len(head) > 5)):
                    break
        except socket.timeout:
            pass
        fields: dict = {"dst": local[0], "dport": port, "bytes": len(head)}
        if port == 53 and len(head) > 14:
            dns_answer(head[2:], "tcp", local[0])
        elif head[:1] == b"\x16":
            fields["sni"] = tls_sni(head)
        elif head:
            lines = head.split(b"\r\n")
            fields["request"] = lines[0][:200].decode("latin-1")
            fields["host"] = next((l[5:].strip().decode("latin-1") for l in lines if l.lower().startswith(b"host:")), None)
        record("sink", **fields)
    finally:
        conn.close()


def tcp_sink(family: int, port: int) -> None:
    s = socket.socket(family, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if family == socket.AF_INET6:
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    s.bind(("::" if family == socket.AF_INET6 else "0.0.0.0", port))
    s.listen(64)
    while True:
        conn, _ = s.accept()
        threading.Thread(target=tcp_client, args=(conn, port), daemon=True).start()


# --- listening sockets ---------------------------------------------------------------------------------------------

SINK_PORTS = {53, 80, 443}


def socket_owners() -> dict[str, str]:
    owners: dict[str, str] = {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode("utf-8", "replace").strip()
            for fd in os.listdir(f"/proc/{pid}/fd"):
                target = os.readlink(f"/proc/{pid}/fd/{fd}")
                if target.startswith("socket:["):
                    owners.setdefault(target[8:-1], f"{pid} {cmd[:160]}")
        except OSError:
            continue
    return owners


def listeners() -> None:
    seen: set[tuple] = set()
    while True:
        found = []
        for table, proto in (("tcp", "tcp"), ("tcp6", "tcp"), ("udp", "udp"), ("udp6", "udp")):
            try:
                rows = open(f"/proc/net/{table}").read().splitlines()[1:]
            except OSError:
                continue
            for row in rows:
                cols = row.split()
                port, state, inode = int(cols[1].rsplit(":", 1)[1], 16), cols[3], cols[9]
                # TCP LISTEN (0A); UDP bound but unconnected (07), i.e. a socket that waits for anyone
                if (proto == "tcp" and state == "0A") or (proto == "udp" and state == "07"):
                    found.append((proto, table, port, inode))
        new = [entry for entry in found if entry not in seen and entry[2] not in SINK_PORTS]
        if new:
            owners = socket_owners()
            for proto, table, port, inode in new:
                seen.add((proto, table, port, inode))
                record("listen", proto=proto, table=table, port=port, owner=owners.get(inode, "?"))
        time.sleep(0.5)


# --- the run -------------------------------------------------------------------------------------------------------


def start(target, *args) -> None:
    threading.Thread(target=target, args=args, daemon=True).start()


lo_up()
anyip_route(socket.AF_INET)
ipv6 = os.path.exists("/proc/net/if_inet6")
if ipv6:
    try:
        anyip_route(socket.AF_INET6)
    except OSError as error:  # IPv6 off in this kernel or namespace: nothing can leave over it either
        print(f"observe: no IPv6 ({error})", file=sys.stderr)
        ipv6 = False
packets_ready = threading.Event()
start(packet_log, packets_ready)
packets_ready.wait()
start(dns_udp, socket.AF_INET)
if ipv6:
    start(dns_udp, socket.AF_INET6)
for port in sorted(SINK_PORTS):
    start(tcp_sink, socket.AF_INET, port)
    if ipv6:
        start(tcp_sink, socket.AF_INET6, port)
start(listeners)
time.sleep(0.3)

env = {**os.environ, "EGRESS_RUN_DIR": run_dir}
selftest_started = time.time()
selftest_exit = subprocess.run(selftest_cmd, env={**env, "EGRESS_IPV6": "1" if ipv6 else "0"}).returncode
time.sleep(1)
selftest_ended = time.time()
scenario_exit = subprocess.run(scenario_cmd, env=env).returncode
time.sleep(1.5)

# --- the verdict ---------------------------------------------------------------------------------------------------

try:
    allowed_ports = set(json.load(open(os.path.join(run_dir, "allowed.json"))).values())
except (OSError, ValueError):
    allowed_ports = set()
    print("observe: the scenario wrote no allowed.json", file=sys.stderr)
try:
    phases = [json.loads(line) for line in open(os.path.join(run_dir, "phases.jsonl")) if line.strip()]
except OSError:
    phases = []


def phase_of(t: float) -> str:
    if t < selftest_ended:
        return "selftest"
    current = "scenario-start"
    for phase in phases:
        if phase["t"] <= t:
            current = phase["name"]
    return current


LOOPBACK = {"127.0.0.1", "::1"}


def allowed(entry: dict) -> bool:
    """A connection to a mock (the scenario's own browser dials the relay too), or a mock's own listening socket."""
    if entry["kind"] == "syn":
        return entry["dst"] in LOOPBACK and entry["dport"] in allowed_ports
    if entry["kind"] == "listen":
        return entry["proto"] == "tcp" and entry["port"] in allowed_ports
    return False


def describe(entry: dict) -> str:
    kind = entry["kind"]
    if kind in ("syn", "udp"):
        return f'{kind} {entry["dst"]}:{entry["dport"]}'
    if kind == "dns":
        return f'dns {entry["qtype"]} {entry["name"]} (to {entry["dst"]} over {entry["via"]})'
    if kind == "sink":
        detail = entry.get("sni") or entry.get("request") or f'{entry["bytes"]} bytes'
        return f'sink {entry["dst"]}:{entry["dport"]} {detail}' + (f' host={entry["host"]}' if entry.get("host") else "")
    if kind == "listen":
        return f'listen {entry["proto"]}:{entry["port"]} by {entry["owner"]}'
    return json.dumps({k: v for k, v in entry.items() if k != "t"})


with lock:
    snapshot = list(records)
selftest = [r for r in snapshot if r["t"] < selftest_ended]
scenario = [r for r in snapshot if r["t"] >= selftest_ended]

# The self-test must be seen on every path: a name lookup, TCP to an IPv4 literal (an odd port, so only the packet
# log sees it), the TLS sink (443), UDP, and TCP to an IPv6 literal when the namespace has IPv6.
checks = {
    # (a resolver may try its search domains first: selftest.egress.invalid.<namespace>.svc.cluster.local, …)
    "dns lookup of selftest.egress.invalid": any(r["kind"] == "dns" and r["name"].startswith("selftest.egress.invalid") for r in selftest),
    "tcp syn to 203.0.113.7:8443": any(r["kind"] == "syn" and r["dst"] == "203.0.113.7" and r["dport"] == 8443 for r in selftest),
    "tls sni selftest.egress.invalid on 443": any(r["kind"] == "sink" and r.get("sni") == "selftest.egress.invalid" for r in selftest),
    "udp to 198.51.100.9:9999": any(r["kind"] == "udp" and r["dst"] == "198.51.100.9" and r["dport"] == 9999 for r in selftest),
}
if ipv6:
    checks["tcp syn to [2001:db8::7]:8443"] = any(
        r["kind"] == "syn" and r["dst"] == "2001:db8::7" and r["dport"] == 8443 for r in selftest
    )
blind = [name for name, ok in checks.items() if not ok]

counted: dict[tuple, int] = {}
for r in scenario:
    key = (phase_of(r["t"]), "allowed" if allowed(r) else "DENIED", describe(r))
    counted[key] = counted.get(key, 0) + 1
outside = sorted({key[2] for key in counted if key[1] == "DENIED"})
port_names = {}
try:
    port_names = {port: name for name, port in json.load(open(os.path.join(run_dir, "allowed.json"))).items()}
except (OSError, ValueError):
    pass

print(f"\n# egress observer: {run_dir}")
print(f"self-test (exit {selftest_exit}): " + ", ".join(f'{name} {"seen" if ok else "MISSED"}' for name, ok in checks.items()))
for phase in phases:
    print(f'  phase {phase["name"]:<12} +{phase["t"] - (phases[0]["t"] if phases else 0):6.1f}s')
order = {name: i for i, name in enumerate(["scenario-start"] + [phase["name"] for phase in phases])}
for (phase, verdict, what), n in sorted(counted.items(), key=lambda kv: (order.get(kv[0][0], -1), kv[0])):
    name = ""
    if verdict == "allowed":
        port = int(what.split(" ")[1].rsplit(":", 1)[1])
        name = f" ({port_names.get(port, '?')})"
    print(f"  [{phase:<12}] {verdict:<7} x{n:<4} {what}{name}")
print(f"scenario exit: {scenario_exit}")
print(f"attempts outside the allowlist: {len(outside)}")
for what in outside:
    print(f"  ! {what}")
if blind:
    print("the observer is BLIND (the self-test was not seen): " + ", ".join(blind))
ok = not blind and selftest_exit == 0 and scenario_exit == 0 and not outside and allowed_ports
print("PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
