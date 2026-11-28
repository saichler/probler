#!/usr/bin/env python3
"""Conversation survival test: one user, 5 Tanto conversations, and every chat
stack pod restarted (graceful delete) and then crashed (SIGKILL), one at a time.
After each event every conversation must still show all of its earlier
messages and get a Tanto reply to a new message.

usage: restart-test.py [-u user] [-m restart|crash|both] [pod ...]
  default user scale-00002, mode both, pods = the whole chat path
  e.g. restart-test.py -m restart probler-chat-0
"""
import argparse, json, ssl, subprocess, sys, time, urllib.parse, urllib.request, uuid

ap = argparse.ArgumentParser()
ap.add_argument("-u", "--user", default="scale-00002")
ap.add_argument("-m", "--mode", choices=["restart", "crash", "both"], default="both")
ap.add_argument("-t", "--together", action="store_true", help="restart/crash all the given pods at once")
ap.add_argument("pods", nargs="*")
ARGS = ap.parse_args()

BASE = "https://localhost:2443"
USER = ARGS.user
PASS = "Tq8!vLs2#Rw9"
KCTX = ["kubectl", "--context", "kind-probler", "-n", "probler"]
NODE = "probler-control-plane"
PODS = ["probler-chat-0", "probler-chat-1", "probler-chat-2", "probler-chat-router-0", "probler-chat-router-1",
        "probler-chat-agent-0", "probler-chat-users-0", "probler-chat-users-1", "probler-chat-orm-0"]
NCONV, REPLY_TIMEOUT, SETTLE = 5, 90, 20
CTX = ssl._create_unverified_context()
token = None


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def http(method, path, body=None, query=None):
    url = BASE + path
    if query:
        url += "?" + urllib.parse.urlencode({"body": json.dumps({"text": query})})
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=30) as r:
            txt = r.read().decode()
            return r.status, (json.loads(txt) if txt.strip() else {})
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()
    except Exception as e:  # connection refused while a pod restarts, etc.
        return 0, str(e)


def login():
    global token
    token = None
    st, b = http("POST", "/auth", {"user": USER, "pass": PASS})
    assert st == 200 and isinstance(b, dict) and b.get("token"), f"login failed: {st} {b}"
    token = b["token"]


def messages(conv):
    st, b = http("GET", "/probler/81/ChatMsg",
                 query=f"select * from ChatMessage where conversationId={conv} sort-by seq descending limit 500 page 0")
    if st != 200 or not isinstance(b, dict):
        return None, f"{st} {str(b)[:160]}"
    return b.get("list") or [], None


def send(conv, text):
    mid = str(uuid.uuid4())
    st, b = http("POST", "/probler/81/ChatMsg", {"messageId": mid, "conversationId": conv, "body": text,
                                                 "llmProfileId": "llmsim"})
    return mid, (None if st == 200 else f"{st} {str(b)[:160]}")


def exchange(conv, text):
    """Send a message and wait for Tanto's reply. Returns (ok, detail)."""
    mid, err = send(conv, text)
    if err:
        return False, "send: " + err
    deadline, mine, last_err = time.time() + REPLY_TIMEOUT, None, None
    while time.time() < deadline:
        time.sleep(1)
        msgs, err = messages(conv)
        if err:
            last_err = err
            continue
        for m in msgs:
            if m.get("messageId") == mid:
                mine = int(m.get("seq", 0))
        if mine is None:
            continue
        after = [m for m in msgs if int(m.get("seq", 0)) > mine and int(m.get("kind", 0)) in (2, 3)]
        if any(int(m.get("kind")) == 3 for m in after):
            return True, f"reply in {REPLY_TIMEOUT - (deadline - time.time()):.0f}s"
        if after:
            return False, "system/error reply: " + str(after[0].get("body"))[:120]
    return False, f"no reply in {REPLY_TIMEOUT}s" + (f" (last read error: {last_err})" if last_err else "")


def check(convs, seen, label):
    login()  # a fresh session each round, so token expiry is not what is tested
    failures = 0
    for i, conv in enumerate(convs, 1):
        msgs, err = messages(conv)
        if err:
            # give a moving conversation a little time before calling it lost
            for _ in range(10):
                time.sleep(3)
                msgs, err = messages(conv)
                if not err:
                    break
        if err:
            log(f"  conv{i} FAIL  cannot read: {err}")
            failures += 1
            continue
        ids = {m.get("messageId") for m in msgs}
        missing = seen[conv] - ids
        ok, detail = exchange(conv, f"conversation {i}: are you still there after {label}?")
        msgs2, _ = messages(conv)
        if msgs2:
            seen[conv] = {m.get("messageId") for m in msgs2}
        if missing or not ok:
            failures += 1
            log(f"  conv{i} FAIL  history {len(ids)}/{len(ids) + len(missing)} kept"
                f"{' (' + str(len(missing)) + ' MISSING)' if missing else ''}; {detail}")
        else:
            log(f"  conv{i} ok    history {len(ids)} messages kept; {detail}")
    return failures


def pod_ready(pod, after_restarts=None, timeout=240):
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = subprocess.run(KCTX + ["get", "pod", pod, "-o", "json"], capture_output=True, text=True)
        if r.returncode == 0:
            p = json.loads(r.stdout)
            cs = (p.get("status", {}).get("containerStatuses") or [{}])[0]
            restarts = cs.get("restartCount", 0)
            if cs.get("ready") and (after_restarts is None or restarts > after_restarts):
                return True
        time.sleep(2)
    return False


def restart(pod):
    uid = subprocess.run(KCTX + ["get", "pod", pod, "-o", "jsonpath={.metadata.uid}"], capture_output=True,
                         text=True).stdout
    subprocess.run(KCTX + ["delete", "pod", pod, "--wait=true"], capture_output=True, text=True)
    deadline = time.time() + 240
    while time.time() < deadline:
        new = subprocess.run(KCTX + ["get", "pod", pod, "-o", "jsonpath={.metadata.uid}"], capture_output=True,
                             text=True).stdout
        if new and new != uid and pod_ready(pod, timeout=5):
            return True
        time.sleep(2)
    return False


def crash(pod):
    r = subprocess.run(KCTX + ["get", "pod", pod, "-o", "json"], capture_output=True, text=True)
    cs = json.loads(r.stdout)["status"]["containerStatuses"][0]
    before, cid = cs.get("restartCount", 0), cs["containerID"].split("//")[-1]
    pid = subprocess.run(["docker", "exec", NODE, "crictl", "inspect", "-o", "go-template", "--template",
                          "{{.info.pid}}", cid], capture_output=True, text=True).stdout.strip()
    subprocess.run(["docker", "exec", NODE, "kill", "-9", pid], capture_output=True, text=True)
    return pod_ready(pod, after_restarts=before)


def uid_of(pod):
    return subprocess.run(KCTX + ["get", "pod", pod, "-o", "jsonpath={.metadata.uid}"], capture_output=True,
                          text=True).stdout


def restart_all(pods):
    uids = {p: uid_of(p) for p in pods}
    subprocess.run(KCTX + ["delete", "pod", "--wait=false"] + pods, capture_output=True, text=True)
    deadline = time.time() + 300
    pending = set(pods)
    while pending and time.time() < deadline:
        for p in list(pending):
            new = uid_of(p)
            if new and new != uids[p] and pod_ready(p, timeout=1):
                pending.discard(p)
        time.sleep(2)
    return not pending


def crash_all(pods):
    before = {}
    for pod in pods:
        cs = json.loads(subprocess.run(KCTX + ["get", "pod", pod, "-o", "json"], capture_output=True,
                                       text=True).stdout)["status"]["containerStatuses"][0]
        cid = cs["containerID"].split("//")[-1]
        before[pod] = (cs.get("restartCount", 0), subprocess.run(
            ["docker", "exec", NODE, "crictl", "inspect", "-o", "go-template", "--template", "{{.info.pid}}", cid],
            capture_output=True, text=True).stdout.strip())
    subprocess.run(["docker", "exec", NODE, "kill", "-9"] + [pid for _, pid in before.values()],
                   capture_output=True, text=True)
    return all(pod_ready(p, after_restarts=before[p][0]) for p in pods)


def main():
    login()
    log(f"user {USER}: creating {NCONV} Tanto conversations")
    convs, seen = [], {}
    for i in range(1, NCONV + 1):
        conv = str(uuid.uuid4())
        st, b = http("POST", "/probler/81/ChatConv", {"conversationId": conv, "peerKind": 3,
                                                      "peerKey": "agent|" + USER, "title": f"restart test {i}"})
        assert st == 200, f"create: {st} {b}"
        for _ in range(20):
            st, b = http("PATCH", "/probler/81/ChatConv", {"conversationId": conv, "llmProfileId": "llmsim"})
            if st == 200:
                break
            time.sleep(0.5)
        assert st == 200, f"patch: {st} {b}"
        convs.append(conv)
        seen[conv] = set()
    if check(convs, seen, "creation") != 0:
        log("setup failed: the conversations do not work before any restart")
        sys.exit(2)

    total = 0
    modes = [m for m in (("restart", restart), ("crash", crash)) if ARGS.mode in (m[0], "both")]
    if ARGS.together:
        pods = ARGS.pods or PODS
        for mode, action in [m for m in (("restart", restart_all), ("crash", crash_all))
                             if ARGS.mode in (m[0], "both")]:
            label = f"{mode} of {' + '.join(pods)} together"
            log(f"=== {label}")
            if not action(pods):
                log("  pods did not come back ready")
                total += 1
                continue
            log("  all pods ready again")
            time.sleep(SETTLE)
            f = check(convs, seen, label)
            log(f"  -> {'PASS' if f == 0 else 'FAIL (' + str(f) + ' of ' + str(NCONV) + ')'}")
            total += f
        modes = []
    for mode, action in modes:
        for pod in (ARGS.pods or PODS):
            log(f"=== {mode} {pod}")
            if not action(pod):
                log(f"  {pod} did not come back ready")
                total += 1
                continue
            time.sleep(SETTLE)
            f = check(convs, seen, f"{mode} of {pod}")
            log(f"  -> {'PASS' if f == 0 else 'FAIL (' + str(f) + ' of ' + str(NCONV) + ')'}")
            total += f
    log(f"DONE: {'all conversations survived every restart and crash' if total == 0 else str(total) + ' failures'}")
    sys.exit(1 if total else 0)


if __name__ == "__main__":
    main()
