#!/usr/bin/env python3
"""Measure whether bad API credentials can be told apart by response time.

Sends interleaved requests with four kinds of bad credential to one protected route and prints the
median and quartiles of each. Cases are shuffled every round so clock drift and cache warm-up hit all
of them equally. It needs a running API, a protected GET route and one valid key (for its prefix).

    python3 -I infrastructure/scripts/auth-timing.py --url http://127.0.0.1:3000 --path /v1/customers \
        --key-file /path/to/key.txt [--rounds 600]

The key file is read for its prefix only; the secret is never sent or printed. Exit status 1 means the
"unknown prefix" and "right prefix, wrong secret" cases are separable: the first quartile of the slower
one lies above the third quartile of the faster one, and the medians differ by more than --max-delta-us.
Network jitter makes any single run noisy; repeat before drawing a conclusion, and run it on the
machine that hosts the API (loopback) to keep the network out of the measurement.
"""
import argparse
import http.client
import random
import statistics
import sys
import time
from urllib.parse import urlparse


def rnd_hex(n: int) -> str:
    return "".join(random.choice("0123456789abcdef") for _ in range(n))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", required=True, help="API origin, e.g. http://127.0.0.1:3000")
    ap.add_argument("--path", required=True, help="a protected GET route")
    ap.add_argument("--key-file", required=True, help="file holding one valid key (mpk_<prefix>_<secret>)")
    ap.add_argument("--rounds", type=int, default=600)
    ap.add_argument("--max-delta-us", type=float, default=150.0, help="tolerated difference of medians")
    args = ap.parse_args()

    prefix = open(args.key_file, encoding="ascii").read().strip().split("_")[1]
    target = urlparse(args.url)
    conn = http.client.HTTPConnection(target.hostname, target.port or 80)

    cases = {
        "no header": lambda: None,
        "malformed": lambda: "Bearer nope",
        "unknown prefix": lambda: f"Bearer mpk_{rnd_hex(12)}_{rnd_hex(64)}",
        "right prefix, wrong secret": lambda: f"Bearer mpk_{prefix}_{rnd_hex(64)}",
    }

    def hit(header):
        start = time.perf_counter_ns()
        conn.request("GET", args.path, headers={} if header is None else {"Authorization": header})
        resp = conn.getresponse()
        resp.read()
        return (time.perf_counter_ns() - start) / 1000, resp.status

    for _ in range(100):  # warm-up: connection, JIT, query plans
        hit("Bearer x")

    samples = {name: [] for name in cases}
    names = list(cases)
    for _ in range(args.rounds):
        random.shuffle(names)
        for name in names:
            micros, status = hit(cases[name]())
            if status != 401:
                print(f"{name}: expected 401, got {status}; is the route protected and the key format right?", file=sys.stderr)
                return 2
            samples[name].append(micros)

    print(f"{'case':30} {'median us':>10} {'p25':>8} {'p75':>8}")
    for name, values in samples.items():
        values.sort()
        print(f"{name:30} {statistics.median(values):10.0f} {values[len(values) // 4]:8.0f} {values[3 * len(values) // 4]:8.0f}")

    unknown, wrong = samples["unknown prefix"], samples["right prefix, wrong secret"]
    delta = statistics.median(wrong) - statistics.median(unknown)
    lo, hi = sorted((unknown, wrong), key=statistics.median)
    separable = hi[len(hi) // 4] > lo[3 * len(lo) // 4]
    print(f"median delta (wrong secret - unknown prefix): {delta:.0f} us; quartiles separable: {separable}")
    return 1 if separable and abs(delta) > args.max_delta_us else 0


if __name__ == "__main__":
    sys.exit(main())
