#!/usr/bin/env python3
"""Chat rebalancing test helpers (direct conversations, no Tanto turns).

usage:
  rebalance-test.py load   [-n 40] [-m 50] [-k 700]   create n conversations of m messages of k KB
  rebalance-test.py status                            chat pods' health and conversations per ownerPod
  rebalance-test.py verify                            every conversation has its m messages and takes a new one
The conversation IDs are kept in rebalance-state.json next to this script.
"""
import argparse, json, os, ssl, subprocess, sys, time, urllib.parse, urllib.request, uuid
from concurrent.futures import ThreadPoolExecutor

ap = argparse.ArgumentParser()
ap.add_argument("cmd", choices=["load", "status", "verify"])
ap.add_argument("-n", type=int, default=40)
ap.add_argument("-m", type=int, default=50)
ap.add_argument("-k", type=int, default=700)
ap.add_argument("-p", type=int, default=8, help="parallel conversations in load/verify")
ARGS = ap.parse_args()

BASE = "https://localhost:2443"
USER, PEER, PASS = "scale-00002", "scale-00001", "Tq8!vLs2#Rw9"
STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "rebalance-state.json")
KCTX = ["kubectl", "--context", "kind-probler", "-n", "probler"]
CTX = ssl._create_unverified_context()


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def http(method, path, token=None, body=None, query=None, timeout=60):
    url = BASE + path
    if query:
        url += "?" + urllib.parse.urlencode({"body": json.dumps({"text": query})})
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=timeout) as r:
            txt = r.read().decode()
            return r.status, (json.loads(txt) if txt.strip() else {})
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:300]
    except Exception as e:
        return 0, str(e)


def login(user, pw):
    st, b = http("POST", "/auth", body={"user": user, "pass": pw})
    assert st == 200 and isinstance(b, dict) and b.get("token"), f"login {user}: {st} {b}"
    return b["token"]


def messages(tok, conv, limit=500):
    st, b = http("GET", "/probler/81/ChatMsg", tok,
                 query=f"select * from ChatMessage where conversationId={conv} sort-by seq descending limit {limit} page 0")
    if st != 200 or not isinstance(b, dict):
        return None, f"{st} {str(b)[:160]}"
    return b.get("list") or [], None


def send(tok, conv, body, attempts=5):
    """POST a message; a write rejected during a move is resent, as the browser does."""
    mid = str(uuid.uuid4())
    for i in range(attempts):
        st, b = http("POST", "/probler/81/ChatMsg", tok, body={"messageId": mid, "conversationId": conv, "body": body})
        if st == 200:
            return mid, None
        time.sleep(1 + i)
    return mid, f"{st} {str(b)[:160]}"


def load():
    tok = login(USER, PASS)
    convs = []
    for i in range(ARGS.n):
        conv = str(uuid.uuid4())
        st, b = http("POST", "/probler/81/ChatConv", tok, body={"conversationId": conv, "peerKind": 1,
                                                               "peerKey": f"{USER}|{PEER}", "title": f"rebalance {i}"})
        assert st == 200, f"create {conv}: {st} {b}"
        convs.append(conv)
    json.dump({"convs": convs, "m": ARGS.m, "k": ARGS.k}, open(STATE, "w"))
    log(f"created {len(convs)} conversations; sending {ARGS.m} x {ARGS.k}KB to each")
    time.sleep(3)  # let every create reach its owner

    def fill(conv):
        errs = 0
        for j in range(ARGS.m):
            body = f"[{j:03d}] " + "x" * (ARGS.k * 1024)
            _, err = send(tok, conv, body)
            if err:
                errs += 1
        return errs

    t0 = time.time()
    with ThreadPoolExecutor(ARGS.p) as pool:
        errs = sum(pool.map(fill, convs))
    log(f"sent {ARGS.n * ARGS.m} messages in {time.time() - t0:.0f}s, {errs} failed")


def pods_health():
    tok = login("admin", "abAdmin123!")
    st, b = http("GET", "/probler/0/Health", tok, query="select * from L8Health")
    rows = []
    for h in (b.get("list") or []) if isinstance(b, dict) else []:
        if h.get("alias", "").startswith("chat-") and "ChatShCnv" in json.dumps(h.get("services", {})):
            s = h.get("stats", {})
            rows.append((h.get("aUuid", ""), int(s.get("memoryUsage", 0)) / 2 ** 20, s.get("cpuUsage", 0)))
    return rows


def owner_pods():
    st = load_state()
    ids = ",".join(f"'{c}'" for c in st["convs"])
    sql = f"select coalesce(nullif(ownerpod,''),'-'), count(*) from chatconversation where conversationid in ({ids}) group by 1 order by 1"
    out = subprocess.run(KCTX + ["exec", "probler-chat-orm-0", "-c", "probler-chat-orm", "--", "su", "postgres", "-c",
                                 f'psql -d problerchat -At -c "{sql}"'], capture_output=True, text=True)
    return out.stdout.strip() or out.stderr.strip()


def load_state():
    return json.load(open(STATE))


def status():
    for uid, mem, cpu in sorted(pods_health()):
        log(f"chat instance {uid[:8]}  mem={mem:7.0f}MB  cpu={cpu:.2f}%")
    log("test conversations per ownerPod: " + owner_pods().replace("\n", ", "))


def verify():
    st = load_state()
    tok = login(USER, PASS)
    bad = []

    def history(conv):
        """All messages, 10 per read: a single read of 50 x 700KB is too big for the router's read timeout."""
        result = []
        for page in range(st["m"] // 10 + 2):
            for attempt in range(3):
                st_, b = http("GET", "/probler/81/ChatMsg", tok,
                              query=f"select * from ChatMessage where conversationId={conv} sort-by seq descending limit 10 page {page}")
                if st_ == 200 and isinstance(b, dict):
                    break
            else:
                return None, f"page {page}: {st_} {str(b)[:120]}"
            got = b.get("list") or []
            result += got
            if len(got) < 10:
                break
        return result, None

    def check(conv):
        lst, err = history(conv)
        if err:
            return conv, f"read: {err}"
        tagged = sorted(int(m["body"][1:4]) for m in lst if m.get("body", "").startswith("["))
        if tagged != list(range(st["m"])):
            return conv, f"has {len(tagged)} of {st['m']} messages"
        if any(len(m.get("body", "")) < st["k"] * 1024 for m in lst if m.get("body", "").startswith("[")):
            return conv, "a message body was cut"
        mid, err = send(tok, conv, "after rebalance")
        if err:
            return conv, f"send: {err}"
        for _ in range(20):
            time.sleep(0.5)
            lst, err = messages(tok, conv, 5)
            if lst and any(m.get("messageId") == mid for m in lst):
                return conv, None
        return conv, "new message not visible"

    with ThreadPoolExecutor(ARGS.p) as pool:
        for conv, err in pool.map(check, st["convs"]):
            if err:
                bad.append((conv, err))
                log(f"FAIL {conv}: {err}")
    log(f"verify: {len(st['convs']) - len(bad)}/{len(st['convs'])} conversations intact and writable")
    return not bad


if __name__ == "__main__":
    if ARGS.cmd == "load":
        load()
    elif ARGS.cmd == "status":
        status()
    else:
        sys.exit(0 if verify() else 1)
